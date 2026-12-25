import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  cleanThreadTitle,
  classifyIdleText,
  classifyPendingInteraction,
} from "./classifier.ts";
import { RelayError, ThreadDeckRelayClient, type FetchLike } from "./relay-client.ts";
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
  type UxSignalSource,
} from "./types.ts";
import {
  fetchUxTweaksSignals,
  mapNeedsReplyKindToProtocol,
  mapUnshippedKindToProtocol,
  type UxTweaksSignals,
} from "./ux-bridge.ts";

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
  status?: string;
  runtime?: { displayStatus?: string } | null;
  lastReadAt?: number | null;
  latestAttentionAt?: number;
  updatedAt?: number;
  activeBackgroundAgentCount?: number;
};

type ThreadSummary = ThreadLike;

export interface TrackerOptions {
  bb: BbPluginApi;
  getConfig: () => Promise<ThreadDeckConfig>;
  relayClient?: ThreadDeckRelayClient;
  uxTweaksFetch?: FetchLike;
  uxTweaksBaseUrl?: string | null;
  now?: () => number;
  debounceMs?: number;
  heartbeatIntervalMs?: number;
}

export function isThreadRead(thread: {
  lastReadAt?: number | null;
  latestAttentionAt?: number | null;
}): boolean {
  return (
    typeof thread.lastReadAt === "number" &&
    typeof thread.latestAttentionAt === "number" &&
    thread.lastReadAt >= thread.latestAttentionAt
  );
}

export function isStaleReadAlert(args: {
  lastReadAt?: number | null;
  latestAttentionAt?: number | null;
  alertAtMs: number;
  nowMs: number;
  staleReadAlertSeconds: number;
}): boolean {
  if (args.staleReadAlertSeconds <= 0) return false;
  if (!isThreadRead(args)) return false;
  return args.nowMs - args.alertAtMs >= args.staleReadAlertSeconds * 1000;
}

function resolveAttentionMs(
  thread: { latestAttentionAt?: number | null; updatedAt?: number | null },
  fallbackMs: number,
): number {
  if (typeof thread.latestAttentionAt === "number" && thread.latestAttentionAt > 0) {
    return thread.latestAttentionAt;
  }
  if (typeof thread.updatedAt === "number" && thread.updatedAt > 0) {
    return thread.updatedAt;
  }
  return fallbackMs;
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
      if (t.doneAtMs !== null && nowMs - t.doneAtMs >= keepDoneMs) return false;
    }
    if (
      t.tone === "alert" &&
      staleReadAlertMs > 0 &&
      t.readAtMs !== null &&
      nowMs - t.updatedAtMs >= staleReadAlertMs
    ) {
      return false;
    }
    return true;
  });

  // Prioritize urgent tones first (newest first within each tone) before slicing to MAX_BOARD_THREADS (50).
  const toneRank: Record<TrackedThread["tone"], number> = {
    alert: 0,
    waiting: 1,
    done: 2,
    working: 3,
  };
  visible.sort((a, b) => {
    const r = toneRank[a.tone] - toneRank[b.tone];
    if (r !== 0) return r;
    if (b.updatedAtMs !== a.updatedAtMs) return b.updatedAtMs - a.updatedAtMs;
    return a.id.localeCompare(b.id);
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
  private readonly uxTweaksFetch?: FetchLike;
  private readonly uxTweaksBaseUrlOverride?: string | null;
  private readonly now: () => number;
  private readonly debounceMs: number;
  private readonly heartbeatIntervalMs: number;

  private channel: ChannelCredentials | null = null;
  private threads = new Map<string, TrackedThread>();
  private runningChildrenByRoot = new Map<string, Set<string>>();
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPushAtMs = 0;
  private lastSyncedBoardJson = "";
  private lastUxBridgeAvailable = false;
  private lastUnshippedAvailable = false;
  private lastNeedsReplyAvailable = false;
  private threadVersions = new Map<string, number>();
  private externalEventVersions = new Map<string, number>();
  private boardVersion = 0;
  private lastSyncedVersion = -1;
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
    this.uxTweaksFetch = options.uxTweaksFetch;
    this.uxTweaksBaseUrlOverride = options.uxTweaksBaseUrl;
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
      uxBridgeAvailable: this.lastUxBridgeAvailable,
      lastPushAtMs: this.lastPushAtMs || null,
      lastOutcome: this.lastOutcome,
      threads: [...this.threads.values()],
    };
  }

  private resolveUxTweaksBaseUrl(): string | null {
    if (this.uxTweaksBaseUrlOverride !== undefined) {
      return this.uxTweaksBaseUrlOverride;
    }
    try {
      return this.bb.server?.loopbackBaseUrl || null;
    } catch {
      return null;
    }
  }

  private async loadUxTweaksSignals(signal?: AbortSignal): Promise<UxTweaksSignals> {
    const baseUrl = this.resolveUxTweaksBaseUrl();
    const res = await fetchUxTweaksSignals({
      loopbackBaseUrl: baseUrl,
      fetch: this.uxTweaksFetch,
      signal,
    });
    this.lastUxBridgeAvailable = res.available;
    this.lastUnshippedAvailable = res.unshippedProdAvailable;
    this.lastNeedsReplyAvailable = res.needsReplyAvailable;
    return res;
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
    this.lastSyncedBoardJson = "";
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

  private bumpThreadVersion(threadId: string, external = false): void {
    this.threadVersions.set(threadId, (this.threadVersions.get(threadId) ?? 0) + 1);
    if (external) {
      this.externalEventVersions.set(threadId, (this.externalEventVersions.get(threadId) ?? 0) + 1);
    }
    this.boardVersion += 1;
  }

  private deleteThread(threadId: string, external = false): boolean {
    const removed = this.threads.delete(threadId);
    if (removed) this.bumpThreadVersion(threadId, external);
    return removed;
  }

  private upsertThread(
    thread: ThreadSummary,
    tone: TrackedThread["tone"],
    code: TrackedThread["code"],
    extra?: {
      detail?: string | null;
      uxSource?: UxSignalSource;
      sinceMsOverride?: number;
      updatedAtMsOverride?: number;
      doneAtMsOverride?: number | null;
      external?: boolean;
    },
  ): void {
    const nowMs = this.now();
    const prev = this.threads.get(thread.id);
    const sameBucket = prev?.tone === tone;
    const sinceMs =
      extra?.sinceMsOverride !== undefined
        ? extra.sinceMsOverride
        : sameBucket
          ? prev.sinceMs
          : nowMs;
    const updatedAtMs =
      extra?.updatedAtMsOverride !== undefined
        ? extra.updatedAtMsOverride
        : sameBucket
          ? prev.updatedAtMs
          : nowMs;
    const read = tone !== "working" && isThreadRead(thread);
    const readAtMs = read
      ? typeof thread.lastReadAt === "number"
        ? thread.lastReadAt
        : (prev?.readAtMs ?? nowMs)
      : null;
    const doneAtMs =
      tone === "done"
        ? (extra?.doneAtMsOverride ?? (prev?.tone === "done" ? (prev.doneAtMs ?? nowMs) : nowMs))
        : null;
    const uxSource =
      extra?.uxSource !== undefined
        ? extra.uxSource
        : tone === "working"
          ? null
          : (prev?.uxSource ?? null);

    this.threads.set(thread.id, {
      id: thread.id,
      title: cleanThreadTitle(thread.title, thread.id),
      tone,
      code,
      sinceMs,
      updatedAtMs,
      detail: extra?.detail !== undefined ? extra.detail : null,
      readAtMs,
      doneAtMs,
      uxSource,
    });
    this.bumpThreadVersion(thread.id, Boolean(extra?.external));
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
        this.upsertThread(root, "working", "working", { uxSource: null, external: true });
        await this.persistThreads();
        this.scheduleSync("child.active");
      }
      return;
    }
    if (!this.shouldTrackRoot(thread, config)) return;
    this.upsertThread(thread, "working", "working", { uxSource: null, external: true });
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
    this.upsertThread(target, tone, code, { uxSource: null, external: true });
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

    // Keep thread in waiting if a pending interaction is still attached after turn idle.
    try {
      const pending = await this.bb.sdk.threads.interactions.list({ threadId: thread.id });
      if (pending.length > 0) {
        const { tone, code } = classifyPendingInteraction(pending[0]?.payload?.kind);
        this.upsertThread(thread, tone, code, { uxSource: null, external: true });
        await this.persistThreads();
        this.scheduleSync("thread.idle.interaction");
        return;
      }
    } catch {
      // ignore transient SDK error
    }

    // Keep root working while child subagents or background agents are still active.
    if (
      (this.runningChildrenByRoot.get(thread.id)?.size ?? 0) > 0 ||
      (thread.activeBackgroundAgentCount ?? 0) > 0
    ) {
      this.upsertThread(thread, "working", "working", { uxSource: null, external: true });
      await this.persistThreads();
      this.scheduleSync("thread.idle.bg");
      return;
    }

    let latestThread: ThreadSummary = thread;
    try {
      latestThread = await this.bb.sdk.threads.get({ threadId: thread.id });
    } catch {
      // fall back to event payload
    }
    if (latestThread.status === "active" || latestThread.status === "starting") {
      return;
    }
    if (isThreadRead(latestThread)) {
      const existing = this.threads.get(thread.id);
      if (!existing?.uxSource) {
        this.deleteThread(thread.id, true);
        await this.persistThreads();
        this.scheduleSync("thread.idle.read");
      }
      return;
    }

    const nowMs = this.now();
    const attnMs = resolveAttentionMs(latestThread, nowMs);
    const outcome = classifyIdleText(lastAssistantText);
    this.upsertThread(latestThread, outcome.tone, outcome.code, {
      detail: outcome.detail,
      uxSource: null,
      sinceMsOverride: attnMs,
      updatedAtMsOverride: attnMs,
      doneAtMsOverride: outcome.tone === "done" ? attnMs : null,
      external: true,
    });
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
    const nowMs = this.now();
    const detail = error ? String(error).slice(0, 80) : "run failed";
    this.upsertThread(target, "alert", "run_failed", {
      detail,
      uxSource: null,
      sinceMsOverride: nowMs,
      updatedAtMsOverride: nowMs,
      external: true,
    });
    await this.persistThreads();
    this.scheduleSync("thread.failed");
  }

  async onThreadRemoved(thread: ThreadSummary): Promise<void> {
    if (this.deleteThread(thread.id, true)) {
      await this.persistThreads();
      this.scheduleSync("thread.removed");
    }
  }

  async onThreadRead(thread: ThreadSummary): Promise<void> {
    const rec = this.threads.get(thread.id);
    if (!rec) return;
    // Sidebar badges managed by `ux-tweaks` stay until replied/dismissed or stale-read expiry.
    if (rec.uxSource) {
      void this.reconcile();
      return;
    }
    if (rec.tone === "done" || rec.tone === "waiting") {
      this.deleteThread(thread.id, true);
      await this.persistThreads();
      this.scheduleSync("thread.read");
      return;
    }
    if (rec.tone === "alert") {
      const nowMs = this.now();
      if (this.lastUnshippedAvailable) {
        this.deleteThread(thread.id, true);
        await this.persistThreads();
        this.scheduleSync("thread.read.alert");
        return;
      }
      const config = await this.getConfig();
      const readAtMs = typeof thread.lastReadAt === "number" ? thread.lastReadAt : nowMs;
      const attnMs = resolveAttentionMs(thread, rec.updatedAtMs);
      if (
        isStaleReadAlert({
          lastReadAt: readAtMs,
          latestAttentionAt: thread.latestAttentionAt ?? attnMs,
          alertAtMs: attnMs,
          nowMs,
          staleReadAlertSeconds: config.staleReadAlertSeconds,
        })
      ) {
        this.deleteThread(thread.id, true);
        await this.persistThreads();
        this.scheduleSync("thread.read.stale-alert");
        return;
      }
      if (rec.readAtMs === null) {
        rec.readAtMs = readAtMs;
        this.bumpThreadVersion(thread.id, true);
        await this.persistThreads();
      }
    }
  }

  async onThreadEvents(thread: ThreadSummary): Promise<void> {
    const rec = this.threads.get(thread.id);
    if (!rec) return;
    const nextTitle = cleanThreadTitle(thread.title, thread.id);
    if (nextTitle !== rec.title) {
      rec.title = nextTitle;
      this.bumpThreadVersion(thread.id, true);
      await this.persistThreads();
      this.scheduleSync("thread.title");
    }
  }

  async reconcile(
    arg?: AbortSignal | { signal?: AbortSignal; forceSync?: boolean; reason?: string },
  ): Promise<SyncOutcome> {
    const signal =
      arg && typeof (arg as AbortSignal).aborted === "boolean"
        ? (arg as AbortSignal)
        : (arg as { signal?: AbortSignal } | undefined)?.signal;
    const forceSync =
      arg && typeof (arg as AbortSignal).aborted !== "boolean"
        ? Boolean((arg as { forceSync?: boolean }).forceSync)
        : false;
    const reason =
      arg && typeof (arg as AbortSignal).aborted !== "boolean"
        ? ((arg as { reason?: string }).reason ?? "reconcile")
        : "reconcile";

    const config = await this.getConfig();
    const nowMs = this.now();
    const keepDoneMs = Math.max(0, config.keepDoneSeconds) * 1000;
    const activeIds = new Set<string>();
    const waitingIds = new Set<string>();
    const uxManagedIds = new Set<string>();
    const pendingInteractionIds = new Set<string>();
    const freshChildren = new Map<string, Set<string>>();
    const reconcileStartVersions = new Map(this.threadVersions);
    const reconcileStartExtVersions = new Map(this.externalEventVersions);
    const changedByEventSinceStart = (tid: string): boolean =>
      (this.externalEventVersions.get(tid) ?? 0) !== (reconcileStartExtVersions.get(tid) ?? 0);
    const reconcileErrors: string[] = [];
    let listRunningOk = false;
    let listOk = false;

    try {
      const uxSignalsPromise = this.loadUxTweaksSignals(signal);
      let running: Awaited<ReturnType<typeof this.bb.sdk.threads.listRunning>> = [];
      try {
        running = await this.bb.sdk.threads.listRunning({ signal });
        listRunningOk = true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        reconcileErrors.push(`listRunning: ${msg}`);
        this.bb.log.warn(`ThreadDeck reconcile listRunning failed: ${msg}`);
      }
      const uxSignals = await uxSignalsPromise;

      if (listRunningOk) {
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
              this.deleteThread(thread.id);
              continue;
            }

            activeIds.add(target.id);
            if (changedByEventSinceStart(target.id)) continue;
            if (pendingKind) {
              waitingIds.add(target.id);
              pendingInteractionIds.add(target.id);
              const { tone, code } = classifyPendingInteraction(pendingKind);
              this.upsertThread(target, tone, code, { uxSource: null });
            } else if (!waitingIds.has(target.id)) {
              this.upsertThread(target, "working", "working", { uxSource: null });
            }
          } catch {
            // ignore skipped thread
          }
        }

        this.runningChildrenByRoot = freshChildren;
      } else {
        // When listRunning failed, preserve existing roots with tracked running children as active so
        // threads.list and ux-tweaks loops cannot overwrite their unconfirmed working/waiting/alert states.
        for (const [id, set] of this.runningChildrenByRoot) {
          if (set.size > 0 && this.threads.has(id)) {
            activeIds.add(id);
          }
        }
      }

      // Paginate active root threads for pending interactions, background commands, unread errors, and recent unread done.
      if (typeof this.bb.sdk.threads.list !== "function") {
        listOk = true;
      } else {
        try {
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
              if (signal?.aborted) break;
              if (item.archivedAt !== null || item.deletedAt !== null) continue;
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
                try {
                  const full = await this.bb.sdk.threads.get({ threadId: item.id, signal });
                  if (this.shouldTrackRoot(full, config)) {
                    let pendingKind = "interaction";
                    try {
                      const ints = await this.bb.sdk.threads.interactions.list({
                        threadId: full.id,
                        signal,
                      });
                      if (ints.length > 0) {
                        pendingKind = ints[0]?.payload?.kind ?? "interaction";
                      }
                    } catch {
                      // ignore
                    }
                    if (changedByEventSinceStart(full.id)) continue;
                    pendingInteractionIds.add(full.id);
                    activeIds.add(full.id);
                    waitingIds.add(full.id);
                    const { tone, code } = classifyPendingInteraction(pendingKind);
                    this.upsertThread(full, tone, code, { uxSource: null });
                  }
                } catch {
                  // ignore
                }
              } else if (hasBg && !activeIds.has(item.id)) {
                try {
                  const full = await this.bb.sdk.threads.get({ threadId: item.id, signal });
                  if (!changedByEventSinceStart(full.id) && this.shouldTrackRoot(full, config)) {
                    activeIds.add(full.id);
                    this.upsertThread(full, "working", "working", { uxSource: null });
                  }
                } catch {
                  // ignore
                }
              } else if (isError && !activeIds.has(item.id) && !this.threads.has(item.id)) {
                try {
                  const full = await this.bb.sdk.threads.get({ threadId: item.id, signal });
                  if (!changedByEventSinceStart(full.id) && this.shouldTrackRoot(full, config) && !isThreadRead(full)) {
                    const attnMs = resolveAttentionMs(full, nowMs);
                    this.upsertThread(full, "alert", "run_failed", {
                      detail: "run failed",
                      uxSource: null,
                      sinceMsOverride: attnMs,
                      updatedAtMsOverride: attnMs,
                    });
                  }
                } catch {
                  // ignore
                }
              } else if (
                keepDoneMs > 0 &&
                item.status === "idle" &&
                !activeIds.has(item.id) &&
                !uxSignals.unshippedProd.has(item.id) &&
                !uxSignals.needsReply.has(item.id) &&
                !isThreadRead(item)
              ) {
                const attnMs = resolveAttentionMs(item, nowMs);
                if (nowMs - attnMs < keepDoneMs) {
                  const existing = this.threads.get(item.id);
                  if (!existing || existing.tone === "done") {
                    try {
                      const full = await this.bb.sdk.threads.get({ threadId: item.id, signal });
                      if (!changedByEventSinceStart(full.id) && this.shouldTrackRoot(full, config) && !isThreadRead(full)) {
                        const fullAttn = resolveAttentionMs(full, nowMs);
                        if (nowMs - fullAttn < keepDoneMs) {
                          this.upsertThread(full, "done", "done", {
                            detail: null,
                            uxSource: null,
                            sinceMsOverride: fullAttn,
                            updatedAtMsOverride: fullAttn,
                            doneAtMsOverride: fullAttn,
                          });
                        }
                      }
                    } catch {
                      // ignore
                    }
                  }
                }
              }
            }
            if (listed.length < THREAD_LIST_PAGE_SIZE) break;
          }
          listOk = true;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          reconcileErrors.push(`threads.list: ${msg}`);
          this.bb.log.warn(`ThreadDeck reconcile threads.list failed: ${msg}`);
        }
      }

      // Optional sidebar bridge (`ux-tweaks`): active/running > red unshipped-prod > orange needs-reply.
      if (uxSignals.unshippedProdAvailable) {
        for (const [threadId, item] of uxSignals.unshippedProd) {
          if (signal?.aborted) break;
          if (activeIds.has(threadId) || changedByEventSinceStart(threadId)) continue;
          if (!listOk && this.threads.get(threadId)?.tone === "working") continue;
          try {
            const full = await this.bb.sdk.threads.get({ threadId, signal });
            if (changedByEventSinceStart(threadId)) continue;
            if (full.status === "active" || full.status === "starting") {
              continue;
            }
            if (!this.shouldTrackRoot(full, config)) {
              this.deleteThread(threadId);
              continue;
            }
            const attnMs = resolveAttentionMs(full, nowMs);
            if (
              isStaleReadAlert({
                lastReadAt: full.lastReadAt,
                latestAttentionAt: full.latestAttentionAt,
                alertAtMs: attnMs,
                nowMs,
                staleReadAlertSeconds: config.staleReadAlertSeconds,
              })
            ) {
              this.deleteThread(threadId);
              continue;
            }
            uxManagedIds.add(threadId);
            const mapped = mapUnshippedKindToProtocol(item.kind);
            const detail = item.reason?.trim().slice(0, 80) || mapped.fallbackDetail;
            this.upsertThread(full, mapped.tone, mapped.code, {
              detail,
              uxSource: "unshipped-prod",
              sinceMsOverride: attnMs,
              updatedAtMsOverride: attnMs,
            });
          } catch {
            // ignore deleted/missing thread
          }
        }
      }

      if (uxSignals.needsReplyAvailable) {
        for (const [threadId, item] of uxSignals.needsReply) {
          if (signal?.aborted) break;
          if (activeIds.has(threadId) || uxManagedIds.has(threadId) || changedByEventSinceStart(threadId)) continue;
          if (!listOk && this.threads.get(threadId)?.tone === "working") continue;
          if (!uxSignals.unshippedProdAvailable && this.threads.get(threadId)?.uxSource === "unshipped-prod") continue;
          try {
            const full = await this.bb.sdk.threads.get({ threadId, signal });
            if (changedByEventSinceStart(threadId)) continue;
            if (full.status === "active" || full.status === "starting") {
              continue;
            }
            if (!this.shouldTrackRoot(full, config)) {
              this.deleteThread(threadId);
              continue;
            }
            uxManagedIds.add(threadId);
            const attnMs = resolveAttentionMs(full, nowMs);
            const mapped = mapNeedsReplyKindToProtocol(item.kind);
            const detail = item.reason?.trim().slice(0, 80) || null;
            this.upsertThread(full, mapped.tone, mapped.code, {
              detail,
              uxSource: "needs-reply",
              sinceMsOverride: attnMs,
              updatedAtMsOverride: attnMs,
            });
          } catch {
            // ignore deleted/missing thread
          }
        }
      }

      // Re-verify all non-active and non-uxManaged tracked threads against fresh BB SDK state.
      for (const [id, rec] of [...this.threads.entries()]) {
        if (activeIds.has(id) || uxManagedIds.has(id)) continue;
        // Skip threads mutated concurrently after reconcile started (e.g., onThreadActive arrived mid-reconcile).
        const startVer = reconcileStartVersions.get(id) ?? 0;
        const verBeforeAwait = this.threadVersions.get(id) ?? 0;
        if (verBeforeAwait !== startVer) continue;
        try {
          const fresh = await this.bb.sdk.threads.get({ threadId: id, signal });
          if ((this.threadVersions.get(id) ?? 0) !== verBeforeAwait) continue;
          if (
            fresh.archivedAt !== null ||
            fresh.deletedAt !== null ||
            !this.shouldTrackRoot(fresh, config)
          ) {
            this.deleteThread(id);
            continue;
          }

          if (!pendingInteractionIds.has(id)) {
            let pendingCount = 0;
            let pendingKind: string | undefined;
            try {
              const pending = await this.bb.sdk.threads.interactions.list({
                threadId: id,
                signal,
              });
              pendingCount = pending.length;
              pendingKind = pending[0]?.payload?.kind;
            } catch {
              // ignore
            }
            if ((this.threadVersions.get(id) ?? 0) !== verBeforeAwait) continue;
            if (pendingCount > 0) {
              const { tone, code } = classifyPendingInteraction(pendingKind);
              this.upsertThread(fresh, tone, code, { uxSource: null });
              continue;
            }
          }

          if (
            !listRunningOk &&
            (this.runningChildrenByRoot.get(id)?.size ?? 0) > 0 &&
            (rec.tone === "waiting" || rec.tone === "alert")
          ) {
            // Preserve child-driven waiting/alert status on root even when root itself is idle & read during listRunning outage.
            rec.title = cleanThreadTitle(fresh.title, fresh.id);
            continue;
          }

          const freshActive =
            fresh.status === "active" ||
            fresh.status === "starting" ||
            (fresh.activeBackgroundAgentCount ?? 0) > 0 ||
            (listRunningOk && (this.runningChildrenByRoot.get(id)?.size ?? 0) > 0);
          if (freshActive) {
            if (rec.tone !== "working") {
              this.upsertThread(fresh, "working", "working", { uxSource: null });
            } else {
              rec.title = cleanThreadTitle(fresh.title, fresh.id);
            }
            continue;
          }

          const readInBb = isThreadRead(fresh);
          const attnMs = resolveAttentionMs(fresh, rec.updatedAtMs);

          if (rec.uxSource) {
            const owningSourceAvailable =
              (rec.uxSource === "unshipped-prod" && uxSignals.unshippedProdAvailable) ||
              (rec.uxSource === "needs-reply" && uxSignals.needsReplyAvailable);
            if (!owningSourceAvailable) {
              // Owning ux-tweaks source failed/unavailable — preserve active badge rather than dropping it.
              rec.title = cleanThreadTitle(fresh.title, fresh.id);
              continue;
            }
            // Badge was confirmed absent from its owning ux-tweaks source (answered, dismissed, shipped, or CI green).
            if (readInBb || keepDoneMs <= 0 || nowMs - attnMs >= keepDoneMs) {
              this.deleteThread(id);
            } else {
              this.upsertThread(fresh, "done", "done", {
                detail: null,
                uxSource: null,
                sinceMsOverride: attnMs,
                updatedAtMsOverride: attnMs,
                doneAtMsOverride: attnMs,
              });
            }
            continue;
          }

          if (rec.tone === "working") {
            const isErr =
              fresh.status === "error" || fresh.runtime?.displayStatus === "error";
            if (isErr) {
              if (readInBb) {
                this.deleteThread(id);
              } else {
                this.upsertThread(fresh, "alert", "run_failed", {
                  detail: rec.detail ?? "run failed",
                  uxSource: null,
                  sinceMsOverride: attnMs,
                  updatedAtMsOverride: attnMs,
                });
              }
            } else if (!listRunningOk || !listOk) {
              // Cannot confirm background/running activity ended when BB listRunning/list failed; preserve working.
              rec.title = cleanThreadTitle(fresh.title, fresh.id);
            } else if (readInBb || keepDoneMs <= 0) {
              this.deleteThread(id);
            } else {
              this.upsertThread(fresh, "done", "done", {
                detail: null,
                uxSource: null,
                sinceMsOverride: attnMs,
                updatedAtMsOverride: attnMs,
                doneAtMsOverride: attnMs,
              });
            }
            continue;
          }

          if (rec.tone === "alert") {
            if (
              isStaleReadAlert({
                lastReadAt: fresh.lastReadAt,
                latestAttentionAt: fresh.latestAttentionAt,
                alertAtMs: attnMs,
                nowMs,
                staleReadAlertSeconds: config.staleReadAlertSeconds,
              })
            ) {
              this.deleteThread(id);
              continue;
            }
            if (readInBb && uxSignals.unshippedProdAvailable) {
              // With `unshipped-prod` confirmed available, persistent red alerts are owned by `unshipped-prod`.
              this.deleteThread(id);
              continue;
            }
            rec.readAtMs = readInBb ? (fresh.lastReadAt ?? nowMs) : null;
            rec.updatedAtMs = attnMs;
            rec.title = cleanThreadTitle(fresh.title, fresh.id);
            continue;
          }

          if (rec.tone === "waiting" || rec.tone === "done") {
            if (readInBb) {
              this.deleteThread(id);
              continue;
            }
            if (
              rec.tone === "done" &&
              rec.doneAtMs !== null &&
              nowMs - rec.doneAtMs >= keepDoneMs
            ) {
              this.deleteThread(id);
              continue;
            }
            rec.title = cleanThreadTitle(fresh.title, fresh.id);
          }
        } catch (err) {
          const msg = String(err).toLowerCase();
          if (msg.includes("404") || msg.includes("not found") || msg.includes("deleted")) {
            if ((this.threadVersions.get(id) ?? 0) === verBeforeAwait) {
              this.deleteThread(id);
            }
          }
        }
      }

      await this.persistThreads();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      reconcileErrors.push(msg);
      this.bb.log.warn(`ThreadDeck reconcile warning: ${msg}`);
    }

    const reconcileFailed = reconcileErrors.length > 0;
    const reconcileStatus: "ok" | "partial" | "error" = !reconcileFailed
      ? "ok"
      : listRunningOk
        ? "partial"
        : "error";
    const reconcileDetail = reconcileFailed ? reconcileErrors.join("; ") : null;

    const currentBoardJson = JSON.stringify(
      buildBoardPayload([...this.threads.values()], config, nowMs),
    );
    const boardChanged =
      this.lastSyncedBoardJson !== "" && currentBoardJson !== this.lastSyncedBoardJson;
    const heartbeatDue = nowMs - this.lastPushAtMs >= this.heartbeatIntervalMs;

    if (forceSync || boardChanged || heartbeatDue || this.lastPushAtMs === 0) {
      const pushOutcome = await this.syncNow(
        forceSync ? reason : boardChanged ? "reconcile" : "heartbeat",
        signal,
      );
      const pushStatus: SyncOutcome["pushStatus"] =
        pushOutcome.status === "idle" ? "skipped" : pushOutcome.status;
      if (forceSync && reconcileFailed) {
        this.lastOutcome = {
          ...pushOutcome,
          status: "error",
          detail: `reconcile ${reconcileStatus} (${reconcileDetail}); push: ${pushOutcome.status} (${pushOutcome.detail})`,
          reconcileStatus,
          reconcileDetail,
          pushStatus,
        };
        return this.lastOutcome;
      }
      this.lastOutcome = {
        ...pushOutcome,
        reconcileStatus,
        reconcileDetail,
        pushStatus,
      };
      return this.lastOutcome;
    }
    return {
      ...this.lastOutcome,
      reconcileStatus,
      reconcileDetail,
      pushStatus: "skipped",
    };
  }

  async syncNow(reason: string, signal?: AbortSignal): Promise<SyncOutcome> {
    const targetVersion = this.boardVersion;
    while (this.syncInFlight) {
      await this.syncInFlight;
      if (this.lastSyncedVersion >= targetVersion && this.lastOutcome.status === "ok") {
        return this.lastOutcome;
      }
    }
    let run: Promise<SyncOutcome>;
    run = this.doSync(reason, signal).finally(() => {
      if (this.syncInFlight === run) this.syncInFlight = null;
    });
    this.syncInFlight = run;
    const outcome = await run;
    if (outcome.status === "ok" && this.boardVersion > this.lastSyncedVersion && !signal?.aborted) {
      return this.syncNow(`${reason}.flush`, signal);
    }
    return outcome;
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

    const capturedVersion = this.boardVersion;
    const payload = buildBoardPayload([...this.threads.values()], config, nowMs);
    const payloadJson = JSON.stringify(payload);
    try {
      await this.relay.putBoard(config.relayUrl, this.channel.channelToken, payload, signal);
      this.lastPushAtMs = nowMs;
      this.lastSyncedBoardJson = payloadJson;
      this.lastSyncedVersion = capturedVersion;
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
