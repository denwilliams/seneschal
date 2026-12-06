import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { fixture, openProcess, startRun, respond, reply, held, until, reach, stageOf } from "./test-support.ts";
import { FactoryPresence } from "../../slack/factory-presence.ts";
import { FakeSlack } from "../../slack/factory-test-support.ts";
import { workflowRunView } from "../../console2/workflows.ts";

for (const outcome of ["complete", "cancel", "timeout"]) test(`background implementation publishes before final report; outcome=${outcome}`, async (t) => {
  const f = fixture(t, { factory: { autonomy: "cautious" } });
  const cancel = outcome === "cancel", timeout = outcome === "timeout";
  if (timeout) f.channel.agents.find((agent) => agent.name === "coder")!.timeoutSeconds = 1;
  const slack = new FakeSlack();
  let presence: FactoryPresence | undefined;
  const p = await openProcess(f, undefined, { onFactoryRunChange: (channel, run) => presence?.notify(channel, run) });
  presence = new FactoryPresence({ slack, store: () => p.store, minEditMs: 0 });
  const end = held(reply.implement());
  f.faux.setResponses([respond(reply.triage()), () => fauxAssistantMessage([
    fauxThinking("PRIVATE_REASONING_SENTINEL"), fauxText("Inspecting workflow components and starting focused tests."),
    fauxToolCall("ls", { path: "." }),
  ], { stopReason: "toolUse" }), end.factory, respond(reply.review("APPROVED", 2))]);
  const { runId } = await startRun(p);
  await end.reached;
  const live = await until(async () => { const r = await p.store.factoryRun(runId); return r?.progress?.entries.length ? r : undefined; }, "live durable progress");
  assert.equal(stageOf(live, "implement").attempts[0]!.status, "in_progress");
  const entry = live.progress!.entries[0]!;
  assert.equal(entry.stage, "implement"); assert.equal(entry.attempt, 1); assert.equal(entry.agent, "coder");
  assert.equal(entry.runKey, stageOf(live, "implement").attempts[0]!.runKey);
  await presence.flush();
  assert.ok(slack.replies().some((post) => post.text?.includes("Inspecting workflow components")));
  assert.ok(slack.replies().every((post) => post.channel === "C1" && post.threadTs === live.slack.ts));
  const view = workflowRunView(live, false, f.channel);
  assert.match(view.progress!.entries[0]!.text!, /starting focused tests/);
  assert.ok(!JSON.stringify(view.progress).includes("PRIVATE_REASONING_SENTINEL"));
  assert.ok(!JSON.stringify(workflowRunView(live, true, f.channel).progress).includes("Inspecting"));
  if (cancel) await p.store.abortFactoryRun(runId, "synthetic cancellation");
  if (!timeout) end.release();
  await reach(p, runId, cancel ? ["aborted"] : timeout ? ["needs_decision"] : ["waiting"], cancel ? undefined : timeout ? "failed" : "merge");
  const finished = (await p.store.factoryRun(runId))!;
  assert.equal(finished.progress!.entries.length, 1, "final report is not progress");
  assert.equal(finished.progress!.entries[0]!.id, entry.id);
  const before = f.faux.state.callCount;
  await presence.flush();
  assert.equal(f.faux.state.callCount, before, "delivery cannot dispatch a worker");
  if (!cancel) await p.store.abortFactoryRun(runId, "finish fixture before reopening");
  await p.close();
  const again = await openProcess(f);
  const restored = (await again.store.factoryRun(runId))!;
  assert.deepEqual(restored.progress!.entries, finished.progress!.entries);
  const replay = new FakeSlack();
  const presence2 = new FactoryPresence({ slack: replay, store: () => again.store });
  presence2.notify(f.channel, restored); await presence2.flush();
  assert.ok(!replay.replies().some((post) => post.text?.includes("Inspecting workflow components")), "no duplicate commentary after restart");
});
