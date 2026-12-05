import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { FactoryRunData, FactoryRunStatus, WaitKind } from "../factory/workflow/docs.ts";
import { FactoryPresence, type PresenceChannel } from "./factory-presence.ts";
import { buttonsFor, statusBlocks } from "./factory-render.ts";
import { aRun, FakeSlack, ManualClock, MemoryRuns, slackError, slackFactoryChannel } from "./factory-test-support.ts";

async function setup(t: TestContext) {
  const channel = await slackFactoryChannel(t) as PresenceChannel;
  const store = new MemoryRuns();
  const slack = new FakeSlack();
  const clock = new ManualClock();
  const makePresence = () => new FactoryPresence({ slack, store: () => store, now: clock.now, schedule: clock.schedule });
  const presence = makePresence();
  const initial = store.put(aRun());
  const run = () => store.runs.get(initial.runId)!;
  const draw = async (fn?: (r: FactoryRunData) => void) => {
    fn?.(run());
    presence.notify(channel, run());
    await clock.advance(5000);
  };
  return { channel, store, slack, clock, presence, makePresence, run, draw };
}

for (const [status, kind] of [["running", ""], ["waiting", "merge"], ["waiting", "deploy"], ["waiting", "rounds"], ["waiting", "info"], ["needs_decision", "failed"], ["needs_decision", "decide"]] as [FactoryRunStatus, WaitKind][]) {
  test(`pins ${status}/${kind || "active"} and retains human-action controls`, async (t) => {
    const s = await setup(t);
    await s.draw((r) => { r.status = status; r.wait = { kind, since: 5 }; if (kind === "failed") r.stages[0]!.status = "failed"; });
    assert.equal(s.slack.pins.size, 1);
    assert.equal(s.run().slack.pin?.ts, s.run().slack.ts);
    assert.equal(s.slack.posts().filter((p) => !p.threadTs).length, 1);
    const view = statusBlocks(s.run(), { now: s.clock.now(), approvers: ["UADMIN"] });
    if (status !== "running") assert.match(JSON.stringify(view.blocks), /Human action needed/);
    const actions = view.blocks.find((b) => b.type === "actions");
    assert.equal(actions?.type === "actions" ? actions.elements.length : 0, buttonsFor(s.run()).length);
    await s.draw(); await s.draw();
    assert.equal(s.slack.calls.filter((c) => c.op === "addPin").length, 1, "duplicates never add again");
    assert.equal(s.slack.calls.filter((c) => c.op === "removePin").length, 0);
  });
}

for (const status of ["completed", "rejected", "failed", "aborted"] as const) {
  test(`${status} removes only its owned pin, preserves history, and resume re-pins`, async (t) => {
    const s = await setup(t);
    await s.draw();
    const ts = s.run().slack.ts;
    s.slack.pins.set("C1:other", { ts: "other", by: "UPERSON", at: 10 });
    await s.draw((r) => { r.status = status; });
    assert.equal(s.slack.pins.has(`C1:${ts}`), false);
    assert.equal(s.slack.pins.has("C1:other"), true);
    assert.equal(s.run().slack.pin, null);
    assert.equal(s.run().slack.ts, ts);
    assert.equal(s.slack.posts().filter((p) => !p.threadTs).length, 1);
    await s.draw();
    assert.equal(s.slack.calls.filter((c) => c.op === "removePin").length, 1);
    await s.draw((r) => { r.status = "running"; });
    assert.equal(s.run().slack.pin?.ts, ts);
    assert.equal(s.slack.pins.has(`C1:${ts}`), true);
  });
}

test("terminal runs never acquire a pin", async (t) => {
  const s = await setup(t);
  await s.draw((r) => { r.status = "failed"; });
  assert.equal(s.slack.pins.size, 0);
  assert.equal(s.slack.calls.filter((c) => c.op === "listPins" || c.op === "addPin").length, 0);
});

for (const by of ["UPERSON", "UBOT"]) {
  test(`a pre-existing pin by ${by} is never adopted or removed, including restart`, async (t) => {
    const s = await setup(t);
    s.run().slack = { ...s.run().slack, channel: "C1", ts: "1800000000.000100", posts: 1 };
    const pin = { ts: s.run().slack.ts, by, at: 10 };
    s.slack.pins.set(`C1:${pin.ts}`, pin);
    await s.draw();
    assert.equal(s.run().slack.pin, undefined);
    const again = s.makePresence();
    await again.catchUp(s.channel); await s.clock.advance(0);
    await s.draw((r) => { r.status = "completed"; });
    assert.deepEqual(s.slack.pins.get(`C1:${pin.ts}`), pin);
    assert.equal(s.slack.calls.filter((c) => c.op === "removePin" || c.op === "addPin").length, 0);
  });
}

test("a manually replaced automation pin is no longer owned", async (t) => {
  const s = await setup(t); await s.draw();
  const ts = s.run().slack.ts;
  const pin = { ts, by: "UPERSON", at: 999 };
  s.slack.pins.set(`C1:${ts}`, pin);
  await s.draw((r) => { r.status = "completed"; });
  assert.deepEqual(s.slack.pins.get(`C1:${ts}`), pin);
  assert.equal(s.run().slack.pin, null);
  assert.equal(s.slack.calls.filter((c) => c.op === "removePin").length, 0);
});

test("a manual pin winning the add race is not adopted", async (t) => {
  const s = await setup(t);
  s.slack.onCall = (call) => {
    if (call.op === "addPin") s.slack.pins.set(`C1:${call.ts}`, { ts: call.ts!, by: "UPERSON", at: 10 });
  };
  await s.draw();
  assert.equal(s.run().slack.pin, undefined);
  await s.draw((r) => { r.status = "completed"; });
  assert.equal(s.slack.pins.size, 1);
});

test("restart reconciles existing active posts and terminal owned pins without duplicate cards", async (t) => {
  const s = await setup(t); await s.draw();
  const ts = s.run().slack.ts;
  let again = s.makePresence();
  assert.equal(await again.catchUp(s.channel), 1); await s.clock.advance(0);
  assert.equal(s.slack.calls.filter((c) => c.op === "addPin").length, 1);
  // Terminal transition occurred while presence was offline.
  s.run().status = "aborted";
  again = s.makePresence();
  assert.equal(await again.catchUp(s.channel), 1); await s.clock.advance(0);
  assert.equal(s.slack.pins.has(`C1:${ts}`), false);
  assert.equal(await again.catchUp(s.channel), 0);
  assert.equal(s.slack.posts().filter((p) => !p.threadTs).length, 1);
});

test("upgrade catch-up pins an existing active post with no ownership metadata", async (t) => {
  const s = await setup(t);
  s.run().slack = { ...s.run().slack, ts: "1800000000.000100", channel: "C1", posts: 1 };
  assert.equal(await s.presence.catchUp(s.channel), 1); await s.clock.advance(0);
  assert.equal(s.run().slack.pin?.ts, "1800000000.000100");
  assert.equal(s.slack.posts().length, 0);
});

test("deleted/replaced post retires only the old owned pin and pins the replacement", async (t) => {
  const s = await setup(t); await s.draw();
  const old = s.run().slack.ts;
  s.slack.onCall = (call) => { if (call.op === "update" && call.ts === old) throw slackError("message_not_found"); };
  await s.draw((r) => { r.costUsd++; });
  const next = s.run().slack.ts;
  assert.notEqual(next, old);
  assert.equal(s.slack.pins.has(`C1:${old}`), false);
  assert.equal(s.slack.pins.has(`C1:${next}`), true);
  assert.equal(s.run().slack.pin?.ts, next);
  await s.draw();
  assert.equal(s.slack.posts().filter((p) => !p.threadTs).length, 2);
});

for (const code of ["missing_scope", "not_in_channel", "channel_not_found", "message_not_found", "internal_error", "ratelimited"]) {
  test(`pin ${code} is isolated, bounded, and recovers without duplicate posts`, async (t) => {
    const s = await setup(t);
    let attempts = 0;
    s.slack.onCall = (call) => { if (call.op === "addPin") { attempts++; throw slackError(code, { retry_after: 20 }); } };
    await s.draw();
    assert.equal(s.run().status, "running");
    assert.equal(attempts, 1);
    await s.draw((r) => { r.costUsd++; });
    assert.equal(attempts, 1, "not before retry-after");
    for (let i = 0; i < 6; i++) await s.clock.advance(60_000);
    assert.equal(attempts, 4, "initial attempt plus three retries");
    assert.equal(s.clock.pending, 0, "no endless timer");
    assert.equal(s.slack.posts().filter((p) => !p.threadTs).length, 1);
    assert.ok(s.slack.updates().length > 0, "pin failures do not suppress edits");
    s.slack.onCall = undefined;
    await s.clock.advance(300_000); await s.draw();
    assert.equal(s.run().slack.pin?.ts, s.run().slack.ts);
  });
}

test("unpin API failure keeps durable ownership and retries after restart", async (t) => {
  const s = await setup(t); await s.draw();
  s.slack.onCall = (call) => { if (call.op === "removePin") throw slackError("missing_scope"); };
  await s.draw((r) => { r.status = "completed"; });
  assert.ok(s.run().slack.pin);
  assert.ok(s.slack.replies().some((p) => p.text?.includes("completed")), "terminal reply still delivered");
  s.slack.onCall = undefined;
  const again = s.makePresence(); await again.catchUp(s.channel); await s.clock.advance(0);
  assert.equal(s.run().slack.pin, null);
});

test("an uncertain post-add ownership write preserves the pin rather than adopting it on retry", async (t) => {
  const s = await setup(t);
  s.slack.onCall = (call) => { if (call.op === "addPin") s.store.failSlackWrites = true; };
  await s.draw();
  s.store.failSlackWrites = false; s.slack.onCall = undefined;
  await s.clock.advance(20_000);
  assert.equal(s.run().slack.pin, undefined);
  await s.draw((r) => { r.status = "completed"; });
  assert.equal(s.slack.pins.size, 1);
});

test("announce disabled does not acquire pins, but terminal ownership is still cleaned up on catch-up", async (t) => {
  const s = await setup(t); await s.draw();
  s.channel.factory!.announce = false;
  await s.draw();
  assert.ok(s.run().slack.pin);
  s.run().status = "completed";
  const again = s.makePresence(); assert.equal(await again.catchUp(s.channel), 1); await s.clock.advance(0);
  assert.equal(s.run().slack.pin, null);
});

test("persisted pin metadata cannot direct pin calls across channels", async (t) => {
  const s = await setup(t);
  s.run().slack.pin = { channel: "COTHER", ts: "1800000000.000123", by: "UBOT", at: 1 };
  await s.draw((r) => { r.status = "completed"; });
  assert.equal(s.slack.calls.filter((c) => ["listPins", "addPin", "removePin"].includes(c.op)).length, 0);
});

test("rate limiting remains respected across an urgent terminal update without losing the retry", async (t) => {
  const s = await setup(t); await s.draw();
  let attempts = 0;
  s.slack.onCall = (call) => { if (call.op === "listPins") { attempts++; throw slackError("ratelimited", { retry_after: 600 }); } };
  await s.draw();
  assert.equal(attempts, 1);
  await s.draw((r) => { r.status = "completed"; });
  assert.equal(attempts, 1);
  await s.clock.advance(300_000);
  assert.equal(attempts, 1, "do not cap Slack's deadline at five minutes");
  s.slack.onCall = undefined;
  await s.clock.advance(300_000);
  assert.equal(s.run().slack.pin, null, "the retry survives the urgent update");
});

for (const [code, waitMs] of [["ratelimited", 600_000], ["missing_scope", 10_000]] as const) {
  test(`a pending pin ${code} retry does not delay a throttled running-stage update`, async (t) => {
    const s = await setup(t);
    let attempts = 0;
    s.slack.onCall = (call) => {
      if (call.op === "addPin") { attempts++; throw slackError(code, code === "ratelimited" ? { retry_after: 600 } : {}); }
    };
    s.presence.notify(s.channel, s.run());
    await s.clock.advance(0);
    assert.match(JSON.stringify(s.slack.posts()[0]), /Running \(review\)/);
    assert.equal(attempts, 1);

    await s.clock.advance(1000);
    s.run().current = "merge";
    s.presence.notify(s.channel, s.run());
    await s.clock.advance(2999);
    assert.equal(s.slack.updates().length, 0, "retain the four-second card throttle");
    await s.clock.advance(1);
    assert.equal(s.slack.updates().length, 1, "draw at the card deadline, not the pin retry deadline");
    assert.match(JSON.stringify(s.slack.updates()[0]), /Running \(merge\)/);
    assert.equal(attempts, 1, "an earlier card update must not retry pins early");
    assert.equal(s.clock.pending, 1, "retain the pin retry after drawing the card");

    await s.clock.advance(waitMs - 4001);
    assert.equal(attempts, 1);
    s.slack.onCall = (call) => { if (call.op === "addPin") attempts++; };
    await s.clock.advance(1);
    assert.equal(attempts, 2, "retry pins at the original deadline");
    assert.equal(s.run().slack.pin?.ts, s.run().slack.ts);
    assert.equal(s.clock.pending, 0);
    assert.equal(s.slack.posts().filter((p) => !p.threadTs).length, 1);
  });
}

test("a later pin retry request preserves an already queued earlier card update", async (t) => {
  const s = await setup(t);
  let attempts = 0;
  s.slack.onCall = (call) => {
    if (call.op === "addPin") {
      attempts++;
      // A lifecycle event arrives while the draw's pin call is in progress.
      s.run().current = "merge";
      s.presence.notify(s.channel, s.run());
      throw slackError("ratelimited", { retry_after: 600 });
    }
  };
  s.presence.notify(s.channel, s.run());
  await s.clock.advance(0);
  assert.equal(s.clock.pending, 1);
  await s.clock.advance(3999);
  assert.equal(s.slack.updates().length, 0);
  await s.clock.advance(1);
  assert.match(JSON.stringify(s.slack.updates()[0]), /Running \(merge\)/);
  assert.equal(attempts, 1);
  assert.equal(s.clock.pending, 1, "the card draw requeues the remaining pin retry");
  s.slack.onCall = undefined;
  await s.clock.advance(596_000);
  assert.equal(s.run().slack.pin?.ts, s.run().slack.ts);
  assert.equal(s.clock.pending, 0);
});

test("list permission failure never removes a pin and does not suppress waiting instructions", async (t) => {
  const s = await setup(t); await s.draw();
  s.slack.onCall = (call) => { if (call.op === "listPins") throw slackError("missing_scope"); };
  await s.draw((r) => { r.status = "waiting"; r.wait = { kind: "info", since: 1 }; });
  assert.ok(s.run().slack.pin);
  assert.match(JSON.stringify(s.slack.updates().at(-1)), /Human action needed/);
  assert.equal(s.slack.calls.filter((c) => c.op === "removePin").length, 0);
});

test("lost post-add API response never turns an uncertain pin into owned state", async (t) => {
  const s = await setup(t);
  let lists = 0;
  s.slack.onCall = (call) => { if (call.op === "listPins" && ++lists === 2) throw slackError("internal_error"); };
  await s.draw();
  assert.equal(s.run().slack.pin, undefined);
  s.slack.onCall = undefined; await s.clock.advance(20_000);
  await s.draw((r) => { r.status = "aborted"; });
  assert.equal(s.slack.pins.size, 1);
});

test("an already removed owned pin clears safely at terminal reconciliation", async (t) => {
  const s = await setup(t); await s.draw();
  s.slack.onCall = (call) => {
    if (call.op === "removePin") { s.slack.pins.delete(`C1:${call.ts}`); throw slackError("no_pin"); }
  };
  await s.draw((r) => { r.status = "completed"; });
  assert.equal(s.run().slack.pin, null);
  assert.equal(s.slack.pins.size, 0);
});

test("a person's post-add replacement is never recorded as automation ownership", async (t) => {
  const s = await setup(t);
  let lists = 0;
  s.slack.onCall = (call) => {
    if (call.op === "listPins" && ++lists === 2) {
      const ts = s.run().slack.ts;
      s.slack.pins.set(`C1:${ts}`, { ts, by: "UPERSON", at: 99 });
    }
  };
  await s.draw();
  assert.equal(s.run().slack.pin, undefined);
  s.slack.onCall = undefined;
  await s.draw((r) => { r.status = "completed"; });
  assert.equal(s.slack.pins.size, 1);
  assert.equal([...s.slack.pins.values()][0]!.by, "UPERSON");
});
