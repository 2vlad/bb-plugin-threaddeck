import type { FetchLike } from "./relay-client.ts";
import type { StatusCode, Tone } from "./types.ts";

export interface UxUnshippedItem {
  kind:
    | "pr_ci_failed"
    | "pr_conflict"
    | "pr_unmerged"
    | "deploy_failed"
    | "deploy_hold"
    | "worktree_unshipped"
    | "turn_failed"
    | string;
  reason?: string;
  expiresAt?: number;
}

export interface UxNeedsReplyItem {
  kind: "question" | "choice" | "approval" | "input" | "review" | string;
  reason?: string;
  expiresAt?: number;
}

export interface UxTweaksSignals {
  available: boolean;
  unshippedProdAvailable: boolean;
  needsReplyAvailable: boolean;
  unshippedProd: Map<string, UxUnshippedItem>;
  needsReply: Map<string, UxNeedsReplyItem>;
}

const UX_BRIDGE_TIMEOUT_MS = 2_000;

export function mapUnshippedKindToProtocol(kind: string): {
  tone: Extract<Tone, "alert">;
  code: Extract<StatusCode, "ci_failed" | "deploy_pending" | "blocked" | "run_failed">;
  fallbackDetail: string;
} {
  switch (kind) {
    case "pr_ci_failed":
      return { tone: "alert", code: "ci_failed", fallbackDetail: "CI failed" };
    case "pr_conflict":
      return { tone: "alert", code: "blocked", fallbackDetail: "merge conflict" };
    case "turn_failed":
      return { tone: "alert", code: "run_failed", fallbackDetail: "turn failed" };
    case "pr_unmerged":
      return { tone: "alert", code: "deploy_pending", fallbackDetail: "PR unmerged" };
    case "deploy_failed":
      return { tone: "alert", code: "deploy_pending", fallbackDetail: "deploy failed" };
    case "deploy_hold":
      return { tone: "alert", code: "deploy_pending", fallbackDetail: "deploy on hold" };
    case "worktree_unshipped":
      return { tone: "alert", code: "deploy_pending", fallbackDetail: "unshipped changes" };
    default:
      return { tone: "alert", code: "deploy_pending", fallbackDetail: "deploy pending" };
  }
}

export function mapNeedsReplyKindToProtocol(kind: string): {
  tone: Extract<Tone, "waiting">;
  code: Extract<StatusCode, "choice" | "approval" | "review" | "question">;
} {
  switch (kind) {
    case "choice":
      return { tone: "waiting", code: "choice" };
    case "approval":
      return { tone: "waiting", code: "approval" };
    case "review":
      return { tone: "waiting", code: "review" };
    case "question":
    case "input":
    default:
      return { tone: "waiting", code: "question" };
  }
}

async function fetchJsonRecord<T>(
  url: string,
  fetchImpl: FetchLike,
  signal?: AbortSignal,
): Promise<Record<string, T> | null> {
  try {
    const timeoutSignal = AbortSignal.timeout(UX_BRIDGE_TIMEOUT_MS);
    const combined = signal
      ? AbortSignal.any([signal, timeoutSignal])
      : timeoutSignal;
    const res = await fetchImpl(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: combined,
    });
    if (!res.ok) return null;
    const parsed = (await res.json()) as {
      ok?: boolean;
      items?: Record<string, T>;
    };
    if (!parsed || parsed.ok !== true || !parsed.items || typeof parsed.items !== "object") {
      return null;
    }
    return parsed.items;
  } catch {
    return null;
  }
}

/**
 * Optionally reads sidebar badges (`unshipped-prod` and `needs-reply`) from the local
 * `ux-tweaks` plugin if installed on this BB server. Silently returns `available: false`
 * when `ux-tweaks` is absent so ThreadDeck works identically in standalone installations.
 */
export async function fetchUxTweaksSignals(args: {
  loopbackBaseUrl: string | null | undefined;
  fetch?: FetchLike;
  signal?: AbortSignal;
}): Promise<UxTweaksSignals> {
  const empty: UxTweaksSignals = {
    available: false,
    unshippedProdAvailable: false,
    needsReplyAvailable: false,
    unshippedProd: new Map(),
    needsReply: new Map(),
  };
  const base = args.loopbackBaseUrl?.trim().replace(/\/+$/, "");
  if (!base) return empty;

  const fetchImpl = args.fetch ?? globalThis.fetch.bind(globalThis);
  const [unshippedRaw, needsReplyRaw] = await Promise.all([
    fetchJsonRecord<UxUnshippedItem>(
      `${base}/api/v1/plugins/ux-tweaks/http/unshipped-prod`,
      fetchImpl,
      args.signal,
    ),
    fetchJsonRecord<UxNeedsReplyItem>(
      `${base}/api/v1/plugins/ux-tweaks/http/needs-reply`,
      fetchImpl,
      args.signal,
    ),
  ]);

  if (unshippedRaw === null && needsReplyRaw === null) {
    return empty;
  }

  const unshippedProd = new Map<string, UxUnshippedItem>();
  if (unshippedRaw) {
    for (const [threadId, item] of Object.entries(unshippedRaw)) {
      if (item && typeof item.kind === "string") {
        unshippedProd.set(threadId, item);
      }
    }
  }

  const needsReply = new Map<string, UxNeedsReplyItem>();
  if (needsReplyRaw) {
    for (const [threadId, item] of Object.entries(needsReplyRaw)) {
      if (item && typeof item.kind === "string") {
        needsReply.set(threadId, item);
      }
    }
  }

  return {
    available: true,
    unshippedProdAvailable: unshippedRaw !== null,
    needsReplyAvailable: needsReplyRaw !== null,
    unshippedProd,
    needsReply,
  };
}
