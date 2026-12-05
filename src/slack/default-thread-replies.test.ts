import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fork } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { fixture, gate, until, type Post } from "./fixtures/coordinator.ts";
import { isThreadActive } from "../workspace/paths.ts";

for (const setting of ["absent", false, true] as const) {
  for (const mentioned of [false, true]) test(`root eligibility, delivery and plain follow-up (setting=${setting}, mention=${mentioned})`, async (t) => {
    const f = await fixture(t, false, undefined, setting);
    f.harness.config.channels.general.allowUsers = ["U1", "U2"];
    f.faux.setResponses([fauxAssistantMessage("Source answer"), async (context) => {
      assert.match(JSON.stringify(context.messages), /Source question|Source answer/);
      return fauxAssistantMessage("Follow-up answer");
    }]);
    const text = `${mentioned ? "<@UBOT> " : ""}Source question`;
    await f.emit("10.1", text);
    if (!mentioned && setting !== true) {
      assert.equal(f.messages.length, 0); assert.equal(f.faux.state.callCount, 0);
      assert.equal(isThreadActive(f.dataDir, "C1", "10.1"), false);
      await f.emit("10.2", "Uninvited follow-up", "10.1");
      assert.equal(f.faux.state.callCount, 0);
      return;
    }
    assert.deepEqual(f.messages.map((m) => m.thread_ts), [setting === true ? undefined : "10.1"]);
    const store = await f.store(), key = await store.incomingThreadKey("10.1");
    assert.equal(key, setting === true ? "coordinator" : "10.1");
    assert.equal((await store.deliveryState("slack:C1:10.1"))?.threadTs, setting === true ? "" : "10.1");
    assert.equal(isThreadActive(f.dataDir, "C1", "10.1"), true);
    await f.emit("10.2", "Forbidden plain reply", "10.1", "UDENIED");
    await f.emit("10.3", "<@UBOT> Forbidden mention", "10.1", "UDENIED");
    assert.equal(f.faux.state.callCount, 1);
    await f.restart();
    await f.emit("10.1", text); // Both Slack listeners and restarts must deduplicate mentions.
    assert.equal(f.faux.state.callCount, 1);
    await f.emit("10.4", "Plain follow-up", "10.1", "U2");
    assert.equal(f.messages.find((m) => m.text === "Follow-up answer")?.thread_ts, "10.1");
    assert.equal(f.faux.state.callCount, 2);
    await f.restart(); await f.emit("10.4", "Plain follow-up", "10.1", "U2");
    assert.equal(f.faux.state.callCount, 2);
  });

  test(`existing threads retain their own context and destination (setting=${setting})`, async (t) => {
    const f = await fixture(t, false, undefined, setting);
    f.faux.setResponses([fauxAssistantMessage("Existing thread answer"), fauxAssistantMessage("Unrelated answer"), async (context) => {
      const text = JSON.stringify(context.messages);
      assert.match(text, /Existing thread prompt|Existing thread answer/);
      assert.doesNotMatch(text, /Unrelated prompt|Unrelated answer/);
      return fauxAssistantMessage("Existing thread follow-up");
    }]);
    await f.emit("20.1", "<@UBOT> Existing thread prompt", "19.1");
    await f.emit("21.1", "<@UBOT> Unrelated prompt");
    await f.restart();
    await f.emit("20.2", "Plain existing thread follow-up", "19.1");
    assert.deepEqual(f.messages.filter((m) => m.text.startsWith("Existing thread")).map((m) => m.thread_ts), ["19.1", "19.1"]);
    assert.equal(await (await f.store()).incomingThreadKey("20.2", "19.1"), "19.1");
  });

  test(`DM placement and participation are independent of root setting (${setting})`, async (t) => {
    const f = await fixture(t, false, undefined, setting);
    f.harness.config.channels.D1 = { ...f.harness.config.channels.general };
    f.faux.setResponses([fauxAssistantMessage("DM answer"), fauxAssistantMessage("DM thread answer")]);
    await f.emit("30.1", "DM question", undefined, "U1", true);
    await f.emit("30.2", "DM follow-up", "30.1", "U1", true);
    assert.deepEqual(f.messages.map((m) => [m.channel, m.thread_ts]), [["D1", "30.1"], ["D1", "30.1"]]);
  });
}

for (const setting of ["absent", false] as const) test(`simultaneous source threads never mix work or later coordinator context (${setting})`, async (t) => {
  const f = await fixture(t, false, undefined, setting), entered = gate(), finish = gate(); t.after(() => finish.resolve());
  f.faux.setResponses([async () => { entered.resolve(); await finish.promise; return fauxAssistantMessage("First private answer"); }, async (context) => {
    assert.doesNotMatch(JSON.stringify(context.messages), /First private question|First private answer/);
    return fauxAssistantMessage("Second private answer");
  }, fauxAssistantMessage("Later coordinator answer"), async (context) => {
    const text = JSON.stringify(context.messages);
    assert.match(text, /First private question/); assert.match(text, /First private answer/);
    assert.doesNotMatch(text, /Second private question|Second private answer|Later coordinator question|Later coordinator answer/);
    return fauxAssistantMessage("First follow-up answer");
  }]);
  const first = f.emit("40.1", "<@UBOT> First private question"); await entered.promise;
  await f.emit("41.1", "<@UBOT> Second private question");
  assert.equal(f.messages.find((m) => m.text === "Second private answer")?.thread_ts, "41.1");
  finish.resolve(); await first;
  f.harness.config.channels.general.respondToRootMessages = true;
  await f.emit("42.1", "Later coordinator question");
  assert.equal(f.messages.find((m) => m.text === "Later coordinator answer")?.thread_ts, undefined);
  await f.restart(); await f.emit("40.1", "<@UBOT> First private question");
  await f.emit("40.2", "Follow up first only", "40.1", "U2");
  assert.equal(f.messages.find((m) => m.text === "First follow-up answer")?.thread_ts, "40.1");
  assert.equal(f.faux.state.callCount, 4);
  assert.deepEqual(await (await f.store()).threadTransitions(), [], "default placement needs no continuation or copied worker");
});

for (const initial of [false, true]) test(`real config reload while streaming freezes placement; later roots use new default (${initial} -> ${!initial})`, async (t) => {
  const f = await fixture(t, false, undefined, initial), entered = gate(), finish = gate(); t.after(() => finish.resolve());
  f.faux.setResponses([async () => { entered.resolve(); await finish.promise; return fauxAssistantMessage("Final streaming answer"); }, fauxAssistantMessage("New default answer")]);
  const first = f.emit("50.1", "<@UBOT> Streaming question"); await entered.promise;
  const key = initial ? "coordinator" : "50.1";
  const stream = f.harness.routingStreams.get(`C1:${key}`).stream;
  stream.appendText("Preview before reload"); await stream.flush();
  f.harness.opts.configPath = join(f.dataDir, "reload.json");
  const next = structuredClone(f.harness.config);
  next.dataDir = f.dataDir;
  next.channels.general.respondToRootMessages = !initial;
  writeFileSync(f.harness.opts.configPath, JSON.stringify(next));
  const result = await f.harness.reloadConfig();
  assert.equal(result.applied, true, JSON.stringify(result));
  assert.match(result.warnings.join(" "), /active turn/);
  stream.appendText("Preview after reload"); await stream.flush();
  finish.resolve(); await first;
  assert.equal(f.messages.length, 1, "reload updates the existing preview, never splits the answer");
  assert.equal(f.messages[0]!.thread_ts, initial ? undefined : "50.1");
  await f.emit("51.1", "<@UBOT> Next question");
  assert.equal(f.messages.find((m) => m.text === "New default answer")?.thread_ts, initial ? "51.1" : undefined);
  await f.restart();
  await f.emit("50.1", "<@UBOT> Streaming question");
  assert.equal(f.messages.length, 2); assert.equal(f.faux.state.callCount, 2);
  assert.equal((await (await f.store()).deliveryState("slack:C1:50.1"))?.threadTs, initial ? "" : "50.1");
});

for (const setting of [false, true]) test(`uncertain send reconciles in the selected destination after default changes (${setting})`, async (t) => {
  const f = await fixture(t, false, undefined, setting);
  f.faux.setResponses([fauxAssistantMessage("Reconciled answer")]);
  const post = f.client.chat.postMessage;
  f.client.chat.postMessage = (async (args: any) => { await post(args); throw new Error("connection lost after Slack accepted the answer"); }) as any;
  await f.emit("60.1", "<@UBOT> Reconcile question");
  f.client.chat.postMessage = post;
  const before = f.messages.length; assert.ok(before > 0);
  const record = await (await f.store()).deliveryState("slack:C1:60.1");
  assert.notEqual(record?.state, "delivered");
  f.harness.config.channels.general.respondToRootMessages = !setting;
  await f.restart();
  await until(async () => (await (await f.store()).deliveryState("slack:C1:60.1"))?.state === "delivered");
  await f.emit("60.1", "<@UBOT> Reconcile question");
  assert.equal(f.messages.length, before); assert.equal(f.faux.state.callCount, 1);
  assert.ok(f.messages.every((m) => m.thread_ts === (setting ? undefined : "60.1")));
});

test("spawn_thread remains an intentional top-level publication from a default-threaded discussion", async (t) => {
  const f = await fixture(t, false, undefined, false);
  f.faux.setResponses([fauxAssistantMessage(fauxToolCall("spawn_thread", { summary: "Separate work", prompt: "Independent worker prompt" }, { id: "spawn" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Started worker"), fauxAssistantMessage("Worker answer")]);
  await f.emit("70.1", "<@UBOT> Source work");
  await until(() => f.harness.threadDispatches.size === 0);
  const root = f.messages.find((m) => m.text === "Separate work")!;
  assert.ok(root); assert.equal(root.thread_ts, undefined);
  const transition = (await (await f.store()).threadTransitions())[0]!;
  assert.equal(transition.sourceKey, "70.1"); assert.equal(transition.rootTs, root.ts);
  assert.ok(f.messages.filter((m) => m.text !== "Separate work").every((m) => m.thread_ts === "70.1" || m.thread_ts === root.ts));
  assert.equal(f.faux.state.callCount, 3);
});

for (const setting of [false, true]) test(`read-trigger reactions keep their explicit source-thread routing (${setting})`, async (t) => {
  const f = await fixture(t, false, undefined, setting);
  f.harness.config.reactionTriggers.enabled = true;
  (f.client as any).users = { info: async () => ({ user: { id: "U2", is_bot: false } }) };
  (f.client.reactions as any).get = async () => ({ message: { ts: "80.1", user: "U1", text: "Unmentioned source post" } });
  f.faux.setResponses([fauxAssistantMessage("Read-trigger answer"), fauxAssistantMessage("Reaction thread follow-up")]);
  const event = { type: "reaction_added", event_ts: "80.2", user: "U2", reaction: "robot_face", item: { type: "message", channel: "C1", ts: "80.1" } };
  await f.harness.handleReaction(f.client, event, "Ev1");
  await f.harness.handleReaction(f.client, event, "Ev1");
  await f.emit("80.3", "Plain reaction follow-up", "80.1", "U2");
  assert.deepEqual(f.messages.map((m) => m.thread_ts), ["80.1", "80.1"]);
  assert.equal(f.faux.state.callCount, 2);
});

test("SIGKILL during a default-threaded response recovers its source route under an enabled default", { timeout: 20000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "default-thread-crash-"));
  const child = fork(fileURLToPath(new URL("./fixtures/default-thread-crash-child.ts", import.meta.url)), [dir], {
    execArgv: ["--experimental-strip-types"], stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  const [saved] = await once(child, "message") as [{ messages: Post[] }];
  child.kill("SIGKILL"); await once(child, "exit");
  const f = await fixture(t, false, dir, true);
  f.messages.push(...saved.messages);
  f.faux.setResponses([async (context) => {
    assert.match(JSON.stringify(context.messages), /Interrupted source question/);
    return fauxAssistantMessage("Recovered threaded answer");
  }, fauxAssistantMessage("Recovered plain follow-up")]);
  await f.store();
  await until(async () => (await (await f.store()).deliveryState("slack:C1:90.1"))?.state === "delivered");
  assert.equal(f.messages.length, 1); assert.equal(f.messages[0]!.thread_ts, "90.1");
  assert.match(f.messages[0]!.text, /Recovered threaded answer/);
  await f.emit("90.1", "<@UBOT> Interrupted source question");
  assert.equal(f.faux.state.callCount, 1);
  await f.emit("90.2", "Plain reply after recovery", "90.1", "U2");
  assert.equal(f.messages.at(-1)!.thread_ts, "90.1");
  assert.equal(f.faux.state.callCount, 2);
});
