import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WebClient } from "@slack/web-api";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { HarnessApp } from "./app.ts";
import { HarnessConfigSchema } from "../config/schema.ts";
import { ChannelRegistry } from "../workspace/registry.ts";
import { resolveChannel } from "../workspace/resolve.ts";
import { TaskStatusStore } from "../tasks/store.ts";
import { ChannelRuntimes } from "../agent/channel-runtime.ts";
import { SessionPool, withChannelRuntime } from "../agent/session.ts";
import { ensureThreadRoot, spawnedRequestId } from "./thread-conversations.ts";
import type { DurableChannelStore } from "../agent/durable/channel-store.ts";

const gate = () => { let resolve!: () => void; const promise = new Promise<void>((done) => { resolve = done; }); return { promise, resolve }; };
async function until(check: () => unknown | Promise<unknown>) {
  for (let i = 0; i < 1000; i++) { if (await check()) return; await new Promise((r) => setTimeout(r, 5)); }
  throw new Error("Condition not reached");
}
type Post = { channel: string; ts: string; thread_ts?: string; text: string; metadata?: any };
async function fixture(t: TestContext, schedules = false) {
  const dataDir = mkdtempSync(join(tmpdir(), "coordinator-test-"));
  const faux = fauxProvider({ provider: "fixture", models: [{ id: "model" }], tokensPerSecond: 1_000_000 });
  const modelRuntime = await ModelRuntime.create({ authPath: join(dataDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const config = HarnessConfigSchema.parse({ channels: { general: { model: "fixture/model", tools: ["read"], schedules, dreams: false,
    context: { channelBackfill: 0, threadBackfill: 0, dmBackfill: 0 } } }, ui: { showToolActivity: false } });
  const registry = new ChannelRegistry(dataDir);
  const channel = resolveChannel(config, dataDir, { id: "C1", name: "general", isDm: false }, registry).channel!;
  const messages: Post[] = [], calls: any[] = []; let sequence = 0;
  const client = {
    chat: {
      postMessage: async (args: any) => { calls.push(["post", args]); const post = { ...args, ts: `900.${++sequence}` }; messages.push(post); return { ok: true, ts: post.ts }; },
      update: async (args: any) => { calls.push(["update", args]); Object.assign(messages.find((m) => m.ts === args.ts)!, args); return { ok: true }; },
      delete: async (args: any) => { calls.push(["delete", args]); messages.splice(messages.findIndex((m) => m.ts === args.ts), 1); return { ok: true }; },
    },
    conversations: {
      history: async () => ({ ok: true, messages: messages.filter((m) => !m.thread_ts) }),
      replies: async (args: any) => ({ ok: true, messages: messages.filter((m) => m.thread_ts === args.ts || m.ts === args.ts) }),
    },
    reactions: { add: async () => ({ ok: true }), remove: async () => ({ ok: true }) },
  } as unknown as WebClient;
  const harness: any = Object.assign(Object.create(HarnessApp.prototype), {
    config, registry, opts: { botToken: "fixture", dataDir, modelRuntime }, botUserId: "UBOT", app: { client },
    taskStore: new TaskStatusStore(dataDir), pool: new SessionPool(), pendingThread: new Map(), pendingUser: new Map(),
    resumedRequests: new Set(), turnQueue: new Map(), turnSteering: new Map(), threadDestinations: new Map(), routingStreams: new Map(), threadDispatches: new Set(),
    dreamer: { register() {} }, channelName: async () => "general", scheduleRecentConversationSummary() {}, recordReplyActivity() {},
  });
  harness.runtimes = new ChannelRuntimes({ modelRuntime, gate: async (runtime) => { await harness.recoverInterruptedWork(runtime); } });
  const store = () => withChannelRuntime(harness.baseSessionOptions(channel, config), (runtime) => Promise.resolve(runtime.store)) as Promise<DurableChannelStore>;
  const send = (ts: string, text: string, threadTs?: string, userId = "U1") => harness.handle(client, { channelId: "C1", channelType: "channel", userId, ts, text, ...(threadTs ? { threadTs } : {}) });
  const restart = async () => { await harness.pool.disposeAll(); await harness.runtimes.closeAll(); harness.pool = new SessionPool(); harness.threadDestinations.clear(); await store(); };
  t.after(async () => { await until(() => harness.turnQueue.size === 0 && harness.threadDispatches.size === 0); await harness.pool.disposeAll(); await harness.runtimes.closeAll(); rmSync(dataDir, { recursive: true, force: true }); });
  return { dataDir, faux, harness, client, channel, messages, calls, store, send, restart };
}
const tool = (name: string, args = {}, id = name) => fauxAssistantMessage(fauxToolCall(name, args, { id }), { stopReason: "toolUse" });
function offeredTools(context: TranscriptContext): Set<string> {
  const names = new Set<string>();
  for (const message of context.messages) if (message.role === "system") {
    for (const tool of message.toolsRemoved ?? []) names.delete(tool.name);
    for (const tool of message.toolsAdded ?? []) names.add(tool.name);
  }
  return names;
}

test("eligible channel posts use one durable in-channel coordinator, including replay after restart", async (t) => {
  const f = await fixture(t);
  f.faux.setResponses([fauxAssistantMessage("Answer one"), async (context) => {
    assert.match(JSON.stringify(context.messages), /First question/); return fauxAssistantMessage("Answer two");
  }]);
  await f.send("10.1", "First question"); await f.send("10.2", "Second question");
  assert.deepEqual(f.messages.map((m) => [m.text, m.thread_ts]), [["Answer one", undefined], ["Answer two", undefined]]);
  assert.equal((await (await f.store()).listThreads()).length, 1);
  await f.restart();
  const store = await f.store(), current = await store.coordinatorPostOrigin("10.2");
  assert.ok(current);
  const key = await store.incomingThreadKey("10.3");
  await f.send("10.1", "First question");
  assert.equal(f.messages.length, 2); assert.equal(f.faux.state.callCount, 2);
  assert.equal(await store.coordinatorPostOrigin("10.1"), undefined, "a duplicate cannot become the current origin");
  assert.deepEqual(await store.coordinatorPostOrigin("10.2"), current, "keep the newer origin and its request owner");
  assert.equal(await store.incomingThreadKey("10.3"), key);
  assert.equal(await store.threadDestination(key), "");
  assert.deepEqual(await store.threadTransitions(), []);
  assert.equal((await store.listThreads()).length, 1);
  await f.restart();
  assert.deepEqual(await (await f.store()).coordinatorPostOrigin("10.2"), current, "origin remains unchanged on disk");
});

test("continue_in_thread keeps the active work, rotates a native coordinator fork, and routes follow-ups while busy", async (t) => {
  const f = await fixture(t), entered = gate(), finish = gate(); t.after(() => finish.resolve());
  f.faux.setResponses([
    tool("continue_in_thread"), async (context) => { assert.match(JSON.stringify(context.messages), /Original discussion/); entered.resolve(); await finish.promise; return fauxAssistantMessage("Thread answer"); },
    async (context) => { assert.doesNotMatch(JSON.stringify(context.messages), /Original discussion|Thread answer/); return fauxAssistantMessage("Independent answer"); },
    fauxAssistantMessage("Thread follow-up"),
  ]);
  const first = f.send("11.1", "Original discussion"); await entered.promise;
  const store = await f.store();
  const childKey = await store.incomingThreadKey("11.2", "11.1");
  const newKey = await store.incomingThreadKey("12.1"); assert.notEqual(childKey, newKey);
  assert.equal(await store.threadDestination(childKey), "11.1");
  const reply = f.send("11.2", "Please continue carefully", "11.1", "U2");
  await f.send("12.1", "Unrelated channel question");
  assert.equal(f.messages.find((m) => m.text === "Independent answer")?.thread_ts, undefined);
  finish.resolve(); await Promise.all([first, reply]);
  assert.deepEqual(f.messages.filter((m) => m.thread_ts === "11.1").map((m) => m.text), ["Thread answer", "Thread follow-up"]);
  assert.equal(f.faux.state.callCount, 4, "continuation does not restart the original work");
  await f.restart(); await f.send("11.1", "Original discussion"); assert.equal(f.faux.state.callCount, 4);
  assert.equal(await (await f.store()).incomingThreadKey("11.3", "11.1"), childKey);
});

test("spawn_thread creates one root and independent inherited-context worker; coordinator and sibling threads stay isolated", async (t) => {
  const f = await fixture(t), working = gate(), finish = gate(); t.after(() => finish.resolve());
  // Concurrent requests are distinguished by their context rather than response ordering.
  let spawned = false;
  f.faux.setResponses([
    tool("spawn_thread", { summary: "Separate research", prompt: "Research this separately" }, "spawn-one"),
    async (context) => {
      const text = JSON.stringify(context.messages.filter((m) => m.role === "user").at(-1));
      if (text.includes("Research this separately")) { spawned = true; working.resolve(); await finish.promise; return fauxAssistantMessage("Research answer"); }
      return fauxAssistantMessage("Started separate work");
    },
    async (context) => {
      const text = JSON.stringify(context.messages.filter((m) => m.role === "user").at(-1));
      if (text.includes("Research this separately")) { spawned = true; assert.match(JSON.stringify(context.messages), /Source context token/); working.resolve(); await finish.promise; return fauxAssistantMessage("Research answer"); }
      return fauxAssistantMessage("Started separate work");
    },
    async (context) => { assert.doesNotMatch(JSON.stringify(context.messages), /Research answer/); return fauxAssistantMessage("Coordinator still available"); },
    fauxAssistantMessage("Research follow-up"),
  ]);
  const first = f.send("20.1", "Source context token: start separate research");
  await working.promise; assert.ok(spawned);
  const root = f.messages.find((m) => m.text === "Separate research")!; assert.ok(root && !root.thread_ts);
  await f.send("21.1", "Unrelated new channel question");
  const follow = f.send("20.2", "A separate-thread reply", root.ts, "U2");
  finish.resolve(); await Promise.all([first, follow]);
  assert.equal(f.messages.filter((m) => m.text === "Separate research").length, 1);
  assert.equal(f.messages.find((m) => m.text === "Research answer")?.thread_ts, root.ts);
  assert.equal(f.messages.find((m) => m.text === "Research follow-up")?.thread_ts, root.ts);
  const store = await f.store(), transition = (await store.threadTransitions())[0]!;
  const again = await store.completeThreadTransition(transition.id); assert.equal(again.childKey, root.ts);
  await f.restart(); await f.send("20.1", "Source context token: start separate research");
  assert.equal(f.messages.filter((m) => m.text === "Separate research").length, 1);
});

test("failed root creation activates no fork or worker; restart reconciles an uncertain external send once", async (t) => {
  const f = await fixture(t); const store = await f.store();
  await store.recordTurnOrigin("coordinator", { sourceTs: "30.1", requestId: "slack:C1:30.1", userId: "U1", threadTs: "" });
  // Add source context through the real model before a direct outbox simulation.
  f.faux.setResponses([fauxAssistantMessage("Prepared")]); await f.send("30.1", "Source for durable spawn");
  const record = await store.intendThreadTransition({ id: "uncertain", kind: "spawn", sourceKey: "coordinator", userId: "U1", summary: "Durable work", prompt: "Finish durable work" });
  const post = f.client.chat.postMessage.bind(f.client.chat);
  f.client.chat.postMessage = (async (args: any) => { await post(args); throw new Error("connection lost after send"); }) as any;
  await assert.rejects(ensureThreadRoot(store, f.client, "C1", record), /connection lost/);
  assert.equal((await store.listThreads()).length, 1, "no child exists until the root is confirmed");
  assert.equal((await store.threadTransition(record.id))?.state, "intended");
  f.client.chat.postMessage = post;
  f.faux.setResponses([async (context) => { assert.match(JSON.stringify(context.messages), /Source for durable spawn/); return fauxAssistantMessage("Recovered child answer"); }]);
  await f.restart(); await until(() => f.messages.some((m) => m.text === "Recovered child answer"));
  assert.equal(f.messages.filter((m) => m.text === "Durable work").length, 1);
  const resumed = await f.store();
  assert.equal((await resumed.threadTransition(record.id))?.state, "ready");
  assert.equal((await resumed.deliveryState(spawnedRequestId(record.id)))?.state, "delivered");
});

test("unreadable or incomplete reconciliation fails closed before creating a root", async (t) => {
  const f = await fixture(t), store = await f.store();
  await store.recordTurnOrigin("coordinator", { sourceTs: "40.1", requestId: "slack:C1:40.1", userId: "U1", threadTs: "" });
  const record = await store.intendThreadTransition({ id: "blocked-root", kind: "spawn", sourceKey: "coordinator", userId: "U1", summary: "Not posted", prompt: "Not started" });
  await store.recordRootAttempt(record.id); // a previous send may have happened
  f.client.conversations.history = (async () => { throw new Error("missing_scope"); }) as any;
  await assert.rejects(ensureThreadRoot(store, f.client, "C1", record), /missing_scope/);
  f.client.conversations.history = (async () => ({ messages: [], response_metadata: { next_cursor: "more" } })) as any;
  await assert.rejects(ensureThreadRoot(store, f.client, "C1", record), /incomplete/);
  assert.equal(f.messages.length, 0); assert.equal((await store.listThreads()).length, 1);
});


test("a user choosing Reply during a coordinator run hands off without spawning a second worker", async (t) => {
  const f = await fixture(t), entered = gate(), finish = gate(); t.after(() => finish.resolve());
  f.faux.setResponses([async () => { entered.resolve(); await finish.promise; return fauxAssistantMessage("Original work answer"); },
    fauxAssistantMessage("Independent channel answer"), fauxAssistantMessage("Reply author answer")]);
  const first = f.send("50.1", "Work in progress"); await entered.promise;
  const follow = f.send("50.2", "Reply from another author", "50.1", "U2");
  await until(async () => (await (await f.store()).threadDestination("coordinator")) === "50.1");
  await f.send("51.1", "Unrelated coordinator question");
  finish.resolve(); await Promise.all([first, follow]);
  assert.equal(f.messages.find((m) => m.text === "Original work answer")?.thread_ts, "50.1");
  assert.equal(f.messages.find((m) => m.text === "Reply author answer")?.thread_ts, "50.1");
  assert.equal(f.messages.find((m) => m.text === "Independent channel answer")?.thread_ts, undefined);
  assert.equal(f.faux.state.callCount, 3);
});

test("a channel post queued before continuation is released to the new coordinator without waiting for thread work", async (t) => {
  const f = await fixture(t), entered = gate(), allowTool = gate(), working = gate(), finish = gate();
  t.after(() => { allowTool.resolve(); finish.resolve(); });
  f.faux.setResponses([async () => { entered.resolve(); await allowTool.promise; return tool("continue_in_thread", {}, "queued-handoff"); },
    async () => { working.resolve(); await finish.promise; return fauxAssistantMessage("Long thread work"); },
    fauxAssistantMessage("Queued channel answer")]);
  const first = f.send("60.1", "Long discussion"); await entered.promise;
  const next = f.send("61.1", "Unrelated queued question");
  await until(() => f.harness.turnQueue.size > 0);
  allowTool.resolve(); await working.promise;
  await next;
  assert.ok(f.messages.some((m) => m.text === "Queued channel answer" && !m.thread_ts));
  finish.resolve(); await first;
});

test("sibling native forks are independent and repeated tool identities cannot create another root or fork", async (t) => {
  const f = await fixture(t); f.faux.setResponses([fauxAssistantMessage("Source answer")]); await f.send("70.1", "Shared source token");
  const store = await f.store();
  const input = { kind: "spawn" as const, sourceKey: "coordinator", userId: "U1", summary: "Task A", prompt: "A only" };
  const a = await store.intendThreadTransition({ ...input, id: "sibling-a" });
  const retry = await store.intendThreadTransition({ ...input, id: "different-model-call-id" }); assert.equal(retry.id, a.id);
  await Promise.all([ensureThreadRoot(store, f.client, "C1", a), ensureThreadRoot(store, f.client, "C1", retry)]);
  const [a1, a2] = await Promise.all([store.completeThreadTransition(a.id), store.completeThreadTransition(a.id)]);
  assert.equal(a1.childKey, a2.childKey);
  const b = await store.intendThreadTransition({ ...input, id: "sibling-b", summary: "Task B", prompt: "B only" });
  await ensureThreadRoot(store, f.client, "C1", b); const b1 = await store.completeThreadTransition(b.id);
  f.faux.setResponses([fauxAssistantMessage("A result"), fauxAssistantMessage("B result")]);
  await store.wait(await store.submit(a1.childKey, { requestId: "a-work", userId: "U1", content: "A private discussion" }));
  await store.wait(await store.submit(b1.childKey, { requestId: "b-work", userId: "U1", content: "B private discussion" }));
  const aText = JSON.stringify((await store.transcript(a1.childKey)).messages), bText = JSON.stringify((await store.transcript(b1.childKey)).messages);
  assert.match(aText, /Shared source token/); assert.match(bText, /Shared source token/);
  assert.doesNotMatch(aText, /B private discussion|B result/); assert.doesNotMatch(bText, /A private discussion|A result/);
  assert.equal(f.messages.filter((m) => m.text === "Task A").length, 1);
});

for (const restart of [false, true]) test(`replies after older root replay exclude newer unrelated turns (${restart ? "restarted" : "live"})`, async (t) => {
  const f = await fixture(t);
  f.faux.setResponses([fauxAssistantMessage("Older source answer"), fauxAssistantMessage("Later coordinator answer"),
    async (context) => {
      const text = JSON.stringify(context.messages);
      assert.match(text, /Older source question/); assert.match(text, /Older source answer/);
      assert.doesNotMatch(text, /Later unrelated question|Later coordinator answer/);
      return fauxAssistantMessage("Older thread answer");
    }, fauxAssistantMessage("Still in channel")]);
  await f.send("80.1", "Older source question");
  await f.send("81.1", "Later unrelated question");
  if (restart) await f.restart();
  await f.send("80.1", "Older source question");
  assert.equal(f.faux.state.callCount, 2, "replay must not run the older work again");
  assert.equal(f.messages.length, 2, "replay must not duplicate a response");
  if (restart) await f.restart();
  await f.send("80.2", "Follow up the older question", "80.1");
  assert.equal(f.messages.find((m) => m.text === "Older thread answer")?.thread_ts, "80.1");
  await f.send("82.1", "New coordinator question");
  assert.equal(f.messages.find((m) => m.text === "Still in channel")?.thread_ts, undefined);
});

test("scheduled in-thread follow-ups rebuild a restricted profile and later human replies regain live tools", async (t) => {
  const f = await fixture(t, true);
  f.faux.setResponses([tool("continue_in_thread"), fauxAssistantMessage("Initial thread answer"),
    async (context) => {
      assert.match(JSON.stringify(context.messages), /Original scheduling discussion/);
      assert.ok(!offeredTools(context).has("spawn_thread"));
      assert.ok(!offeredTools(context).has("continue_in_thread"));
      return fauxAssistantMessage("Scheduled follow-up");
    }, async (context) => {
      assert.ok(offeredTools(context).has("spawn_thread"));
      return fauxAssistantMessage("Human follow-up");
    }]);
  await f.send("90.1", "Original scheduling discussion");
  const key = await (await f.store()).incomingThreadKey("90.2", "90.1");
  await f.harness.runAgent(f.client, f.channel, key, "90.1",
    { channelId: "C1", userId: "U1", text: "Check back", ts: "90.1" }, "Check back",
    { scheduled: { timezone: "UTC" }, scheduledThread: true });
  await f.send("90.2", "A human follow-up", "90.1");
  assert.equal(f.messages.find((m) => m.text === "Scheduled follow-up")?.thread_ts, "90.1");
  assert.equal(f.messages.find((m) => m.text === "Human follow-up")?.thread_ts, "90.1");
});
