import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  cleanThreadTitle,
  classifyIdleText,
  classifyPendingInteraction,
} from "./classifier.ts";
import { RelayError, ThreadDeckRelayClient } from "./relay-client.ts";
import {
  DEBOUNCE_MS,
  HEARTBEAT_INTERVAL_MS,
  MAX_BOARD_THREADS,
  type BoardStateInput,
  type BoardThreadInput,
  type ChannelCredentials,
  type PairResponse,
  type SyncOutcome,
  type ThreadDeckConfig,
  type TrackedThread,
} from "./types.ts";

const KV_CHANNEL_KEY = "threaddeck:channel:v1";
const KV_THREADS_KEY = "threaddeck:threads:v1";
const THREAD_LIST_PAGE_SIZE = 100;
const MAX_THREAD_LIST_PAGES = 10;

type ThreadLike = {
  id: string;
  title: string | null;
  archivedAt: number | null;
  deletedAt: number | null;
  parentThreadId: string | null;
  visibility?: string | null;
  hasUnread?: boolean;
};

type ThreadSummary = ThreadLike;

export interface TrackerOptions {
  bb: BbPluginApi;
  getConfig: () => Promise<ThreadDeckConfig>;
  relayClient?: ThreadDeckRelayClient;
  now?: () => number;
  debounceMs?: number;
  heartbeatIntervalMs?: number;
}

function buildThreadUrl(appBaseUrl: string, threadId: string): string | null {
  const base = appBaseUrl.trim().replace(/\/+$/, "");
  if (!base.startsWith("http://") && !base.startsWith("https://")) return null;
  return `${base}/threads/${encodeURIComponent(threadId)}`;
}

export function buildBoardPayload(
  threads: TrackedThread[],
  config: ThreadDeckConfig,
  nowMs: number,
): BoardStateInput {
  const keepDoneMs = Math.max(0, config.keepDoneSeconds) * 1000;
  const staleReadAlertMs = Math.max(0, config.staleReadAlertSeconds) * 1000;

  const visible = threads.filter((t) => {
    if (t.tone === "done") {
      if (t.readAtMs !== null) return false;
      if (t.doneAtMs !== null && nowMs - t.doneAtMs > keepDoneMs) return false;
    }
    if (
      t.tone === "alert" &&
      staleReadAlertMs > 0 &&
      t.readAtMs !== null &&
      nowMs - t.updatedAtMs > staleReadAlertMs
    ) {
      return false;
    }
    return true;
  });

  // Prioritize urgent tones first before slicing to MAX_BOARD_THREADS (50).
  const toneRank: Record<TrackedThread["tone"], number> = {
    alert: 0,
    waiting: 1,
    working: 2,
    done: 3,
  };
  visible.sort((a, b) => {
    const r = toneRank[a.tone] - toneRank[b.tone];
    if (r !== 0) return r;
    return b.updatedAtMs - a.updatedAtMs;
  });

  const masked = config.privacyMode === "masked";
  const capped = visible.slice(0, MAX_BOARD_THREADS);
  const items: BoardThreadInput[] = capped.map((t, index) => ({
    id: t.id,
    title: masked ? `Thread ${index + 1}` : t.title,
    tone: t.tone,
    code: t.code,
    since: Math.min(Math.floor(nowMs / 1000), Math.floor(t.sinceMs / 1000)),
    url: masked ? null : buildThreadUrl(config.appBaseUrl, t.id),
    detail: masked ? null : t.detail,
  }));

  const normalizedBoardUrl =
    !masked && config.appBaseUrl.trim().startsWith("http")
      ? config.appBaseUrl.trim().replace(/\/+$/, "")
      : null;

  return {
    hostLabel: config.hostLabel,
    boardUrl: normalizedBoardUrl,
    masked,
    threads: items,
  };
}

export class ThreadDeckTracker {
  private readonly bb: BbPluginApi;
  private readonly getConfig: () => Promise<ThreadDeckConfig>;
  private readonly relay: ThreadDeckRelayClient;
  private readonly now: () => number;
  private readonly debounceMs: number;
  private readonly heartbeatIntervalMs: number;

  private channel: ChannelCredentials | null = null;
  private threads = new Map<string, TrackedThread>();
  private runningChildrenByRoot = new Map<string, Set<string>>();
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPushAtMs = 0;
  private syncInFlight: Promise<SyncOutcome> | null = null;
  private lastOutcome: SyncOutcome = {
    status: "idle",
    detail: "not synced yet",
    atMs: null,
    threadCount: 0,
  };

  constructor(options: TrackerOptions) {
    this.bb = options.bb;
    this.getConfig = options.getConfig;
    this.relay = options.relayClient ?? new ThreadDeckRelayClient();
    this.now = options.now ?? (() => Date.now());
    this.debounceMs = options.debounceMs ?? DEBOUNCE_MS;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
  }

  async init(): Promise<void> {
    try {
      const savedChannel = await this.bb.storage.kv.get<ChannelCredentials>(KV_CHANNEL_KEY);
      if (savedChannel && savedChannel.channelId && savedChannel.channelToken) {
        this.channel = savedChannel;
      }
      const savedThreads = await this.bb.storage.kv.get<TrackedThread[]>(KV_THREADS_KEY);
      if (Array.isArray(savedThreads)) {
        for (const rec of savedThreads) {
          if (rec && typeof rec.id === "string") {
            this.threads.set(rec.id, rec);
          }
        }
      }
    } catch (err) {
      this.bb.log.warn(`ThreadDeck failed loading persisted state: ${String(err)}`);
    }
    await this.reconcile();
  }

  dispose(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  getSnapshot() {
    return {
      paired: this.channel !== null,
      channelId: this.channel?.channelId ?? null,
      hostLabel: this.channel?.hostLabel ?? null,
      lastPushAtMs: this.lastPushAtMs || null,
      lastOutcome: this.lastOutcome,
      threads: [...this.threads.values()],
    };
  }

  async pair(signal?: AbortSignal): Promise<PairResponse & { reusedChannel: boolean }> {
    const config = await this.getConfig();
    if (this.channel) {
      try {
        const res = await this.relay.rePairChannel(
          config.relayUrl,
          this.channel.channelToken,
          signal,
        );
        return { ...res, reusedChannel: true };
      } catch (err) {
        if (!(err instanceof RelayError && (err.status === 401 || err.status === 404))) {
          throw err;
        }
        // Stored channel token is invalid on relay — create a fresh channel.
        this.channel = null;
      }
    }

    const created = await this.relay.createChannel(config.relayUrl, config.hostLabel, signal);
    this.channel = {
      channelId: created.channelId,
      channelToken: created.channelToken,
      hostLabel: created.hostLabel,
      createdAtMs: this.now(),
    };
    await this.bb.storage.kv.set(KV_CHANNEL_KEY, this.channel);
    void this.syncNow("pair-init");
    return { ...created, reusedChannel: false };
  }

  async resetChannel(): Promise<void> {
    this.channel = null;
    await this.bb.storage.kv.delete(KV_CHANNEL_KEY);
    this.lastOutcome = {
      status: "unpaired",
      detail: "channel reset — run `bb threaddeck pair`",
      atMs: this.now(),
      threadCount: this.threads.size,
    };
  }

  private async persistThreads(): Promise<void> {
    try {
      await this.bb.storage.kv.set(KV_THREADS_KEY, [...this.threads.values()]);
    } catch {
      // non-fatal
    }
  }

  private shouldTrackRoot(thread: ThreadSummary, config: ThreadDeckConfig): boolean {
    if (thread.archivedAt !== null || thread.deletedAt !== null) return false;
    if (!config.includeHiddenThreads && thread.visibility === "hidden") return false;
    if (!config.includeChildThreads && thread.parentThreadId !== null) return false;
    return true;
  }

  private async resolveRootAncestor(
    thread: ThreadSummary,
    signal?: AbortSignal,
  ): Promise<ThreadSummary | null> {
    let cur: ThreadSummary = thread;
    for (let depth = 0; depth < 6 && cur.parentThreadId; depth++) {
      try {
        cur = await this.bb.sdk.threads.get({ threadId: cur.parentThreadId, signal });
      } catch {
        return null;
      }
    }
    return cur.parentThreadId === null ? cur : null;
  }

  private upsertThread(
    thread: ThreadSummary,
    tone: TrackedThread["tone"],
    code: TrackedThread["code"],
    detail: string | null = null,
  ): void {
    const nowMs = this.now();
    const prev = this.threads.get(thread.id);
    const sameBucket = prev?.tone === tone;
    const sinceMs = sameBucket ? prev.sinceMs : nowMs;
    const isRead = thread.hasUnread === false && tone !== "working";

    this.threads.set(thread.id, {
      id: thread.id,
      title: cleanThreadTitle(thread.title, thread.id),
      tone,
      code,
      sinceMs,
      updatedAtMs: nowMs,
      detail,
      readAtMs: isRead ? (prev?.readAtMs ?? nowMs) : null,
      doneAtMs: tone === "done" ? (prev?.doneAtMs ?? nowMs) : null,
    });
  }

  scheduleSync(reason: string): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.syncNow(reason);
    }, this.debounceMs);
  }

  async onSettingsChanged(): Promise<void> {
    this.scheduleSync("settings");
  }

  async onThreadActive(thread: ThreadSummary): Promise<void> {
    const config = await this.getConfig();
    if (!config.includeChildThreads && thread.parentThreadId !== null) {
      const root = await this.resolveRootAncestor(thread);
      if (root && this.shouldTrackRoot(root, config)) {
        const set = this.runningChildrenByRoot.get(root.id) ?? new Set<string>();
        set.add(thread.id);
        this.runningChildrenByRoot.set(root.id, set);
        this.upsertThread(root, "working", "working");
        await this.persistThreads();
        this.scheduleSync("child.active");
      }
      return;
    }
    if (!this.shouldTrackRoot(thread, config)) return;
    this.upsertThread(thread, "working", "working");
    await this.persistThreads();
    this.scheduleSync("thread.active");
  }

  async onInteractionPending(
    thread: ThreadSummary,
    interaction?: { payload?: { kind?: string } } | null,
  ): Promise<void> {
    const config = await this.getConfig();
    let target = thread;
    if (!config.includeChildThreads && thread.parentThreadId !== null) {
      const root = await this.resolveRootAncestor(thread);
      if (!root) return;
      target = root;
    }
    if (!this.shouldTrackRoot(target, config)) return;
    const { tone, code } = classifyPendingInteraction(interaction?.payload?.kind);
    this.upsertThread(target, tone, code);
    await this.persistThreads();
    this.scheduleSync("interaction.pending");
  }

  async onThreadIdle(
    thread: ThreadSummary,
    lastAssistantText?: string | null,
  ): Promise<void> {
    const config = await this.getConfig();
    if (!config.includeChildThreads && thread.parentThreadId !== null) {
      const root = await this.resolveRootAncestor(thread);
      if (root) {
        const set = this.runningChildrenByRoot.get(root.id);
        set?.delete(thread.id);
      }
      return;
    }
    if (!this.shouldTrackRoot(thread, config)) return;
    const outcome = classifyIdleText(lastAssistantText);
    this.upsertThread(thread, outcome.tone, outcome.code, outcome.detail);
    await this.persistThreads();
    this.scheduleSync("thread.idle");
  }

  async onThreadFailed(thread: ThreadSummary, error?: string | null): Promise<void> {
    const config = await this.getConfig();
    let target = thread;
    if (!config.includeChildThreads && thread.parentThreadId !== null) {
      const root = await this.resolveRootAncestor(thread);
      if (!root) return;
      target = root;
    }
    if (!this.shouldTrackRoot(target, config)) return;
    const detail = error ? String(error).slice(0, 80) : "run failed";
    this.upsertThread(target, "alert", "run_failed", detail);
    await this.persistThreads();
    this.scheduleSync("thread.failed");
  }

  async onThreadRemoved(thread: ThreadSummary): Promise<void> {
    if (this.threads.delete(thread.id)) {
      await this.persistThreads();
      this.scheduleSync("thread.removed");
    }
  }

  async onThreadRead(thread: ThreadSummary): Promise<void> {
    const rec = this.threads.get(thread.id);
    if (!rec) return;
    const nowMs = this.now();
    if (rec.tone === "done") {
      this.threads.delete(thread.id);
      await this.persistThreads();
      this.scheduleSync("thread.read.done");
      return;
    }
    if (rec.readAtMs === null) {
      rec.readAtMs = nowMs;
      await this.persistThreads();
    }
  }

  async reconcile(signal?: AbortSignal): Promise<SyncOutcome> {
    const config = await this.getConfig();
    const nowMs = this.now();
    const activeIds = new Set<string>();
    const waitingIds = new Set<string>();
    const freshChildren = new Map<string, Set<string>>();

    try {
      const running = await this.bb.sdk.threads.listRunning({ signal });
      for (const item of running) {
        if (signal?.aborted) break;
        try {
          const thread = await this.bb.sdk.threads.get({ threadId: item.id, signal });
          let pendingKind: string | null = null;
          try {
            const ints = await this.bb.sdk.threads.interactions.list({
              threadId: thread.id,
              signal,
            });
            if (ints.length > 0) {
              pendingKind = ints[0]?.payload?.kind ?? "interaction";
            }
          } catch {
            // ignore
          }

          let target: ThreadSummary = thread;
          if (!config.includeChildThreads && thread.parentThreadId !== null) {
            const root = await this.resolveRootAncestor(thread, signal);
            if (!root || !this.shouldTrackRoot(root, config)) continue;
            const set = freshChildren.get(root.id) ?? new Set<string>();
            set.add(thread.id);
            freshChildren.set(root.id, set);
            target = root;
          } else if (!this.shouldTrackRoot(thread, config)) {
            this.threads.delete(thread.id);
            continue;
          }

          activeIds.add(target.id);
          if (pendingKind) {
            waitingIds.add(target.id);
            const { tone, code } = classifyPendingInteraction(pendingKind);
            this.upsertThread(target, tone, code);
          } else if (!waitingIds.has(target.id)) {
            this.upsertThread(target, "working", "working");
          }
        } catch {
          // ignore skipped thread
        }
      }

      this.runningChildrenByRoot = freshChildren;

      // Paginate active root threads for pending interactions, background commands, and error state.
      const seenLiveIds = new Set<string>();
      for (let page = 0; page < MAX_THREAD_LIST_PAGES; page++) {
        if (signal?.aborted) break;
        const listed = await this.bb.sdk.threads.list({
          archived: false,
          hasParent: config.includeChildThreads ? undefined : false,
          includeHidden: config.includeHiddenThreads,
          limit: THREAD_LIST_PAGE_SIZE,
          offset: page * THREAD_LIST_PAGE_SIZE,
          signal,
        });
        for (const item of listed) {
          if (item.archivedAt !== null || item.deletedAt !== null) continue;
          seenLiveIds.add(item.id);
          const act = item.activity;
          const hasBg =
            (act?.activeBackgroundAgentCount ?? 0) > 0 ||
            (act?.activeBackgroundCommandCount ?? 0) > 0 ||
            (act?.activeWorkflowCount ?? 0) > 0;
          const hasPending = Boolean(
            (item as { hasPendingInteraction?: boolean }).hasPendingInteraction,
          );
          const isError =
            item.status === "error" || item.runtime?.displayStatus === "error";

          if (hasPending) {
            activeIds.add(item.id);
            waitingIds.add(item.id);
            this.upsertThread(item, "waiting", "approval");
          } else if (hasBg && !activeIds.has(item.id)) {
            activeIds.add(item.id);
            this.upsertThread(item, "working", "working");
          } else if (isError && !activeIds.has(item.id)) {
            const existing = this.threads.get(item.id);
            if (!existing || existing.tone !== "alert") {
              this.upsertThread(item, "alert", "run_failed", "error");
            }
          }
        }
        if (listed.length < THREAD_LIST_PAGE_SIZE) break;
      }

      // Drop stale working threads that are no longer running and archived/deleted entries.
      const keepDoneMs = Math.max(0, config.keepDoneSeconds) * 1000;
      const staleReadAlertMs = Math.max(0, config.staleReadAlertSeconds) * 1000;
      for (const [id, rec] of this.threads) {
        if (!seenLiveIds.has(id) && !activeIds.has(id)) {
          this.threads.delete(id);
          continue;
        }
        if (rec.tone === "working" && !activeIds.has(id)) {
          this.threads.set(id, {
            ...rec,
            tone: "done",
            code: "done",
            doneAtMs: nowMs,
            updatedAtMs: nowMs,
          });
          continue;
        }
        if (rec.tone === "done" && rec.doneAtMs !== null && nowMs - rec.doneAtMs > keepDoneMs) {
          this.threads.delete(id);
          continue;
        }
        if (
          rec.tone === "alert" &&
          staleReadAlertMs > 0 &&
          rec.readAtMs !== null &&
          nowMs - rec.updatedAtMs > staleReadAlertMs
        ) {
          this.threads.delete(id);
        }
      }

      await this.persistThreads();
    } catch (err) {
      this.bb.log.warn(`ThreadDeck reconcile warning: ${String(err)}`);
    }

    // Always push on heartbeat cadence (every ~2m) so Relay knows the host is alive.
    const heartbeatDue = nowMs - this.lastPushAtMs >= this.heartbeatIntervalMs;
    if (heartbeatDue || this.lastPushAtMs === 0) {
      return this.syncNow("heartbeat", signal);
    }
    return this.lastOutcome;
  }

  async syncNow(reason: string, signal?: AbortSignal): Promise<SyncOutcome> {
    if (this.syncInFlight) return this.syncInFlight;
    this.syncInFlight = this.doSync(reason, signal).finally(() => {
      this.syncInFlight = null;
    });
    return this.syncInFlight;
  }

  private async doSync(reason: string, signal?: AbortSignal): Promise<SyncOutcome> {
    const config = await this.getConfig();
    const nowMs = this.now();

    if (!config.enabled) {
      this.lastOutcome = {
        status: "disabled",
        detail: "plugin disabled in settings",
        atMs: nowMs,
        threadCount: this.threads.size,
      };
      return this.lastOutcome;
    }

    if (!this.channel) {
      this.lastOutcome = {
        status: "unpaired",
        detail: "not paired — run `bb threaddeck pair`",
        atMs: nowMs,
        threadCount: this.threads.size,
      };
      return this.lastOutcome;
    }

    const payload = buildBoardPayload([...this.threads.values()], config, nowMs);
    try {
      await this.relay.putBoard(config.relayUrl, this.channel.channelToken, payload, signal);
      this.lastPushAtMs = nowMs;
      this.lastOutcome = {
        status: "ok",
        detail: `synced (${reason})`,
        atMs: nowMs,
        threadCount: payload.threads.length,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastOutcome = {
        status: "error",
        detail: msg,
        atMs: nowMs,
        threadCount: payload.threads.length,
      };
      this.bb.log.warn(`ThreadDeck relay push failed (${reason}): ${msg}`);
    }
    return this.lastOutcome;
  }
}
