import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { Harness, ConversationId } from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { DurableChannelStore } from "./channel-store.ts";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "compaction-"));
  await mkdir(join(root, "workspace"));
  const faux = fauxProvider({ provider: "fixture", models: [{ id: "large", contextWindow: 1_000_000 }, { id: "small", contextWindow: 128_000 }], tokensPerSecond: 1_000_000 });
  const models = createModels(); models.setProvider(faux.provider);
  const options = { storageDir: join(root, "store"), workspace: join(root, "workspace"), channelId: "C1", models,
    model: { provider: "fixture", modelId: "large" }, allowedModels: ["fixture/large", "fixture/small"] };
  let store = await DurableChannelStore.open(options);
  t.after(async () => { await store.close(); await rm(root, { recursive: true, force: true }); });
  return { faux, get store() { return store; }, get harness() { return (store as unknown as { harness: Harness }).harness; },
    reopen: async () => { await store.close(); store = await DurableChannelStore.open(options); } };
}
async function seed(f: Awaited<ReturnType<typeof fixture>>, key: string, measuredTokens: number, visible = true, destination = key) {
  if (key.startsWith("sub-")) await f.store.openSubagentRun(key, { model: { provider: "fixture", modelId: "large" } });
  const id = await f.store.conversationIdFor(key);
  // Small real source range, large measured request usage: avoids huge synthetic transcripts.
  await f.harness.commit(async tx => {
    for (const [index, text] of ["old source ".repeat(10_000), "retained recent ".repeat(10_000)].entries()) {
      await tx.appendEntry(id, { kind: "fixture.history", model: [{ role: "user", content: text, timestamp: index }] });
    }
    const message = fauxAssistantMessage("previous answer");
    message.usage.input = measuredTokens; message.usage.totalTokens = measuredTokens;
    await tx.appendEntry(id, { kind: "fixture.history", model: [message] });
  }, ctx);
  if (visible) await f.store.recordDelivery(`visible:${key}`, key, { threadTs: destination });
  return id;
}
async function until(check: () => Promise<boolean>) {
  for (let n = 0; n < 200; n++) { if (await check()) return; await delay(10); }
  assert.fail("condition did not settle");
}
const response: FauxResponseFactory = () => fauxAssistantMessage("synthetic compact summary");

for (const mode of ["background", "blocking"] as const) test(`${mode} policy creates a verified notice and preserves raw history`, async t => {
  const f = await fixture(t);
  const id = await seed(f, "thread", mode === "background" ? 600_000 : 990_000);
  f.faux.setResponses([response, response, response]);
  await f.store.wait(await f.store.submit("thread", { requestId: "request", content: "next question", userId: "U1" }));
  await f.store.waitForIdle();
  const [notice] = await f.store.compactionNotices(); assert.ok(notice);
  assert.equal(notice.conversationId, id); assert.equal(notice.threadTs, "thread");
  const task = await f.harness.getTask(notice.taskId, ctx); assert.ok(task);
  assert.equal(!!task.owner, mode === "blocking");
  await until(async () => await f.store.compactionNoticeState(notice) === "completed");
  assert.equal(await f.store.compactionNoticeState(notice), "completed");
  const active = await f.store.transcript("thread");
  assert.ok(active.head, "SDK summary head, not a reset");
  assert.match(JSON.stringify(active.messages), /retained recent/);
  // The raw immutable entry range is independently available through Storage (not only active context).
  const storage = (f.store as unknown as { storage: import("@earendil-works/pi-durable").Storage }).storage;
  const history = await storage.scanEntries({ conversationId: id }, 100, undefined, ctx);
  assert.ok(history.items.some(entry => JSON.stringify(entry.model).includes("old source")), "original transcript is retained");
  await f.store.recordCompactionNotice(notice.taskId, { intended: true, ts: "123.456" });
  await f.reopen();
  const [recovered] = await f.store.compactionNotices(); assert.equal(recovered?.ts, "123.456");
  assert.equal(await f.store.compactionNoticeState(recovered!), "completed");
});

test("switching from a large to a small model recalculates the trigger", async t => {
  const f = await fixture(t); await seed(f, "thread", 75_000);
  await f.store.setModel("thread", { provider: "fixture", modelId: "small" });
  f.faux.setResponses([response, response]);
  await f.store.wait(await f.store.submit("thread", { requestId: "r", content: "next", userId: "U1" }));
  await f.store.waitForIdle();
  assert.equal((await f.store.compactionNotices()).length, 1);
});

for (const key of ["scheduled-heartbeat", "scheduled-quiet", "sub-worker"]) test(`${key} has no unsolicited compaction notice`, async t => {
  const f = await fixture(t); await seed(f, key, 600_000, false);
  f.faux.setResponses([response, response]);
  await f.store.wait(await f.store.submit(key, { requestId: "r", content: "silent work", userId: "system" }));
  await f.store.waitForIdle();
  assert.equal((await f.store.compactionNotices()).length, 0);
});

for (const ending of ["failed", "aborted"] as const) test(`actual ${ending} task outcome never claims completion`, async t => {
  const f = await fixture(t); const id = await seed(f, "thread", 0);
  let started = false;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.faux.setResponses([async (_context, opts) => {
    started = true;
    if (ending === "aborted") await Promise.race([gate, new Promise<void>(resolve => opts?.signal?.addEventListener("abort", () => resolve(), { once: true }))]);
    return fauxAssistantMessage("", { stopReason: "error", errorMessage: "synthetic nonretryable failure" });
  }]);
  const conversation = await f.harness.conversation(id, ctx); assert.ok(conversation);
  const taskId = await conversation.compact(undefined, ctx);
  await until(async () => started);
  const [notice] = await f.store.compactionNotices(); assert.ok(notice); assert.equal(notice.taskId, taskId);
  if (ending === "aborted") { await f.harness.abortTask(taskId, ctx); release(); }
  await f.harness.waitForTask(taskId, ctx);
  assert.equal(await f.store.compactionNoticeState(notice), ending);
});


test("background summary success stays pending until its write is actually placed", async t => {
  const f = await fixture(t); await seed(f, "thread", 600_000);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const choose: FauxResponseFactory = async context => {
    const summarizing = JSON.stringify(context.messages).includes("context summarization assistant");
    if (!summarizing) await gate;
    return fauxAssistantMessage(summarizing ? "summary" : "normal response");
  };
  f.faux.setResponses([choose, choose]);
  const request = await f.store.submit("thread", { requestId: "r", content: "next question", userId: "U1" });
  await until(async () => (await f.store.compactionNotices()).length > 0);
  const [notice] = await f.store.compactionNotices(); assert.ok(notice);
  await f.harness.waitForTask(notice.taskId, ctx);
  assert.equal(await f.store.compactionNoticeState(notice), "running", "successful summary task still has a queued write");
  release(); await f.store.wait(request);
  await until(async () => await f.store.compactionNoticeState(notice) === "completed");
});

test("provider overflow retains the independent blocking compaction/retry path", async t => {
  const f = await fixture(t); await seed(f, "thread", 0);
  f.faux.setResponses([
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "maximum context length exceeded" }), response, response,
  ]);
  await f.store.wait(await f.store.submit("thread", { requestId: "r", content: "next question", userId: "U1" }));
  const [notice] = await f.store.compactionNotices(); assert.ok(notice);
  const task = await f.harness.getTask(notice.taskId, ctx); assert.ok(task?.owner);
  assert.equal((task.input as { reason: string }).reason, "overflow");
  assert.equal(await f.store.compactionNoticeState(notice), "completed");
});

test("a restart during summarization resumes the same task and notice identity", async t => {
  const f = await fixture(t); const id = await seed(f, "thread", 0);
  let started = false;
  f.faux.setResponses([async (_context, opts) => {
    started = true;
    await new Promise<void>(resolve => opts?.signal?.addEventListener("abort", () => resolve(), { once: true }));
    return fauxAssistantMessage("interrupted summary");
  }]);
  const conversation = await f.harness.conversation(id, ctx); assert.ok(conversation);
  const taskId = await conversation.compact(undefined, ctx);
  await until(async () => started);
  const [before] = await f.store.compactionNotices(); assert.ok(before);
  await f.store.recordCompactionNotice(taskId, { ts: "123.456", intended: true });
  await f.reopen();
  f.faux.setResponses([response]);
  await f.store.resume();
  await f.harness.waitForTask(taskId, ctx);
  const notices = await f.store.compactionNotices(); assert.equal(notices.length, 1);
  assert.equal(notices[0]!.taskId, before.taskId); assert.equal(notices[0]!.ts, "123.456");
  await until(async () => await f.store.compactionNoticeState(notices[0]!) === "completed");
});

test("identical failed background prefix is not repeatedly summarized, but hard-limit safety remains", async t => {
  const f = await fixture(t); const id = await seed(f, "thread", 600_000);
  let summaries = 0;
  const choose: FauxResponseFactory = context => {
    const summarizing = JSON.stringify(context.messages).includes("context summarization assistant");
    if (summarizing) { summaries++; return fauxAssistantMessage("", { stopReason: "error", errorMessage: "synthetic nonretryable failure" }); }
    const answer = fauxAssistantMessage("normal response"); answer.usage.input = 600_000; answer.usage.totalTokens = 600_000;
    return answer;
  };
  f.faux.setResponses(Array(10).fill(choose));
  for (let n = 0; n < 2; n++) {
    await f.store.wait(await f.store.submit("thread", { requestId: `r${n}`, content: "small next question", userId: "U1" }));
    await f.store.waitForIdle();
    await delay(20);
  }
  assert.equal(summaries, 1);
  assert.equal((await f.store.compactionNotices()).length, 1);
  // A provider overflow must still try even when the prior background prefix made no progress.
  f.faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "maximum context length exceeded" }), response, response]);
  await f.store.wait(await f.store.submit("thread", { requestId: "overflow", content: "question", userId: "U1" }));
  const notices = await f.store.compactionNotices(); assert.equal(notices.length, 2);
  assert.equal(await f.store.compactionNoticeState(notices[1]!), "completed");
});


test("continuing a channel conversation routes future source compaction notices into that thread, not the fresh coordinator", async t => {
  const f = await fixture(t); const id = await seed(f, "coordinator", 0, true, "");
  await f.store.recordTurnOrigin("coordinator", { sourceTs: "100.001", requestId: "origin", userId: "U1", threadTs: "" });
  await f.store.recordDelivery("origin", "coordinator", { threadTs: "" });
  const transition = await f.store.intendThreadTransition({ id: "handoff", kind: "continue", sourceKey: "coordinator", userId: "U1", summary: "", prompt: "" });
  await f.store.completeThreadTransition(transition.id);
  const newKey = await f.store.incomingThreadKey("200.001");
  const newId = await f.store.conversationIdFor(newKey); assert.notEqual(newId, id);
  f.faux.setResponses([response, response]);
  for (const conversationId of [id, newId]) {
    const conversation = await f.harness.conversation(conversationId, ctx); assert.ok(conversation);
    await f.harness.waitForTask(await conversation.compact(undefined, ctx), ctx);
  }
  const notices = await f.store.compactionNotices(); assert.equal(notices.length, 1);
  assert.equal(notices[0]!.conversationId, id); assert.equal(notices[0]!.threadTs, "100.001");
});
