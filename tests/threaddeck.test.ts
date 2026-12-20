import assert from "node:assert/strict";
import test from "node:test";
import {
  cleanThreadTitle,
  classifyIdleText,
  classifyPendingInteraction,
} from "../src/classifier.ts";
import { ThreadDeckRelayClient } from "../src/relay-client.ts";
import { buildBoardPayload } from "../src/tracker.ts";
import type { ThreadDeckConfig, TrackedThread } from "../src/types.ts";

const BASE_CONFIG: ThreadDeckConfig = {
  enabled: true,
  privacyMode: "titles",
  hostLabel: "dev-mac",
  relayUrl: "https://relay.vladisdoing.uk",
  appBaseUrl: "https://demo.getbb.app",
  includeChildThreads: false,
  includeHiddenThreads: false,
  keepDoneSeconds: 180,
  staleReadAlertSeconds: 21_600,
};

test("classifier detects alert, waiting, and done outcomes from idle text", () => {
  assert.deepEqual(
    classifyIdleText("Run finished:\nVERIFY FAIL head=abc123 failed=tests"),
    { tone: "alert", code: "ci_failed", detail: "verify failed" },
  );
  assert.deepEqual(
    classifyIdleText("Changes are committed locally, pending deploy to prod."),
    { tone: "alert", code: "deploy_pending", detail: "deploy pending" },
  );
  assert.deepEqual(
    classifyIdleText("Stopped.\nCAPGAP: no access to production key"),
    { tone: "alert", code: "blocked", detail: "blocked" },
  );
  assert.deepEqual(
    classifyIdleText("Which option do you prefer?"),
    { tone: "waiting", code: "choice", detail: null },
  );
  assert.deepEqual(
    classifyIdleText("Please confirm before I push this release."),
    { tone: "waiting", code: "approval", detail: null },
  );
  assert.deepEqual(
    classifyIdleText("Should I keep the existing database name?"),
    { tone: "waiting", code: "question", detail: null },
  );
  assert.deepEqual(
    classifyIdleText("All tests pass.\nVERIFY PASS head=abc123 failed=- skipped=- time=2s"),
    { tone: "done", code: "done", detail: null },
  );
  // Question mark inside fenced code block must NOT trigger waiting.
  assert.deepEqual(
    classifyIdleText("Updated helper:\n```ts\nconst x = a ? b : c;\n```\nDone."),
    { tone: "done", code: "done", detail: null },
  );
});

test("classifyPendingInteraction maps interaction kinds cleanly", () => {
  assert.deepEqual(classifyPendingInteraction("question"), { tone: "waiting", code: "question" });
  assert.deepEqual(classifyPendingInteraction("choice"), { tone: "waiting", code: "choice" });
  assert.deepEqual(classifyPendingInteraction("tool_approval"), { tone: "waiting", code: "approval" });
  assert.deepEqual(classifyPendingInteraction(undefined), { tone: "waiting", code: "approval" });
});

test("buildBoardPayload enforces 6h stale-read alert rule, done expiry, and masked privacy mode", () => {
  const nowMs = 1_760_000_000_000;
  const threads: TrackedThread[] = [
    {
      id: "thr_old_read_alert",
      title: "old broken build",
      tone: "alert",
      code: "ci_failed",
      sinceMs: nowMs - 8 * 3600 * 1000,
      updatedAtMs: nowMs - 7 * 3600 * 1000,
      detail: "verify failed",
      readAtMs: nowMs - 6 * 3600 * 1000,
      doneAtMs: null,
    },
    {
      id: "thr_unread_old_alert",
      title: "unread broken build",
      tone: "alert",
      code: "deploy_pending",
      sinceMs: nowMs - 8 * 3600 * 1000,
      updatedAtMs: nowMs - 7 * 3600 * 1000,
      detail: "deploy pending",
      readAtMs: null,
      doneAtMs: null,
    },
    {
      id: "thr_read_done",
      title: "already read done",
      tone: "done",
      code: "done",
      sinceMs: nowMs - 60_000,
      updatedAtMs: nowMs - 60_000,
      detail: null,
      readAtMs: nowMs - 10_000,
      doneAtMs: nowMs - 60_000,
    },
    {
      id: "thr_working",
      title: "implement relay",
      tone: "working",
      code: "working",
      sinceMs: nowMs + 60_000, // future host clock skew -> must clamp to now
      updatedAtMs: nowMs,
      detail: null,
      readAtMs: null,
      doneAtMs: null,
    },
  ];

  const titlesBoard = buildBoardPayload(threads, BASE_CONFIG, nowMs);
  assert.equal(titlesBoard.masked, false);
  assert.equal(titlesBoard.boardUrl, "https://demo.getbb.app");
  assert.equal(titlesBoard.threads.length, 2);
  assert.equal(titlesBoard.threads[0]?.id, "thr_unread_old_alert");
  assert.equal(titlesBoard.threads[0]?.url, "https://demo.getbb.app/threads/thr_unread_old_alert");
  assert.equal(titlesBoard.threads[1]?.id, "thr_working");
  assert.equal(titlesBoard.threads[1]?.since, Math.floor(nowMs / 1000));

  const maskedBoard = buildBoardPayload(
    threads,
    { ...BASE_CONFIG, privacyMode: "masked" },
    nowMs,
  );
  assert.equal(maskedBoard.masked, true);
  assert.equal(maskedBoard.boardUrl, null);
  assert.equal(maskedBoard.threads[0]?.title, "Thread 1");
  assert.equal(maskedBoard.threads[0]?.url, null);
  assert.equal(maskedBoard.threads[0]?.detail, null);
});

test("relay client calls createChannel, rePairChannel, and putBoard with Bearer auth", async () => {
  const calls: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
  const client = new ThreadDeckRelayClient({
    fetch: async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({
        url,
        method: init?.method ?? "GET",
        auth: headers.get("authorization"),
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      if (url.endsWith("/v1/channels")) {
        return new Response(
          JSON.stringify({
            ok: true,
            channelId: "chn_1",
            channelToken: "ch_tok_secret",
            hostLabel: "dev-mac",
            pairSecret: "ps_123",
            pairCode: "654321",
            pairUrl: "threaddeck://pair?secret=ps_123",
            expiresAt: Date.now() + 600_000,
          }),
          { status: 201 },
        );
      }
      if (url.endsWith("/v1/channels/re-pair")) {
        return new Response(
          JSON.stringify({
            ok: true,
            channelId: "chn_1",
            hostLabel: "dev-mac",
            pairSecret: "ps_456",
            pairCode: "112233",
            pairUrl: "threaddeck://pair?secret=ps_456",
            expiresAt: Date.now() + 600_000,
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true, devicesDispatched: 1 }), { status: 200 });
    },
  });

  const ch = await client.createChannel("https://relay.vladisdoing.uk/", "dev-mac");
  assert.equal(ch.channelId, "chn_1");
  const rp = await client.rePairChannel("https://relay.vladisdoing.uk", ch.channelToken);
  assert.equal(rp.pairCode, "112233");
  const put = await client.putBoard("https://relay.vladisdoing.uk", ch.channelToken, {
    hostLabel: "dev-mac",
    boardUrl: null,
    masked: true,
    threads: [],
  });
  assert.equal(put.ok, true);
  assert.equal(calls.length, 3);
  assert.equal(calls[1]?.auth, "Bearer ch_tok_secret");
  assert.equal(calls[2]?.auth, "Bearer ch_tok_secret");
});

test("cleanThreadTitle trims whitespace and truncates long titles", () => {
  assert.equal(cleanThreadTitle("  fix   auth \n bug ", "thr_1"), "fix auth bug");
  assert.equal(cleanThreadTitle("", "thr_abcdef1234567890"), "thr_abcdef1234");
  assert.equal(cleanThreadTitle("a".repeat(80), "thr_1").length, 64);
});
