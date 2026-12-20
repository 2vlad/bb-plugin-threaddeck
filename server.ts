import { execFile } from "node:child_process";
import os from "node:os";
import { promisify } from "node:util";
import QRCode from "qrcode";

const execFileAsync = promisify(execFile);

async function detectBbServerUrl(): Promise<string> {
  try {
    const bin = process.env.BB_CLI || "bb";
    const { stdout } = await execFileAsync(bin, ["account", "status", "--json"], {
      timeout: 3000,
    });
    const parsed = JSON.parse(stdout) as { account?: { serverUrl?: unknown } };
    const url = typeof parsed?.account?.serverUrl === "string" ? parsed.account.serverUrl.trim() : "";
    if (url.startsWith("https://") || url.startsWith("http://")) {
      return url.replace(/\/+$/, "");
    }
  } catch {
    // non-fatal: user may not be signed into bb account
  }
  return "";
}
import {
  cliCommand,
  defineCli,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { ThreadDeckRelayClient, type FetchLike } from "./src/relay-client.ts";
import { ThreadDeckTracker } from "./src/tracker.ts";
import {
  DEFAULT_KEEP_DONE_SECONDS,
  DEFAULT_RELAY_URL,
  DEFAULT_STALE_READ_ALERT_SECONDS,
  type PrivacyMode,
  type ThreadDeckConfig,
} from "./src/types.ts";

export interface ThreadDeckPluginOptions {
  fetch?: FetchLike;
  uxTweaksFetch?: FetchLike;
  uxTweaksBaseUrl?: string | null;
  now?: () => number;
  reconcileIntervalMs?: number;
  heartbeatIntervalMs?: number;
  debounceMs?: number;
}

const DEFAULT_RECONCILE_INTERVAL_MS = 15_000;

function waitWithSignal(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function formatStatusText(
  config: ThreadDeckConfig,
  snap: ReturnType<ThreadDeckTracker["getSnapshot"]>,
): string {
  const lines = [
    `Enabled: ${config.enabled}`,
    `Paired: ${snap.paired ? `yes (${snap.channelId})` : "no (run `bb threaddeck pair`)"}`,
    `Host label: ${config.hostLabel}`,
    `Relay URL: ${config.relayUrl}`,
    `Privacy mode: ${config.privacyMode}`,
    `Sidebar bridge (ux-tweaks): ${
      snap.uxBridgeAvailable ? "connected (unshipped-prod + needs-reply)" : "standalone"
    }`,
    `Keep done: ${config.keepDoneSeconds}s · Stale read alert: ${config.staleReadAlertSeconds}s`,
    `Tracked threads: ${snap.threads.length}`,
    `Last sync: [${snap.lastOutcome.status}] ${snap.lastOutcome.detail}${
      snap.lastOutcome.atMs ? ` (${new Date(snap.lastOutcome.atMs).toISOString()})` : ""
    }`,
  ];
  if (snap.threads.length > 0) {
    lines.push("", "Threads:");
    for (const t of snap.threads) {
      lines.push(`  - [${t.tone}:${t.code}] ${t.title} (${t.id})`);
    }
  }
  return lines.join("\n");
}

export function createThreadDeckPlugin(options: ThreadDeckPluginOptions = {}) {
  return async function plugin(bb: BbPluginApi): Promise<void> {
    const fallbackAppUrl = bb.server.experimental_appUrl?.trim() || "";
    const defaultHostLabel = os.hostname().replace(/\.local$/, "") || "bb-host";

    const settings = bb.settings.define({
      enabled: {
        type: "boolean",
        label: "Enable iOS Live Activities",
        default: true,
      },
      privacyMode: {
        type: "select",
        label: "Privacy mode",
        options: ["titles", "masked"],
        experimental_optionLabels: {
          titles: "Titles & tap-to-open links",
          masked: "Masked (no thread titles or URLs)",
        },
        default: "titles",
      },
      hostLabel: {
        type: "string",
        label: "Machine label shown in ThreadDeck",
        default: defaultHostLabel,
      },
      relayUrl: {
        type: "string",
        label: "Push Relay URL",
        default: DEFAULT_RELAY_URL,
      },
      appBaseUrl: {
        type: "string",
        label: "BB web URL for tap-to-open links (auto-detected if empty)",
        default: "",
      },
      includeChildThreads: {
        type: "boolean",
        label: "Track subagent child threads separately",
        default: false,
      },
      includeHiddenThreads: {
        type: "boolean",
        label: "Include hidden threads",
        default: false,
      },
      keepDoneSeconds: {
        type: "number",
        label: "Keep unread completed threads (seconds)",
        default: DEFAULT_KEEP_DONE_SECONDS,
      },
      staleReadAlertSeconds: {
        type: "number",
        label: "Hide read alerts older than (seconds, 0 = never)",
        default: DEFAULT_STALE_READ_ALERT_SECONDS,
      },
    });

    let detectedAppUrl: string | null =
      fallbackAppUrl.startsWith("https://") || fallbackAppUrl.startsWith("http://")
        ? fallbackAppUrl.replace(/\/+$/, "")
        : null;

    async function resolveAppBaseUrl(explicit: string): Promise<string> {
      const trimmed = explicit.trim().replace(/\/+$/, "");
      if (trimmed.startsWith("https://") || trimmed.startsWith("http://")) {
        return trimmed;
      }
      if (detectedAppUrl === null) {
        detectedAppUrl = await detectBbServerUrl();
      }
      return detectedAppUrl;
    }

    async function getConfig(): Promise<ThreadDeckConfig> {
      const vals = await settings.get();
      const rawPrivacy = vals.privacyMode === "masked" ? "masked" : "titles";
      const explicitAppUrl = typeof vals.appBaseUrl === "string" ? vals.appBaseUrl : "";
      const appBaseUrl = await resolveAppBaseUrl(explicitAppUrl);
      return {
        enabled: vals.enabled !== false,
        privacyMode: rawPrivacy as PrivacyMode,
        hostLabel:
          typeof vals.hostLabel === "string" && vals.hostLabel.trim()
            ? vals.hostLabel.trim().slice(0, 48)
            : defaultHostLabel,
        relayUrl:
          typeof vals.relayUrl === "string" && vals.relayUrl.trim()
            ? vals.relayUrl.trim()
            : DEFAULT_RELAY_URL,
        appBaseUrl,
        includeChildThreads: vals.includeChildThreads === true,
        includeHiddenThreads: vals.includeHiddenThreads === true,
        keepDoneSeconds:
          typeof vals.keepDoneSeconds === "number" && Number.isFinite(vals.keepDoneSeconds)
            ? vals.keepDoneSeconds
            : DEFAULT_KEEP_DONE_SECONDS,
        staleReadAlertSeconds:
          typeof vals.staleReadAlertSeconds === "number" &&
          Number.isFinite(vals.staleReadAlertSeconds)
            ? vals.staleReadAlertSeconds
            : DEFAULT_STALE_READ_ALERT_SECONDS,
      };
    }

    const relayClient = new ThreadDeckRelayClient({ fetch: options.fetch });
    const uxTweaksBaseUrl =
      options.uxTweaksBaseUrl !== undefined
        ? options.uxTweaksBaseUrl
        : options.fetch && !options.uxTweaksFetch
          ? null
          : undefined;
    const tracker = new ThreadDeckTracker({
      bb,
      getConfig,
      relayClient,
      uxTweaksFetch: options.uxTweaksFetch,
      uxTweaksBaseUrl,
      now: options.now,
      debounceMs: options.debounceMs,
      heartbeatIntervalMs: options.heartbeatIntervalMs,
    });

    settings.onChange(() => {
      void tracker.onSettingsChanged();
    });

    bb.events.on("thread.active", ({ thread }) => {
      void tracker.onThreadActive(thread);
    });
    bb.events.on("interaction.pending", ({ thread, interaction }) => {
      void tracker.onInteractionPending(thread, interaction);
    });
    bb.events.on("thread.idle", ({ thread, lastAssistantText }) => {
      void tracker.onThreadIdle(thread, lastAssistantText);
    });
    bb.events.on("thread.failed", ({ thread, error }) => {
      void tracker.onThreadFailed(thread, error);
    });
    bb.events.on("thread.archived", ({ thread }) => {
      void tracker.onThreadRemoved(thread);
    });
    bb.events.on("thread.deleted", ({ thread }) => {
      void tracker.onThreadRemoved(thread);
    });
    bb.events.on("experimental_thread.read", ({ thread }) => {
      void tracker.onThreadRead(thread);
    });
    bb.events.on("experimental_thread.events", ({ thread }) => {
      void tracker.onThreadEvents(thread);
    });

    const reconcileMs = options.reconcileIntervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS;

    bb.background.service("threaddeck-reconciler", {
      async start(signal) {
        await tracker.init();
        while (!signal.aborted) {
          const cont = await waitWithSignal(reconcileMs, signal);
          if (!cont) break;
          await tracker.reconcile(signal);
        }
        tracker.dispose();
      },
    });

    bb.cli.register(
      defineCli({
        name: "threaddeck",
        summary: "Pair BB with ThreadDeck iOS Live Activities and manage board sync",
        commands: {
          pair: cliCommand({
            summary: "Show a 1-tap iPhone link, 6-digit code, and QR code to pair ThreadDeck",
            options: {
              json: { type: "boolean", description: "Output machine-readable JSON" },
              "no-qr": { type: "boolean", description: "Omit terminal QR code (mobile-friendly)" },
            },
            async run(input) {
              const res = await tracker.pair();
              const config = await getConfig();
              const pairWebUrl =
                res.pairWebUrl ||
                `${config.relayUrl.replace(/\/+$/, "")}/pair?secret=${encodeURIComponent(res.pairSecret)}&code=${encodeURIComponent(res.pairCode)}`;
              if (input.options.json) {
                return {
                  exitCode: 0,
                  stdout: JSON.stringify(
                    {
                      ok: true,
                      channelId: res.channelId,
                      hostLabel: res.hostLabel,
                      reusedChannel: res.reusedChannel,
                      pairWebUrl,
                      pairUrl: res.pairUrl,
                      pairCode: res.pairCode,
                      expiresAt: res.expiresAt,
                    },
                    null,
                    2,
                  ),
                };
              }
              const expMs = res.expiresAt < 10_000_000_000 ? res.expiresAt * 1000 : res.expiresAt;
              const expMin = Math.max(1, Math.round((expMs - Date.now()) / 60_000));
              const formattedCode =
                res.pairCode.length === 6
                  ? `${res.pairCode.slice(0, 3)} ${res.pairCode.slice(3)}`
                  : res.pairCode;
              const lines = [
                `Pair ThreadDeck (host: ${res.hostLabel}, expires in ~${expMin}m):`,
                "",
                `1-tap iPhone link (no camera needed):`,
                `  ${pairWebUrl}`,
                "",
                `6-digit code (enter in ThreadDeck → Pair Machine):`,
                `  ${formattedCode}`,
                "",
                `Direct app scheme: ${res.pairUrl}`,
              ];
              if (!input.options["no-qr"]) {
                const qrText = await QRCode.toString(res.pairUrl, {
                  type: "terminal",
                  small: true,
                });
                lines.push("", "QR code (from another screen):", "", qrText.trimEnd());
              }
              return { exitCode: 0, stdout: lines.join("\n") };
            },
          }),
          status: cliCommand({
            summary: "Show pairing status, privacy mode, relay URL, and tracked threads",
            options: {
              json: { type: "boolean", description: "Output machine-readable JSON" },
            },
            async run(input) {
              const config = await getConfig();
              const snap = tracker.getSnapshot();
              if (input.options.json) {
                return {
                  exitCode: 0,
                  stdout: JSON.stringify({ ok: true, config, ...snap }, null, 2),
                };
              }
              return { exitCode: 0, stdout: formatStatusText(config, snap) };
            },
          }),
          sync: cliCommand({
            summary: "Reconcile BB state and push the current thread board to the relay immediately",
            options: {
              json: { type: "boolean", description: "Output machine-readable JSON" },
            },
            async run(input) {
              const outcome = await tracker.reconcile({ forceSync: true, reason: "manual" });
              if (input.options.json) {
                return { exitCode: outcome.status === "error" ? 1 : 0, stdout: JSON.stringify(outcome, null, 2) };
              }
              return {
                exitCode: outcome.status === "error" ? 1 : 0,
                stdout: `[${outcome.status}] ${outcome.detail} (${outcome.threadCount} threads)`,
              };
            },
          }),
          reset: cliCommand({
            summary: "Clear stored channel credentials to pair a fresh channel",
            async run() {
              await tracker.resetChannel();
              return {
                exitCode: 0,
                stdout: "ThreadDeck channel credentials cleared. Run `bb threaddeck pair` to connect again.",
              };
            },
          }),
        },
      }),
    );
  };
}

export default createThreadDeckPlugin();
