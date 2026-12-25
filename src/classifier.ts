import type { StatusCode, Tone } from "./types.ts";

export interface ClassifiedOutcome {
  tone: Tone;
  code: StatusCode;
  detail: string | null;
}

const VERIFY_RE = /\bVERIFY\s+(PASS|FAIL|PARTIAL|INFRA)\b/gi;
const CI_FAIL_RE =
  /\b(?:CI\s+(?:failed|red|broken)|build\s+failed|typecheck\s+failed)\b|(?<!\b(?:0|no|zero)\s+)\btests?\s+failed\b(?!\s*[:=]\s*0\b)|тесты\s+упали|сборка\s+упала|CI\s+красн/i;
const BLOCKED_RE =
  /\bCAPGAP\b|\bblocked\s+(?:on|by)\b|заблокирован[ао]?|нужен\s+доступ|нет\s+доступа/i;
const DEPLOY_PENDING_RE =
  /\b(?:not\s+deployed|pending\s+deploy|deploy\s+pending|ready\s+to\s+deploy|unpushed\s+commits?)\b|не\s+задепло(?:ил|ено|ен)|нужен\s+деплой|ожидает\s+деплоя/i;
const APPROVAL_RE =
  /\b(?:please\s+(?:confirm|approve)|awaiting\s+(?:your\s+)?(?:approval|confirmation)|ready\s+to\s+(?:send|push|merge|delete))\b|подтверди(?:те)?|одобри(?:те)?|можно\s+(?:отправлять|пушить|мержить|удалять)\?/i;
// `\b` is ASCII-only in JS and must not sit next to Cyrillic letters.
const CHOICE_RE =
  /\b(?:which\s+(?:option|approach|one)|choose\s+(?:one|between)|pick\s+(?:one|an\s+option))\b|какой\s+вариант|выбери(?:те)?\s+вариант|вариант\s+1\b[\s\S]{0,120}вариант\s+2\b/i;
const QUESTION_RE = /[?？][\s"'»”’)\]*_`]*$/;

/**
 * Maps a BB pending interaction kind to a frozen Protocol v2 waiting status code.
 */
export function classifyPendingInteraction(kind: string | null | undefined): {
  tone: "waiting";
  code: StatusCode;
} {
  const k = (kind ?? "").toLowerCase();
  if (k.includes("question") || k.includes("ask") || k.includes("form")) {
    return { tone: "waiting", code: "question" };
  }
  if (k.includes("choice") || k.includes("select")) {
    return { tone: "waiting", code: "choice" };
  }
  return { tone: "waiting", code: "approval" };
}

/**
 * Deterministic, zero-LLM rule classifier for the assistant's final message on `thread.idle`.
 */
export function classifyIdleText(lastAssistantText: string | null | undefined): ClassifiedOutcome {
  const raw = (lastAssistantText ?? "").trim();
  if (!raw) {
    return { tone: "done", code: "done", detail: null };
  }

  // Focus on the tail of the message where verdicts and questions live.
  const tail = raw.length > 1600 ? raw.slice(-1600) : raw;

  // The last verdict wins ("VERIFY FAIL ... fixed ... VERIFY PASS" is a pass).
  const lastVerdict = [...tail.matchAll(VERIFY_RE)].at(-1)?.[1]?.toUpperCase();
  if (lastVerdict && lastVerdict !== "PASS") {
    return { tone: "alert", code: "ci_failed", detail: "verify failed" };
  }
  if (DEPLOY_PENDING_RE.test(tail)) {
    return { tone: "alert", code: "deploy_pending", detail: "deploy pending" };
  }
  if (BLOCKED_RE.test(tail)) {
    return { tone: "alert", code: "blocked", detail: "blocked" };
  }
  if (!lastVerdict && CI_FAIL_RE.test(tail)) {
    return { tone: "alert", code: "ci_failed", detail: "check failed" };
  }

  // Strip fenced code blocks before checking for conversational questions.
  const withoutCode = tail.replace(/```[\s\S]*?```/g, " ").trim();
  const lastParagraphs = withoutCode.split(/\n{2,}/).slice(-2).join("\n").trim();

  if (CHOICE_RE.test(lastParagraphs)) {
    return { tone: "waiting", code: "choice", detail: null };
  }
  if (APPROVAL_RE.test(lastParagraphs)) {
    return { tone: "waiting", code: "approval", detail: null };
  }
  if (QUESTION_RE.test(lastParagraphs)) {
    return { tone: "waiting", code: "question", detail: null };
  }

  return { tone: "done", code: "done", detail: null };
}

/**
 * Normalizes a thread title for compact Lock Screen display (clean whitespace, <= 64 chars).
 */
export function cleanThreadTitle(raw: string | null | undefined, fallbackId: string): string {
  const s = (raw ?? "").replace(/\s+/g, " ").trim();
  if (!s) return fallbackId.slice(0, 14);
  return s.length > 64 ? `${s.slice(0, 63)}…` : s;
}
