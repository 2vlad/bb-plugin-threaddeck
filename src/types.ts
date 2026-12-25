export type Tone = "alert" | "waiting" | "done" | "working";

export type StatusCode =
  | "ci_failed"
  | "deploy_pending"
  | "blocked"
  | "run_failed"
  | "approval"
  | "choice"
  | "question"
  | "review"
  | "done"
  | "working";

export type PrivacyMode = "titles" | "masked";

export type UxSignalSource = "unshipped-prod" | "needs-reply" | null;

/**
 * Contract A (Plugin -> Relay `PUT /v1/board`).
 * Relay handles M:N merging, sorting, 4-tile projection, dedup, and APNs delivery.
 */
export interface BoardThreadInput {
  id: string;
  title: string;
  tone: Tone;
  code: StatusCode;
  /** Unix timestamp (seconds) when the thread started working or entered waiting/alert. */
  since: number;
  url?: string | null;
  detail?: string | null;
}

export interface BoardStateInput {
  hostLabel?: string;
  boardUrl?: string | null;
  masked?: boolean;
  threads: BoardThreadInput[];
}

export interface ChannelCredentials {
  channelId: string;
  channelToken: string;
  hostLabel: string;
  createdAtMs: number;
}

export interface PairResponse {
  ok: boolean;
  channelId: string;
  channelToken?: string;
  hostLabel: string;
  pairSecret: string;
  pairCode: string;
  pairUrl: string;
  pairWebUrl?: string;
  expiresAt: number;
}

export interface TrackedThread {
  id: string;
  title: string;
  tone: Tone;
  code: StatusCode;
  sinceMs: number;
  updatedAtMs: number;
  detail: string | null;
  readAtMs: number | null;
  doneAtMs: number | null;
  uxSource?: UxSignalSource;
}

export interface ThreadDeckConfig {
  enabled: boolean;
  privacyMode: PrivacyMode;
  hostLabel: string;
  relayUrl: string;
  appBaseUrl: string;
  includeChildThreads: boolean;
  includeHiddenThreads: boolean;
  keepDoneSeconds: number;
  staleReadAlertSeconds: number;
}

export interface SyncOutcome {
  status: "idle" | "ok" | "unpaired" | "disabled" | "error";
  detail: string;
  atMs: number | null;
  threadCount: number;
  reconcileStatus?: "ok" | "partial" | "error";
  reconcileDetail?: string | null;
  pushStatus?: "ok" | "unpaired" | "disabled" | "error" | "skipped";
}

export const DEFAULT_RELAY_URL = "https://relay.vladisdoing.uk";
export const DEFAULT_KEEP_DONE_SECONDS = 180;
export const DEFAULT_STALE_READ_ALERT_SECONDS = 21_600; // 6 hours
export const HEARTBEAT_INTERVAL_MS = 120_000; // 2 minutes
export const DEBOUNCE_MS = 350;
export const MAX_BOARD_THREADS = 50;
