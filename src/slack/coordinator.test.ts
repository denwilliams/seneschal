import { test } from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { withChannelRuntime } from "../agent/session.ts";
import { recoveryTarget } from "../agent/durable/channel-store.ts";
import { ensureThreadRoot, spawnedRequestId } from "./thread-conversations.ts";
import { fixture, gate, until, type Post } from "./fixtures/coordinator.ts";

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

// #27: ordinary agent channel answers are conversation anchors, not invitations to a new trunk fork.
for (const mentioned of [false, true]) for (const restart of [false, true]) for (const older of [false, true]) {
  test(`agent-answer first reply through Slack listeners (mention=${mentioned}, restart=${restart}, older=${older})`, async (t) => {
    const f = await fixture(t);
    f.faux.setResponses([fauxAssistantMessage("Source answer token"), fauxAssistantMessage("Later unrelated answer"),
      async (context) => {
        const text = JSON.stringify(context.messages);
        assert.match(text, /Source question token/); assert.match(text, /Source answer token/);
        assert.doesNotMatch(text, /Later unrelated question|Later unrelated answer/);
        return fauxAssistantMessage("Thread response token");
      }, async (context) => {
        assert.match(JSON.stringify(context.messages), /Thread response token/);
        return fauxAssistantMessage("Thread follow-up token");
      }]);
    await f.emit("100.1", "<@UBOT> Source question token");
    const root = f.messages[0]!.ts;
    // Keep response ordering simple while still checking current versus older boundaries.
    if (older) await f.emit("101.1", "<@UBOT> Later unrelated question");
    else f.faux.setResponses([async (context) => {
      assert.match(JSON.stringify(context.messages), /Source question token/);
      assert.match(JSON.stringify(context.messages), /Source answer token/);
      return fauxAssistantMessage("Thread response token");
    }, async (context) => {
      assert.match(JSON.stringify(context.messages), /Thread response token/);
      return fauxAssistantMessage("Thread follow-up token");
    }]);
    if (restart) await f.restart();
    const count = f.faux.state.callCount;
    await f.emit("100.2", `${mentioned ? "<@UBOT> " : ""}Continue this answer`, root, "U2");
    assert.equal(f.faux.state.callCount, count + 1, "exactly one listener handles the reply");
    assert.equal(f.messages.find((m) => m.text === "Thread response token")?.thread_ts, root);
    await f.restart();
    await f.emit("100.2", `${mentioned ? "<@UBOT> " : ""}Continue this answer`, root, "U2");
    assert.equal(f.faux.state.callCount, count + 1, "event replay cannot rerun the reply");
    await f.emit("100.3", "More detail", root, "U2");
    assert.equal(f.messages.find((m) => m.text === "Thread follow-up token")?.thread_ts, root);
    assert.equal((await (await f.store()).listThreads()).length, 2, "one coordinator and one reply conversation");
  });
}

for (const mentioned of [false, true]) test(`streaming answer reply waits for source completion without rerun (mention=${mentioned})`, async (t) => {
  const f = await fixture(t), entered = gate(), finish = gate(); t.after(() => finish.resolve());
  f.faux.setResponses([async () => { entered.resolve(); await finish.promise; return fauxAssistantMessage("Completed source work"); },
    async (context) => {
      const text = JSON.stringify(context.messages);
      if (text.includes("Unrelated queued input")) return fauxAssistantMessage("Unrelated queued answer");
      assert.match(text, /Source work prompt/); assert.match(text, /Completed source work/);
      assert.doesNotMatch(text, /Unrelated queued input|Unrelated queued answer/);
      return fauxAssistantMessage("Reply under streaming answer");
    }, async (context) => {
      const text = JSON.stringify(context.messages);
      if (text.includes("Unrelated queued input")) return fauxAssistantMessage("Unrelated queued answer");
      assert.match(text, /Completed source work/); assert.doesNotMatch(text, /Unrelated queued input|Unrelated queued answer/);
      return fauxAssistantMessage("Reply under streaming answer");
    }]);
  const first = f.emit("110.1", "<@UBOT> Source work prompt"); await entered.promise;
  const stream = f.harness.routingStreams.get("C1:coordinator").stream;
  stream.appendText("Interim source output"); await stream.flush();
  const root = f.messages[0]!.ts;
  const reply = f.emit("110.2", `${mentioned ? "<@UBOT> " : ""}Continue the streaming answer`, root, "U2");
  const duplicate = f.emit("110.2", `${mentioned ? "<@UBOT> " : ""}Continue the streaming answer`, root, "U2");
  const unrelated = f.emit("111.1", "<@UBOT> Unrelated queued input");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(f.faux.state.callCount, 1, "the reply waits; no source work is cloned");
  finish.resolve(); await Promise.all([first, reply, duplicate, unrelated]);
  assert.equal(f.faux.state.callCount, 3);
  assert.equal(f.messages.find((m) => m.text === "Completed source work")?.thread_ts, undefined);
  assert.equal(f.messages.find((m) => m.text === "Reply under streaming answer")?.thread_ts, root);
  assert.equal(f.messages.find((m) => m.text === "Unrelated queued answer")?.thread_ts, undefined);
  assert.deepEqual(await (await f.store()).threadTransitions(), [], "agent roots do not steal a current source turn or its principal");
});

test("all multipart answer roots retain the exact source after restart", async (t) => {
  const f = await fixture(t);
  f.faux.setResponses([fauxAssistantMessage("Multipart source answer " + "word ".repeat(1800)), fauxAssistantMessage("Later answer excluded")]);
  await f.emit("120.1", "<@UBOT> Multipart source prompt");
  const roots = [...f.messages]; assert.ok(roots.length > 1);
  await f.emit("121.1", "<@UBOT> Later prompt excluded"); await f.restart();
  f.faux.setResponses(roots.map((root) => async (context) => {
    const text = JSON.stringify(context.messages);
    assert.match(text, /Multipart source prompt|Multipart source answer/);
    assert.doesNotMatch(text, /Later prompt excluded|Later answer excluded|Sibling reply/);
    return fauxAssistantMessage(`Sibling reply ${root.ts}`);
  }));
  for (const [index, root] of roots.entries()) {
    assert.equal(await (await f.store()).hasReplyPost(root.ts), true);
    await f.emit(`122.${index}`, "Continue this part", root.ts);
    assert.equal(f.messages.find((m) => m.text === `Sibling reply ${root.ts}`)?.thread_ts, root.ts);
  }
});

test("eligibility recovers unrecorded response parts only from own metadata and a channel-local delivery", async (t) => {
  const f = await fixture(t);
  f.faux.setResponses([fauxAssistantMessage("Original answer"), async (context) => {
    assert.match(JSON.stringify(context.messages), /Original source prompt/);
    assert.match(JSON.stringify(context.messages), /Original answer/);
    return fauxAssistantMessage("Reconciled root reply");
  }]);
  await f.emit("130.1", "<@UBOT> Original source prompt");
  // Slack accepted a replacement/later part but the process stopped before recording its timestamp.
  f.messages.push({ channel: "C1", ts: "950.1", text: "Unrecorded part", user: "UBOT",
    metadata: { event_type: "harness_reply", event_payload: { request_id: "slack:C1:130.1", part: 1 } } } as Post);
  await f.restart();
  assert.equal(await (await f.store()).hasReplyPost("950.1"), false);
  await f.emit("130.2", "Continue unrecorded part", "950.1", "U2");
  assert.equal(await (await f.store()).hasReplyPost("950.1"), true);
  assert.equal(f.messages.find((m) => m.text === "Reconciled root reply")?.thread_ts, "950.1");
  await f.emit("130.2", "Continue unrecorded part", "950.1", "U2");
  assert.equal(f.faux.state.callCount, 2);
  const valid = f.messages.find((m) => m.ts === "950.1")!;
  f.messages.push({ ...valid, ts: "950.2", user: "UOTHER" } as Post);
  f.messages.push({ ...valid, ts: "950.3", metadata: { event_type: "harness_reply", event_payload: { request_id: "slack:COTHER:999.1" } } });
  await f.emit("130.3", "Unknown user root", "950.2");
  await f.emit("130.4", "Unknown delivery", "950.3");
  await f.emit("130.5", "Unknown root", "950.4");
  assert.equal(f.faux.state.callCount, 2, "unknown posts and copied metadata do not become eligible");
  f.faux.setResponses([async (context) => {
    assert.doesNotMatch(JSON.stringify(context.messages), /Original source prompt|Original answer/);
    return fauxAssistantMessage("Unknown mentioned thread answer");
  }]);
  await f.emit("130.6", "<@UBOT> Unknown mentioned root", "950.4");
  assert.equal(f.messages.find((m) => m.text === "Unknown mentioned thread answer")?.thread_ts, "950.4");
});

for (const uncertain of [false, true]) for (const mentioned of [false, true]) {
  test(`answer reply preserves its source across !reset and restart (uncertain=${uncertain}, mention=${mentioned})`, async (t) => {
    const f = await fixture(t);
    f.faux.setResponses([fauxAssistantMessage("Original answer before reset"), fauxAssistantMessage("Unrelated answer after reset"), async (context) => {
      const text = JSON.stringify(context.messages);
      assert.match(text, /Original source before reset/);
      assert.match(text, /Original answer before reset/);
      assert.doesNotMatch(text, /Unrelated prompt after reset|Unrelated answer after reset/);
      return fauxAssistantMessage("Reply to pre-reset answer");
    }]);
    await f.emit("170.1", "<@UBOT> Original source before reset");
    const root = uncertain ? "950.1" : f.messages[0]!.ts;
    if (uncertain) {
      // Slack accepted a later part, but its timestamp was not durably recorded.
      f.messages.push({ channel: "C1", ts: root, user: "UBOT", text: "Unrecorded answer tail",
        metadata: { event_type: "harness_reply", event_payload: { request_id: "slack:C1:170.1", part: 1 } } } as Post);
      assert.equal(await (await f.store()).hasReplyPost(root), false);
    }
    const originalId = await (await f.store()).conversationIdFor("coordinator");
    await f.emit("171.1", "<@UBOT> !reset");
    assert.ok(f.messages.some((m) => m.text.startsWith("Started a fresh conversation")));
    assert.notEqual(await (await f.store()).conversationIdFor("coordinator"), originalId);
    await f.emit("172.1", "<@UBOT> Unrelated prompt after reset");
    await f.restart();
    const reply = `${mentioned ? "<@UBOT> " : ""}Continue the original answer`;
    await f.emit("170.2", reply, root, "U2");
    assert.equal(f.messages.find((m) => m.text === "Reply to pre-reset answer")?.thread_ts, root);
    assert.deepEqual(await (await f.store()).pendingReplyInputs(), []);
    await f.restart();
    await f.emit("170.2", reply, root, "U2");
    assert.equal(f.faux.state.callCount, 3, "replay does not rerun source or reply work");
    assert.equal(f.messages.filter((m) => m.text === "Reply to pre-reset answer").length, 1);
  });
}

test("reply provenance does not bypass allowed users or copy the original speaker's authority", async (t) => {
  const f = await fixture(t), entered = gate(), finish = gate(); t.after(() => finish.resolve());
  f.harness.config.channels.general.allowUsers = ["U1", "U2"];
  f.faux.setResponses([fauxAssistantMessage("Allowed source answer"), async () => {
    entered.resolve(); await finish.promise; return fauxAssistantMessage("Allowed reply answer");
  }]);
  await f.emit("140.1", "<@UBOT> Allowed source prompt"); const root = f.messages[0]!.ts;
  await f.emit("140.2", "Not allowed", root, "UDENIED");
  await f.emit("140.3", "<@UBOT> Also not allowed", root, "UDENIED");
  assert.equal(f.faux.state.callCount, 1);
  const reply = f.emit("140.4", "Allowed reply", root, "U2"); await entered.promise;
  const store = await f.store();
  const requests = await store.liveRequests(await store.conversationIdFor(root));
  assert.ok(requests.some((request) => request.requestId === "slack:C1:140.4" && request.userId === "U2"));
  finish.resolve(); await reply;
});


test("SIGKILL after streaming reply admission recovers the reply without Slack redelivery or cloned source work", { timeout: 20000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "reply-crash-"));
  const child = fork(fileURLToPath(new URL("./fixtures/reply-crash-child.ts", import.meta.url)), [dir], {
    execArgv: ["--experimental-strip-types"], stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  const [saved] = await once(child, "message") as [{ answerTs: string; messages: Post[] }];
  child.kill("SIGKILL"); await once(child, "exit");
  const f = await fixture(t, false, dir);
  f.messages.push(...saved.messages);
  f.faux.setResponses([async (context) => {
    assert.match(JSON.stringify(context.messages), /Busy source prompt/);
    assert.doesNotMatch(JSON.stringify(context.messages), /Durable waiting reply/);
    return fauxAssistantMessage("Recovered source answer");
  }, async (context) => {
    const text = JSON.stringify(context.messages);
    assert.match(text, /Busy source prompt/); assert.match(text, /Recovered source answer/);
    assert.match(text, /Durable waiting reply/);
    return fauxAssistantMessage("Recovered waiting reply");
  }]);
  // Opening the store triggers the real app recovery gate; there is deliberately no replay yet.
  await f.store();
  await until(() => f.messages.some((m) => m.text === "Recovered waiting reply"));
  await until(async () => (await (await f.store()).pendingReplyInputs()).length === 0);
  assert.equal(f.messages.find((m) => m.text === "Recovered waiting reply")?.thread_ts, saved.answerTs);
  assert.equal(f.faux.state.callCount, 2, "one resumed source inference and one child inference");
  await f.emit("150.2", "Durable waiting reply", saved.answerTs, "U2");
  assert.equal(f.faux.state.callCount, 2);
  assert.equal((await (await f.store()).listThreads()).length, 2);
});


for (const reload of ["none", "revoke speaker", "remove read tool"] as const) test(`retained Slack reply waits for resumed work and uses current policy (${reload})`, { timeout: 20000 }, async (t) => {
  const f = await fixture(t), started = gate(), recovering = gate(), finish = gate();
  t.after(() => finish.resolve());
  const alternate = fauxProvider({ provider: "alternate", models: [{ id: "model" }], tokensPerSecond: 1_000_000 });
  f.harness.opts.modelRuntime.registerNativeProvider(alternate.provider);
  const config = f.harness.config.channels.general;
  config.allowUsers = ["U1", "U2"];
  f.faux.setResponses([fauxAssistantMessage("Initial answer"), fauxAssistantMessage("First reply answer")]);
  await f.send("155.1", "Initial question");
  const root = f.messages.find((m) => m.text === "Initial answer")!.ts;
  await f.send("155.2", "First reply", root);
  const store = await f.store();
  f.faux.setResponses([async (_context, options) => {
    started.resolve();
    await new Promise<void>((resolve) => options?.signal?.addEventListener("abort", () => resolve(), { once: true }));
    return fauxAssistantMessage("Interrupted", { stopReason: "aborted" });
  }]);
  await store.submit(root, { requestId: "interrupted-turn", content: "Active reply", userId: "U1" });
  await started.promise;
  const requestId = "slack:C1:155.3";
  const savedJson = JSON.stringify({ channelId: "C1", channelType: "channel", userId: "U2", ts: "155.3", threadTs: root,
    text: "Saved before submission" });
  await store.retainReplyInput(requestId, savedJson);
  const handle = f.harness.handle.bind(f.harness);
  let attempted = gate();
  let replaying = 0;
  f.harness.handle = async (...args: unknown[]) => {
    if (args[2] !== requestId) return handle(...args);
    replaying++;
    attempted.resolve();
    try { return await handle(...args); } finally { replaying--; }
  };

  config.model = "alternate/model";
  config.models = ["alternate/model"];
  await f.restart();
  let reopened = await f.store();
  const [hold] = await reopened.blocked();
  assert.equal(hold?.threadKey, root);
  assert.equal(hold.isolated, true);
  await attempted.promise;
  await until(() => replaying === 0 && !f.harness.replyInputs?.size);
  assert.equal(await reopened.requestOutcome(root, requestId), undefined);
  assert.equal(await reopened.deliveryState(requestId), undefined, "the hold notice is not an answer receipt");
  assert.deepEqual(await reopened.pendingReplyInputs(), [{ requestId, messageJson: savedJson, done: false }]);
  assert.equal(f.faux.state.callCount, 3);
  assert.equal(alternate.state.callCount, 0);

  config.models = ["alternate/model", "fixture/model"];
  attempted = gate();
  await f.restart();
  reopened = await f.store();
  // Restoring model access and reopening does not release the hold.
  await attempted.promise;
  await until(() => replaying === 0 && !f.harness.replyInputs?.size);
  assert.deepEqual(await reopened.pendingReplyInputs(), [{ requestId, messageJson: savedJson, done: false }]);
  const retry = `!recovery retry ${recoveryTarget(hold)}`;
  await f.send("156.1", retry, undefined, "UDENIED");
  assert.equal((await reopened.blocked()).length, 1);

  const awaitRequest = reopened.awaitRequest.bind(reopened);
  let interruptedWaiters = 0;
  reopened.awaitRequest = (conversationId, id) => {
    if (id === "interrupted-turn") interruptedWaiters++;
    return awaitRequest(conversationId, id);
  };
  f.faux.setResponses([async (context) => {
    assert.doesNotMatch(JSON.stringify(context.messages), /Saved before submission/);
    assert.ok(offeredTools(context).has("read"));
    recovering.resolve();
    await finish.promise;
    return fauxAssistantMessage("Resumed old answer");
  }]);
  let savedCalls = 0;
  alternate.setResponses([async (context) => {
    savedCalls++;
    const text = JSON.stringify(context.messages);
    assert.match(text, /Resumed old answer/);
    assert.match(text, /<@U2> says:.*Saved before submission/);
    assert.equal(offeredTools(context).has("read"), reload !== "remove read tool", "the saved reply uses the new tool policy");
    return fauxAssistantMessage("Recovered saved reply");
  }]);
  attempted = gate();
  await f.send("156.2", retry);
  await Promise.all([recovering.promise, attempted.promise]);
  // Both the old turn's delivery and the new reply are waiting for the recovered turn.
  await until(() => interruptedWaiters >= 2);
  assert.equal((await reopened.blocked()).length, 0);
  assert.equal(await reopened.requestOutcome(root, requestId), undefined);
  assert.equal((await reopened.pendingReplyInputs()).length, 1);
  if (reload !== "none") {
    const configPath = join(f.dataDir, "harness.yaml");
    f.harness.opts.configPath = configPath;
    f.harness.catchUpFactoryPresence = async () => {};
    writeFileSync(configPath, JSON.stringify({ ...f.harness.config, dataDir: f.dataDir, channels: { general: {
      ...config, allowUsers: reload === "revoke speaker" ? ["U1"] : ["U1", "U2"],
      tools: reload === "remove read tool" ? [] : ["read"],
    } } }));
    const result = await f.harness.reloadConfig();
    assert.equal(result.applied, true, JSON.stringify(result));
  }
  finish.resolve();
  await until(() => !f.harness.replyInputs?.size);
  if (reload !== "none") reopened = await f.store();
  assert.deepEqual(await reopened.pendingReplyInputs(), []);
  assert.equal(f.messages.filter((m) => m.text.includes("Resumed old answer") && m.thread_ts === root).length, 1);
  if (reload === "revoke speaker") {
    assert.equal(alternate.state.callCount, 0, "the unsubmitted reply must not run after its speaker loses access");
    assert.equal(await reopened.requestOutcome(root, requestId), undefined);
    assert.equal(await reopened.deliveryState(requestId), undefined);
    await f.restart();
    assert.deepEqual(await (await f.store()).pendingReplyInputs(), []);
    assert.equal(alternate.state.callCount, 0);
    return;
  }
  assert.equal((await reopened.requestOutcome(root, requestId))?.status, "answered");
  assert.equal(f.messages.find((m) => m.text === "Recovered saved reply")?.thread_ts, root);
  await f.restart();
  assert.deepEqual(await (await f.store()).pendingReplyInputs(), []);
  assert.equal(savedCalls, 1);
  assert.equal(f.faux.state.callCount, 4, "old model ran only the interrupted turn");
  assert.equal(alternate.state.callCount, 1, "new default ran the saved reply once, without Slack redelivery");
  assert.equal(f.messages.filter((m) => m.text === "Recovered saved reply").length, 1);
});


test("replacement streaming timestamps and frozen answer parts retain provenance", async (t) => {
  const f = await fixture(t), entered = gate(), finish = gate(); t.after(() => finish.resolve());
  f.faux.setResponses([async () => { entered.resolve(); await finish.promise; return fauxAssistantMessage("Complete replacement answer"); }]);
  const source = f.emit("160.1", "<@UBOT> Replacement source prompt"); await entered.promise;
  const stream = f.harness.routingStreams.get("C1:coordinator").stream;
  stream.appendText("First preview"); await stream.flush();
  const first = f.messages[0]!.ts;
  await stream.postInterjection("Progress is not an answer anchor");
  stream.appendText("Second preview"); await stream.flush();
  const second = f.messages.at(-1)!.ts;
  assert.notEqual(first, second);
  const update = f.client.chat.update;
  f.client.chat.update = async (args: any) => {
    if (args.ts === second) throw { data: { error: "message_not_found" } };
    return update(args);
  };
  finish.resolve(); await source;
  const replacement = f.messages.at(-1)!.ts;
  assert.notEqual(replacement, second);
  const store = await f.store();
  for (const ts of [first, second, replacement]) assert.equal(await store.hasReplyPost(ts), true);
  assert.equal(await store.hasReplyPost(f.messages.find((m) => m.text === "Progress is not an answer anchor")!.ts), false);
  await f.restart();
  f.faux.setResponses([async (context) => {
    assert.match(JSON.stringify(context.messages), /Replacement source prompt/);
    assert.match(JSON.stringify(context.messages), /Complete replacement answer/);
    return fauxAssistantMessage("Replacement thread answer");
  }]);
  await f.emit("160.2", "Continue replacement", replacement);
  assert.equal(f.messages.find((m) => m.text === "Replacement thread answer")?.thread_ts, replacement);
});
