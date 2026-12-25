import assert from "node:assert/strict";
import test from "node:test";
import {
  cleanThreadTitle,
  classifyIdleText,
  classifyPendingInteraction,
} from "../src/classifier.ts";
import { ThreadDeckRelayClient } from "../src/relay-client.ts";
import {
  buildBoardPayload,
  isStaleReadAlert,
  isThreadRead,
  ThreadDeckTracker,
} from "../src/tracker.ts";
import {
  fetchUxTweaksSignals,
  mapNeedsReplyKindToProtocol,
  mapUnshippedKindToProtocol,
} from "../src/ux-bridge.ts";
import type { BoardStateInput, ThreadDeckConfig, TrackedThread } from "../src/types.ts";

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
  // Regression fixes ported from threaddeck-claude:
  // 1) "0 tests failed" must NOT trigger ci_failed alert
  assert.deepEqual(
    classifyIdleText("Summary: 42 passed, 0 tests failed."),
    { tone: "done", code: "done", detail: null },
  );
  // 2) Last VERIFY verdict wins ("VERIFY FAIL ... fixed ... VERIFY PASS" -> done)
  assert.deepEqual(
    classifyIdleText("First run gave VERIFY FAIL, fixed bug, rerun: VERIFY PASS head=abc"),
    { tone: "done", code: "done", detail: null },
  );
  // 3) Russian "вариант 1 ... вариант 2" choice without ASCII \b bug
  assert.deepEqual(
    classifyIdleText("Есть два пути: вариант 1 (быстро) или вариант 2 (чище)."),
    { tone: "waiting", code: "choice", detail: null },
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

test("isThreadRead and isStaleReadAlert use real lastReadAt and latestAttentionAt timestamps", () => {
  const nowMs = 1_760_000_000_000;
  const sevenHoursAgo = nowMs - 7 * 3600 * 1000;
  const twoHoursAgo = nowMs - 2 * 3600 * 1000;

  assert.equal(isThreadRead({ lastReadAt: null, latestAttentionAt: sevenHoursAgo }), false);
  assert.equal(
    isThreadRead({ lastReadAt: sevenHoursAgo - 1, latestAttentionAt: sevenHoursAgo }),
    false,
  );
  assert.equal(isThreadRead({ lastReadAt: sevenHoursAgo, latestAttentionAt: sevenHoursAgo }), true);

  // Read + older than 6h => stale read alert (hidden)
  assert.equal(
    isStaleReadAlert({
      lastReadAt: sevenHoursAgo + 1000,
      latestAttentionAt: sevenHoursAgo,
      alertAtMs: sevenHoursAgo,
      nowMs,
      staleReadAlertSeconds: 21_600,
    }),
    true,
  );
  // Read + newer than 6h => still visible
  assert.equal(
    isStaleReadAlert({
      lastReadAt: twoHoursAgo + 1000,
      latestAttentionAt: twoHoursAgo,
      alertAtMs: twoHoursAgo,
      nowMs,
      staleReadAlertSeconds: 21_600,
    }),
    false,
  );
  // Unread + older than 6h => still visible
  assert.equal(
    isStaleReadAlert({
      lastReadAt: null,
      latestAttentionAt: sevenHoursAgo,
      alertAtMs: sevenHoursAgo,
      nowMs,
      staleReadAlertSeconds: 21_600,
    }),
    false,
  );
});

test("ux-bridge gracefully falls back to standalone mode and maps ux-tweaks kinds to Protocol v2", async () => {
  const standalone = await fetchUxTweaksSignals({
    loopbackBaseUrl: "http://127.0.0.1:38886",
    fetch: async () => new Response("Not Found", { status: 404 }),
  });
  assert.equal(standalone.available, false);
  assert.equal(standalone.unshippedProd.size, 0);
  assert.equal(standalone.needsReply.size, 0);

  const connected = await fetchUxTweaksSignals({
    loopbackBaseUrl: "http://127.0.0.1:38886/",
    fetch: async (input) => {
      const url = String(input);
      if (url.endsWith("/unshipped-prod")) {
        return new Response(
          JSON.stringify({
            ok: true,
            items: { thr_ci: { kind: "pr_ci_failed", reason: "Checks red on PR #42" } },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          ok: true,
          items: { thr_ask: { kind: "choice", reason: "Pick approach" } },
        }),
        { status: 200 },
      );
    },
  });
  assert.equal(connected.available, true);
  assert.equal(connected.unshippedProd.get("thr_ci")?.kind, "pr_ci_failed");
  assert.equal(connected.needsReply.get("thr_ask")?.kind, "choice");

  assert.equal(mapUnshippedKindToProtocol("pr_ci_failed").code, "ci_failed");
  assert.equal(mapUnshippedKindToProtocol("pr_conflict").code, "blocked");
  assert.equal(mapUnshippedKindToProtocol("turn_failed").code, "run_failed");
  assert.equal(mapUnshippedKindToProtocol("pr_unmerged").code, "deploy_pending");
  assert.equal(mapNeedsReplyKindToProtocol("choice").code, "choice");
  assert.equal(mapNeedsReplyKindToProtocol("approval").code, "approval");
  assert.equal(mapNeedsReplyKindToProtocol("review").code, "review");
  assert.equal(mapNeedsReplyKindToProtocol("question").code, "question");
});

test("ThreadDeckTracker reconcile syncs ux-tweaks badges, hides read errors and >6h read alerts", async () => {
  const nowMs = 1_760_000_000_000;
  const sevenHoursAgo = nowMs - 7 * 3600 * 1000;
  const twoHoursAgo = nowMs - 2 * 3600 * 1000;
  const fiveHoursAgo = nowMs - 5 * 3600 * 1000;

  const mockThreads: Record<string, Record<string, unknown>> = {
    thr_old_read_err: {
      id: "thr_old_read_err",
      title: "old read error",
      archivedAt: null,
      deletedAt: null,
      parentThreadId: null,
      visibility: "visible",
      status: "error",
      runtime: { displayStatus: "error" },
      lastReadAt: sevenHoursAgo + 60_000,
      latestAttentionAt: sevenHoursAgo,
      updatedAt: sevenHoursAgo,
    },
    thr_stale_unshipped: {
      id: "thr_stale_unshipped",
      title: "stale read deploy alert",
      archivedAt: null,
      deletedAt: null,
      parentThreadId: null,
      visibility: "visible",
      status: "idle",
      runtime: { displayStatus: "idle" },
      lastReadAt: sevenHoursAgo + 60_000,
      latestAttentionAt: sevenHoursAgo,
      updatedAt: sevenHoursAgo,
    },
    thr_fresh_ci: {
      id: "thr_fresh_ci",
      title: "fresh red ci",
      archivedAt: null,
      deletedAt: null,
      parentThreadId: null,
      visibility: "visible",
      status: "idle",
      runtime: { displayStatus: "idle" },
      lastReadAt: twoHoursAgo + 60_000,
      latestAttentionAt: twoHoursAgo,
      updatedAt: twoHoursAgo,
    },
    thr_needs_choice: {
      id: "thr_needs_choice",
      title: "ai projects",
      archivedAt: null,
      deletedAt: null,
      parentThreadId: null,
      visibility: "visible",
      status: "idle",
      runtime: { displayStatus: "idle" },
      lastReadAt: fiveHoursAgo + 60_000,
      latestAttentionAt: fiveHoursAgo,
      updatedAt: fiveHoursAgo,
    },
  };

  let needsChoiceActive = true;
  const kv = new Map<string, unknown>([
    [
      "threaddeck:channel:v1",
      {
        channelId: "chn_test",
        channelToken: "tok_test",
        hostLabel: "dev-mac",
        createdAtMs: nowMs - 10_000,
      },
    ],
  ]);
  const pushedBoards: BoardStateInput[] = [];

  const mockBb = {
    server: { loopbackBaseUrl: "http://127.0.0.1:38886" },
    log: { warn() {}, debug() {}, info() {} },
    storage: {
      kv: {
        async get<T>(key: string): Promise<T | undefined> {
          return kv.get(key) as T | undefined;
        },
        async set(key: string, val: unknown): Promise<void> {
          kv.set(key, val);
        },
        async delete(key: string): Promise<void> {
          kv.delete(key);
        },
      },
    },
    sdk: {
      threads: {
        async listRunning() {
          return [];
        },
        async list() {
          return Object.values(mockThreads);
        },
        async get({ threadId }: { threadId: string }) {
          const t = mockThreads[threadId];
          if (!t) throw new Error("404 not found");
          return t;
        },
        interactions: {
          async list() {
            return [];
          },
        },
      },
    },
  };

  const relayClient = new ThreadDeckRelayClient({
    fetch: async (_input, init) => {
      if (init?.body) pushedBoards.push(JSON.parse(String(init.body)) as BoardStateInput);
      return new Response(JSON.stringify({ ok: true, devicesDispatched: 1 }), { status: 200 });
    },
  });

  const tracker = new ThreadDeckTracker({
    bb: mockBb as unknown as ConstructorParameters<typeof ThreadDeckTracker>[0]["bb"],
    getConfig: async () => BASE_CONFIG,
    relayClient,
    now: () => nowMs,
    // Omit uxTweaksBaseUrl to verify production wiring uses bb.server.loopbackBaseUrl even when relayClient is passed.
    uxTweaksFetch: async (input) => {
      const url = String(input);
      if (url.endsWith("/unshipped-prod")) {
        return new Response(
          JSON.stringify({
            ok: true,
            items: {
              thr_stale_unshipped: { kind: "deploy_failed", reason: "old deploy fail" },
              thr_fresh_ci: { kind: "pr_ci_failed", reason: "PR #9 CI failed" },
            },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          ok: true,
          items: needsChoiceActive
            ? { thr_needs_choice: { kind: "choice", reason: "Pick option A or B" } }
            : {},
        }),
        { status: 200 },
      );
    },
  });

  await tracker.init();
  const snap1 = tracker.getSnapshot();
  assert.equal(snap1.uxBridgeAvailable, true);
  assert.deepEqual(
    snap1.threads.map((t) => `${t.id}:${t.tone}:${t.code}`).sort(),
    ["thr_fresh_ci:alert:ci_failed", "thr_needs_choice:waiting:choice"],
  );
  // Real latestAttentionAt timestamp preserved (5h ago)
  const choiceThread = snap1.threads.find((t) => t.id === "thr_needs_choice");
  assert.equal(choiceThread?.sinceMs, fiveHoursAgo);
  assert.equal(pushedBoards.length, 1);

  // When ux-tweaks clears the needs-reply badge and the thread is read, next reconcile removes it and pushes immediately.
  needsChoiceActive = false;
  await tracker.reconcile();
  const snap2 = tracker.getSnapshot();
  assert.deepEqual(
    snap2.threads.map((t) => `${t.id}:${t.tone}:${t.code}`),
    ["thr_fresh_ci:alert:ci_failed"],
  );
  assert.equal(pushedBoards.length, 2);
});

test("ThreadDeckTracker standalone mode (without ux-tweaks) tracks unread errors and recent unread done with real timestamps", async () => {
  const nowMs = 1_760_000_000_000;
  const oneMinAgo = nowMs - 60_000;
  const fiveMinAgo = nowMs - 300_000;

  const mockThreads: Record<string, Record<string, unknown>> = {
    thr_read_err: {
      id: "thr_read_err",
      title: "already read error",
      archivedAt: null,
      deletedAt: null,
      parentThreadId: null,
      visibility: "visible",
      status: "error",
      runtime: { displayStatus: "error" },
      lastReadAt: fiveMinAgo + 10_000,
      latestAttentionAt: fiveMinAgo,
      updatedAt: fiveMinAgo,
    },
    thr_unread_err: {
      id: "thr_unread_err",
      title: "unread crash",
      archivedAt: null,
      deletedAt: null,
      parentThreadId: null,
      visibility: "visible",
      status: "error",
      runtime: { displayStatus: "error" },
      lastReadAt: null,
      latestAttentionAt: fiveMinAgo,
      updatedAt: fiveMinAgo,
    },
    thr_unread_done: {
      id: "thr_unread_done",
      title: "finished migration",
      archivedAt: null,
      deletedAt: null,
      parentThreadId: null,
      visibility: "visible",
      status: "idle",
      runtime: { displayStatus: "idle" },
      lastReadAt: null,
      latestAttentionAt: oneMinAgo,
      updatedAt: oneMinAgo,
    },
  };

  const kv = new Map<string, unknown>();
  const mockBb = {
    server: { loopbackBaseUrl: "http://127.0.0.1:38886" },
    log: { warn() {}, debug() {}, info() {} },
    storage: {
      kv: {
        async get<T>(key: string): Promise<T | undefined> {
          return kv.get(key) as T | undefined;
        },
        async set(key: string, val: unknown): Promise<void> {
          kv.set(key, val);
        },
        async delete(key: string): Promise<void> {
          kv.delete(key);
        },
      },
    },
    sdk: {
      threads: {
        async listRunning() {
          return [];
        },
        async list() {
          return Object.values(mockThreads);
        },
        async get({ threadId }: { threadId: string }) {
          return mockThreads[threadId];
        },
        interactions: {
          async list() {
            return [];
          },
        },
      },
    },
  };

  const tracker = new ThreadDeckTracker({
    bb: mockBb as unknown as ConstructorParameters<typeof ThreadDeckTracker>[0]["bb"],
    getConfig: async () => BASE_CONFIG,
    relayClient: new ThreadDeckRelayClient({
      fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    }),
    now: () => nowMs,
    uxTweaksBaseUrl: "http://127.0.0.1:38886",
    uxTweaksFetch: async () => new Response("Not Found", { status: 404 }),
  });

  await tracker.init();
  const snap = tracker.getSnapshot();
  assert.equal(snap.uxBridgeAvailable, false);
  assert.deepEqual(
    snap.threads.map((t) => `${t.id}:${t.tone}:${t.code}`).sort(),
    ["thr_unread_done:done:done", "thr_unread_err:alert:run_failed"],
  );
  assert.equal(snap.threads.find((t) => t.id === "thr_unread_err")?.sinceMs, fiveMinAgo);
  assert.equal(snap.threads.find((t) => t.id === "thr_unread_done")?.doneAtMs, oneMinAgo);
});

test("U16:L2 — timeout of unshipped-prod with empty needs-reply preserves active unshipped-prod alert", async () => {
  const nowMs = 1_760_000_000_000;
  const twoMinAgo = nowMs - 120_000;
  const mockThread = {
    id: "thr_ci_red",
    title: "PR CI broken",
    archivedAt: null,
    deletedAt: null,
    parentThreadId: null,
    visibility: "visible",
    status: "idle",
    runtime: { displayStatus: "idle" },
    lastReadAt: twoMinAgo + 10_000,
    latestAttentionAt: twoMinAgo,
    updatedAt: twoMinAgo,
  };
  let failUnshipped = false;
  const kv = new Map<string, unknown>();
  const mockBb = {
    server: { loopbackBaseUrl: "http://127.0.0.1:38886" },
    log: { warn() {}, debug() {}, info() {} },
    storage: {
      kv: {
        async get<T>(key: string): Promise<T | undefined> {
          return kv.get(key) as T | undefined;
        },
        async set(key: string, val: unknown): Promise<void> {
          kv.set(key, val);
        },
        async delete(key: string): Promise<void> {
          kv.delete(key);
        },
      },
    },
    sdk: {
      threads: {
        async listRunning() {
          return [];
        },
        async list() {
          return [mockThread];
        },
        async get() {
          return mockThread;
        },
        interactions: {
          async list() {
            return [];
          },
        },
      },
    },
  };

  const tracker = new ThreadDeckTracker({
    bb: mockBb as unknown as ConstructorParameters<typeof ThreadDeckTracker>[0]["bb"],
    getConfig: async () => BASE_CONFIG,
    relayClient: new ThreadDeckRelayClient({
      fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    }),
    now: () => nowMs,
    uxTweaksBaseUrl: "http://127.0.0.1:38886",
    uxTweaksFetch: async (url) => {
      const s = String(url);
      if (s.includes("unshipped-prod")) {
        if (failUnshipped) throw new Error("timeout");
        return new Response(
          JSON.stringify({ ok: true, items: { thr_ci_red: { kind: "pr_ci_failed", reason: "tests failed" } } }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ ok: true, items: failUnshipped ? { thr_ci_red: { kind: "question", reason: "follow-up" } } : {} }),
        { status: 200 },
      );
    },
  });

  await tracker.init();
  assert.equal(tracker.getSnapshot().threads.length, 1);
  assert.equal(tracker.getSnapshot().threads[0]?.code, "ci_failed");

  // Now unshipped-prod times out while needs-reply succeeds WITH the SAME thread (both sources had it)
  failUnshipped = true;
  await tracker.reconcile();
  const snap = tracker.getSnapshot();
  assert.equal(snap.threads.length, 1, "active unshipped-prod alert must NOT be dropped on source timeout");
  assert.equal(snap.threads[0]?.code, "ci_failed", "needs-reply must NOT downgrade unconfirmed unshipped-prod red badge to orange");
});

test("U16:L3 — manual sync reports error and preserves working thread when BB listRunning/list fails", async () => {
  const nowMs = 1_760_000_000_000;
  const mockThread = {
    id: "thr_bg",
    title: "Background build",
    archivedAt: null,
    deletedAt: null,
    parentThreadId: null,
    visibility: "visible",
    status: "idle",
    runtime: { displayStatus: "idle" },
    lastReadAt: null,
    latestAttentionAt: nowMs - 10_000,
    updatedAt: nowMs - 10_000,
  };
  const kv = new Map<string, unknown>([
    [
      "threaddeck:channel:v1",
      { channelId: "ch_1", channelToken: "tok_1", hostLabel: "test", createdAtMs: nowMs - 1000 },
    ],
    [
      "threaddeck:threads:v1",
      [
        {
          id: "thr_bg",
          title: "Background build",
          tone: "working",
          code: "working",
          sinceMs: nowMs - 10_000,
          updatedAtMs: nowMs - 10_000,
          detail: null,
          readAtMs: null,
          doneAtMs: null,
          uxSource: null,
        },
      ],
    ],
  ]);

  let failList = true;
  const mockBb = {
    server: { loopbackBaseUrl: null },
    log: { warn() {}, debug() {}, info() {} },
    storage: {
      kv: {
        async get<T>(key: string): Promise<T | undefined> {
          return kv.get(key) as T | undefined;
        },
        async set(key: string, val: unknown): Promise<void> {
          kv.set(key, val);
        },
        async delete(key: string): Promise<void> {
          kv.delete(key);
        },
      },
    },
    sdk: {
      threads: {
        async listRunning() {
          return [];
        },
        async list() {
          if (failList) throw new Error("BB list RPC timeout");
          return [mockThread];
        },
        async get() {
          return mockThread;
        },
        interactions: {
          async list() {
            return [];
          },
        },
      },
    },
  };

  const tracker = new ThreadDeckTracker({
    bb: mockBb as unknown as ConstructorParameters<typeof ThreadDeckTracker>[0]["bb"],
    getConfig: async () => BASE_CONFIG,
    relayClient: new ThreadDeckRelayClient({
      fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    }),
    now: () => nowMs,
    uxTweaksBaseUrl: null,
  });

  await tracker.init();
  const outcome = await tracker.reconcile({ forceSync: true, reason: "manual" });
  assert.equal(outcome.status, "error", "manual sync must fail when BB reconcile failed");
  assert.equal(tracker.getSnapshot().threads[0]?.tone, "working", "working thread must not be downgraded on failed list");
});

test("U16:L4 — stale reconcile cannot downgrade newly active thread and concurrent syncNow pushes latest board", async () => {
  const nowMs = 1_760_000_000_000;
  let threadStatus = "idle";
  const makeThread = () => ({
    id: "thr_race",
    title: "Racy thread",
    archivedAt: null,
    deletedAt: null,
    parentThreadId: null,
    visibility: "visible",
    status: threadStatus,
    runtime: { displayStatus: threadStatus },
    lastReadAt: null,
    latestAttentionAt: nowMs - 5_000,
    updatedAt: nowMs - 5_000,
  });

  const kv = new Map<string, unknown>([
    [
      "threaddeck:channel:v1",
      { channelId: "ch_1", channelToken: "tok_1", hostLabel: "test", createdAtMs: nowMs - 1000 },
    ],
  ]);

  let releaseListRunning!: () => void;
  const listRunningGate = new Promise<void>((r) => {
    releaseListRunning = r;
  });
  let listRunningCalls = 0;
  let blockListRunning = false;

  const pushedPayloads: Array<{ threads: Array<{ id: string; tone: string }> }> = [];
  let releaseFirstPut!: () => void;
  const firstPutGate = new Promise<void>((r) => {
    releaseFirstPut = r;
  });
  let blockNextPut = false;

  const mockBb = {
    server: { loopbackBaseUrl: null },
    log: { warn() {}, debug() {}, info() {} },
    storage: {
      kv: {
        async get<T>(key: string): Promise<T | undefined> {
          return kv.get(key) as T | undefined;
        },
        async set(key: string, val: unknown): Promise<void> {
          kv.set(key, val);
        },
        async delete(key: string): Promise<void> {
          kv.delete(key);
        },
      },
    },
    sdk: {
      threads: {
        async listRunning() {
          listRunningCalls += 1;
          if (blockListRunning) {
            blockListRunning = false;
            await listRunningGate;
          }
          return [];
        },
        async list() {
          return [];
        },
        async get() {
          return makeThread();
        },
        interactions: {
          async list() {
            return [];
          },
        },
      },
    },
  };

  const tracker = new ThreadDeckTracker({
    bb: mockBb as unknown as ConstructorParameters<typeof ThreadDeckTracker>[0]["bb"],
    getConfig: async () => BASE_CONFIG,
    relayClient: new ThreadDeckRelayClient({
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { threads: Array<{ id: string; tone: string }> };
        if (blockNextPut) {
          blockNextPut = false;
          await firstPutGate;
        }
        pushedPayloads.push(body);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    }),
    now: () => nowMs,
    uxTweaksBaseUrl: null,
  });

  await tracker.init();

  // Start reconcile while listRunning is empty & paused
  blockListRunning = true;
  const reconcilePromise = tracker.reconcile();
  // Mid-reconcile, thread becomes active!
  threadStatus = "active";
  await tracker.onThreadActive(makeThread());
  // Release stale listRunning (which returned [])
  releaseListRunning();
  await reconcilePromise;

  const snap = tracker.getSnapshot();
  assert.equal(snap.threads.length, 1);
  assert.equal(snap.threads[0]?.tone, "working", "stale reconcile must NOT downgrade newly active thread to done");

  // Now test mid-flight PUT: start syncNow (PUT #1 blocks), mutate thread to failed, call syncNow again
  blockNextPut = true;
  const put1 = tracker.syncNow("first");
  await new Promise((r) => setTimeout(r, 10));
  threadStatus = "error";
  await tracker.onThreadFailed(makeThread(), "boom");
  const put2 = tracker.syncNow("second");
  releaseFirstPut();
  await Promise.all([put1, put2]);

  const lastPushed = pushedPayloads[pushedPayloads.length - 1];
  assert.equal(
    lastPushed?.threads.find((t) => t.id === "thr_race")?.tone,
    "alert",
    "second syncNow must push the post-mutation board instead of reusing the stale PUT",
  );
});

test("U16:L3/L4 regression — listRunning failure preserves waiting/alert with stale children and uxSignals cannot overwrite mid-reconcile onThreadActive", async () => {
  const nowMs = 1_760_000_000_000;
  let rootStatus = "idle";
  let rootLastReadAt: number | null = null;
  const rootThread = () => ({
    id: "thr_root",
    title: "Parent thread",
    archivedAt: null,
    deletedAt: null,
    parentThreadId: null,
    visibility: "visible",
    status: rootStatus,
    runtime: { displayStatus: rootStatus },
    lastReadAt: rootLastReadAt,
    latestAttentionAt: nowMs - 5_000,
    updatedAt: nowMs - 5_000,
  });
  const childThread = {
    id: "thr_child",
    title: "Child thread",
    archivedAt: null,
    deletedAt: null,
    parentThreadId: "thr_root",
    visibility: "visible",
    status: "active",
    runtime: { displayStatus: "active" },
    lastReadAt: null,
    latestAttentionAt: nowMs - 5_000,
    updatedAt: nowMs - 5_000,
  };

  const kv = new Map<string, unknown>([
    [
      "threaddeck:channel:v1",
      { channelId: "ch_1", channelToken: "tok_1", hostLabel: "test", createdAtMs: nowMs - 1000 },
    ],
  ]);

  let failListRunning = false;
  let listRunningItems: Array<{ id: string }> = [{ id: "thr_child" }];
  let releaseUxGet = () => {};
  let uxGetGate: Promise<void> | null = null;
  let serveUxNeedsReply = false;

  const mockBb = {
    server: { loopbackBaseUrl: "http://127.0.0.1:38886" },
    log: { warn() {}, debug() {}, info() {} },
    storage: {
      kv: {
        async get<T>(key: string): Promise<T | undefined> {
          return kv.get(key) as T | undefined;
        },
        async set(key: string, val: unknown): Promise<void> {
          kv.set(key, val);
        },
        async delete(key: string): Promise<void> {
          kv.delete(key);
        },
      },
    },
    sdk: {
      threads: {
        async listRunning() {
          if (failListRunning) throw new Error("listRunning timeout");
          return listRunningItems;
        },
        async list() {
          return [rootThread()];
        },
        async get({ threadId }: { threadId: string }) {
          if (threadId === "thr_child") return childThread;
          if (uxGetGate) {
            const g = uxGetGate;
            uxGetGate = null;
            await g;
          }
          return rootThread();
        },
        interactions: {
          async list() {
            return [];
          },
        },
      },
    },
  };

  const tracker = new ThreadDeckTracker({
    bb: mockBb as unknown as ConstructorParameters<typeof ThreadDeckTracker>[0]["bb"],
    getConfig: async () => BASE_CONFIG,
    relayClient: new ThreadDeckRelayClient({
      fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    }),
    now: () => nowMs,
    uxTweaksBaseUrl: "http://127.0.0.1:38886",
    uxTweaksFetch: async (url) => {
      const s = String(url);
      if (s.includes("needs-reply") && serveUxNeedsReply) {
        return new Response(
          JSON.stringify({ ok: true, items: { thr_root: { kind: "question", reason: "waiting reply" } } }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true, items: {} }), { status: 200 });
    },
  });

  // 1. Seed runningChildrenByRoot with thr_child under thr_root
  await tracker.init();
  assert.equal(tracker.getSnapshot().threads[0]?.tone, "working");

  // 1b. If listRunning fails while child is running AND ux-tweaks has a badge for root, root MUST stay working (not flip to waiting!)
  failListRunning = true;
  serveUxNeedsReply = true;
  await tracker.reconcile();
  assert.equal(
    tracker.getSnapshot().threads.find((t) => t.id === "thr_root")?.tone,
    "working",
    "listRunning failure must keep child-backed working root in activeIds so ux-tweaks cannot flip it to waiting",
  );
  serveUxNeedsReply = false;
  failListRunning = false;

  // Child fails -> root becomes alert; then listRunning fails -> root MUST stay alert (not revert to working)
  await tracker.onThreadFailed(childThread, "child crashed");
  assert.equal(tracker.getSnapshot().threads[0]?.tone, "alert");
  failListRunning = true;
  await tracker.reconcile();
  assert.equal(
    tracker.getSnapshot().threads[0]?.tone,
    "alert",
    "stale runningChildrenByRoot must not overwrite alert with working when listRunning fails",
  );

  // Child awaits approval while root is already read -> listRunning failure MUST NOT delete waiting from board
  await tracker.onInteractionPending(childThread, { payload: { kind: "approval" } });
  assert.equal(tracker.getSnapshot().threads[0]?.tone, "waiting");
  rootLastReadAt = nowMs;
  await tracker.reconcile();
  assert.equal(
    tracker.getSnapshot().threads.find((t) => t.id === "thr_root")?.tone,
    "waiting",
    "listRunning failure must NOT delete child-driven waiting badge on a read root thread",
  );
  rootLastReadAt = null;

  // 2. Now listRunning succeeds empty, ux-tweaks has needs-reply for thr_root, and user replies (onThreadActive) mid-reconcile
  failListRunning = false;
  listRunningItems = [];
  serveUxNeedsReply = true;
  uxGetGate = new Promise<void>((r) => {
    releaseUxGet = r;
  });
  const recP = tracker.reconcile();
  await new Promise((r) => setTimeout(r, 10));
  rootStatus = "active";
  await tracker.onThreadActive(rootThread());
  releaseUxGet?.();
  await recP;

  assert.equal(
    tracker.getSnapshot().threads.find((t) => t.id === "thr_root")?.tone,
    "working",
    "ux-tweaks loop must not overwrite mid-reconcile onThreadActive with waiting",
  );
});
