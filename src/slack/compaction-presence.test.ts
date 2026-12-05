import { test } from "node:test";
import assert from "node:assert/strict";
import type { WebClient } from "@slack/web-api";
import type { TaskId, ConversationId } from "@earendil-works/pi-durable";
import type { CompactionNotice, CompactionNoticeState } from "../agent/durable/compaction-notices.ts";
import { CompactionPresence } from "./compaction-presence.ts";

function fixture() {
  const notices: CompactionNotice[] = [];
  const outcomes = new Map<number, CompactionNoticeState>();
  const posts: any[] = [], updates: any[] = [];
  let crash = false, unavailable = false;
  const store = {
    compactionNotices: async () => structuredClone(notices.filter(n => !n.done)),
    compactionNoticeState: async (notice: CompactionNotice) => outcomes.get(notice.taskId) ?? "running",
    recordCompactionNotice: async (id: TaskId, change: Partial<CompactionNotice>) => {
      if (crash && change.ts) { crash = false; throw new Error("synthetic crash after send"); }
      Object.assign(notices.find(n => n.taskId === id)!, change);
    },
  };
  const client = {
    chat: {
      postMessage: async (args: any) => { const sent = { ...args, ts: `${posts.length + 1}.123` }; posts.push(sent); return sent; },
      update: async (args: any) => { updates.push(args); return { ok: true }; },
    },
    conversations: {
      history: async () => { if (unavailable) throw new Error("no history access"); return { messages: posts.filter(p => !p.thread_ts) }; },
      replies: async (args: any) => { if (unavailable) throw new Error("no history access"); return { messages: posts.filter(p => p.thread_ts === args.ts) }; },
    },
  } as unknown as Pick<WebClient, "chat" | "conversations">;
  const add = (taskId: number, threadTs = "") => {
    const notice: CompactionNotice = { taskId: taskId as TaskId, conversationId: taskId as ConversationId, threadTs,
      intended: false, ts: "", rendered: "", done: false };
    notices.push(notice); return notice;
  };
  return { notices, outcomes, posts, updates, store, client, add, crash: () => { crash = true; }, unavailable: () => { unavailable = true; } };
}

test("one start-to-complete notice per task, in-channel or threaded, without touching response messages", async () => {
  const f = fixture(); f.add(1); f.add(2, "100.001");
  const presence = new CompactionPresence(f.client), stop = presence.watch("C1", f.store);
  try {
    await Promise.all([presence.sync("C1"), presence.sync("C1")]);
    assert.equal(f.posts.length, 2);
    assert.equal(f.posts[0].thread_ts, undefined); assert.equal(f.posts[1].thread_ts, "100.001");
    assert.ok(f.posts.every(p => p.channel === "C1" && p.text.startsWith("⏳")));
    f.outcomes.set(1, "completed"); f.outcomes.set(2, "aborted");
    await presence.sync("C1"); await presence.sync("C1");
    assert.equal(f.posts.length, 2);
    assert.deepEqual(f.updates.slice(-2).map(u => [u.ts, u.text]), [["1.123", "✅ Conversation compacted."], ["2.123", "⚠️ Conversation compaction stopped."]]);
    assert.ok(f.notices.every(n => n.done));
    assert.ok(f.updates.every(u => f.posts.some(p => p.ts === u.ts)), "only own notices are edited");
  } finally { await stop(); }
});

for (const outcome of ["failed", "unchanged", "unverified"] as const) test(`${outcome} is truthful, including a fast task completed before first observation`, async () => {
  const f = fixture(); f.add(1, "100.001"); f.outcomes.set(1, outcome);
  const presence = new CompactionPresence(f.client), stop = presence.watch("C1", f.store);
  try {
    await presence.sync("C1");
    assert.equal(f.posts.length, 1); assert.ok(f.posts[0].text.startsWith("⏳"));
    assert.equal(f.updates.length, 1); assert.ok(!f.updates[0].text.startsWith("✅"));
    assert.equal(f.notices[0]!.done, true);
  } finally { await stop(); }
});

test("send-before-record crash is reconciled by metadata after restart, then updated once", async () => {
  const f = fixture(); f.add(1, "100.001"); f.crash();
  let presence = new CompactionPresence(f.client), stop = presence.watch("C1", f.store);
  await stop(); // first queued pass sends, then timestamp recording fails
  assert.equal(f.posts.length, 1); assert.equal(f.notices[0]!.ts, "");
  f.outcomes.set(1, "completed");
  presence = new CompactionPresence(f.client); stop = presence.watch("C1", f.store);
  await presence.sync("C1"); await stop();
  assert.equal(f.posts.length, 1); assert.equal(f.notices[0]!.ts, "1.123");
  assert.equal(f.updates.at(-1).text, "✅ Conversation compacted.");
});

test("uncertain sends with unavailable reconciliation never blindly post a duplicate", async () => {
  const f = fixture(); f.add(1); f.notices[0]!.intended = true; f.unavailable();
  const presence = new CompactionPresence(f.client), stop = presence.watch("C1", f.store);
  await presence.sync("C1"); await stop();
  assert.equal(f.posts.length, 0); assert.equal(f.notices[0]!.done, false);
});

test("quiet stores and unrelated channels publish nothing", async () => {
  const f = fixture(); const presence = new CompactionPresence(f.client), stop = presence.watch("C1", f.store);
  await presence.sync("C2"); await presence.sync("C1"); await stop();
  assert.equal(f.posts.length, 0);
});
