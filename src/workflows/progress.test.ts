import assert from "node:assert/strict";
import { test } from "node:test";
import { appendProgress, progressView, progressRecorder, MAX_PROGRESS, type ProgressHolder } from "./progress.ts";
import { deliverWorkflowProgress } from "../slack/workflow-progress.ts";
const identity = { stage: "implement", agent: "coder", attempt: 1, runKey: "sub-test" };
const say = (h: ProgressHolder, text: string, id = text, at = 1_700_000_000_000) => appendProgress(h, identity, { kind: "commentary", text, id }, at);
function delivery(h: ProgressHolder, post: (text: string) => Promise<unknown> = async () => {}, now = 1_700_000_000_000) {
  return deliverWorkflowProgress({ store: { changeWorkflowProgress: async (_kind, _id, change) => { change(h.progress!); } }, kind: "factory", id: "run", post, now });
}

test("ordered bounded progress deduplicates replay, limits payloads and withholds DM narrative", () => {
  const h: ProgressHolder = {};
  say(h, "Inspecting components", "1"); say(h, "Inspecting components", "1");
  assert.equal(h.progress!.sequence, 1);
  for (let i = 0; i < 110; i++) say(h, `${i}: ${"x".repeat(900)}`);
  const view = progressView(h, false)!;
  assert.equal(view.entries.length, 100); assert.equal(view.truncated, true);
  assert.equal(view.firstSequence, 12); assert.equal(view.lastSequence, 111);
  assert.ok(view.entries.every((e) => e.text!.length === 800));
  const dm = JSON.stringify(progressView(h, true));
  assert.ok(!dm.includes("coder")); assert.ok(!dm.includes("xxxx")); assert.ok(!dm.includes("implement"));
  const seq = h.progress!.sequence;
  appendProgress(h, identity, { kind: "activity" }, 1_700_000_020_000);
  assert.equal(h.progress!.sequence, seq, "activity never invents narration");
});

test("rolling delivery coalesces noise but retains blockers and results beyond six updates", async () => {
  const h: ProgressHolder = {}; const posts: string[] = [];
  for (let i = 0; i < 12; i++) {
    say(h, `Inspecting ${i}`); say(h, `Blocked on synthetic dependency ${i}`);
    await delivery(h, async (text) => { posts.push(text); }, 1_700_000_000_000 + i * 10_000);
  }
  assert.equal(posts.length, 12);
  assert.ok(posts.every((text) => text.includes("Blocked on synthetic dependency")));
  assert.ok(posts.every((text) => text.length < 3000));
  await delivery(h, async () => { assert.fail("duplicate observation was sent again"); }, 1_700_001_000_000);
});

const failureUpdates = [
  "The suite fails in two places",
  "Two tests fail on the new branch",
  "The suite is failing in two places",
  "The suite failed in two places",
  "A test failure needs repair",
  "Two test failures need repair",
  "The test suite timed out",
  "The test suite times out",
  "The test suite is timing out",
  "Tests time out on the new branch",
  "A test timeout needs investigation",
  "Two test timeouts need investigation",
  "The test suite timed-out",
  "A test time-out needs investigation",
];

for (const text of failureUpdates) {
  test(`failure commentary survives throttled Slack coalescing: ${text}`, async () => {
    const h: ProgressHolder = {}; const posts: string[] = [];
    const now = 1_700_000_000_000;
    const post = async (value: string) => { posts.push(value); };
    say(h, "Starting the suite");
    await delivery(h, post, now);
    say(h, "Inspecting the fixture");
    say(h, text);
    say(h, "Looking at the first affected component");
    assert.equal(h.progress!.entries.find((entry) => entry.text === text)!.important, true);
    assert.equal(await delivery(h, post, now + 1), 9_999);
    assert.equal(posts.length, 1, "throttling still applies");
    await delivery(h, post, now + 10_000);
    assert.equal(posts.length, 2);
    assert.ok(posts[1]!.includes(text), "later ordinary narration must not coalesce away a failure");
    assert.ok(posts[1]!.includes("Looking at the first affected component"));
    assert.ok(!posts[1]!.includes("Inspecting the fixture"), "ordinary narration still coalesces");
    await delivery(h, async () => { assert.fail("failure was delivered twice"); }, now + 20_000);
  });

  for (const failureFirst of [false, true]) {
    test(`failure survives persistence queue overflow (${failureFirst ? "already queued" : "arriving full"}): ${text}`, async () => {
      const h: ProgressHolder = {};
      let release!: () => void, entered!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const started = new Promise<void>((resolve) => { entered = resolve; });
      let first = true;
      const errors: unknown[] = [];
      const recorder = progressRecorder(async (observation) => {
        if (first) { first = false; entered(); await held; }
        appendProgress(h, identity, observation, 1_700_000_000_000);
      }, (error) => { errors.push(error); });
      const update = (value: string) => recorder.progress({ kind: "update", ...identity, text: value });
      update("Starting persistence");
      await started;
      if (failureFirst) update(text);
      for (let i = 0; i < MAX_PROGRESS - (failureFirst ? 1 : 0); i++) update(`Inspecting component ${i}`);
      // At capacity, a failure must displace noise; an already queued failure must not be the noise displaced.
      update(failureFirst ? "Tests passed after repair" : text);
      update("More ordinary narration after overflow");
      release();
      await recorder.close();
      assert.deepEqual(errors, [], "persistence succeeded");
      const entries = progressView(h, false)!.entries;
      assert.equal(entries.length, MAX_PROGRESS, "durable catch-up remains bounded");
      assert.ok(entries.some((entry) => entry.text === text && entry.important), "catch-up must retain the failure");
      assert.ok(!entries.some((entry) => entry.text === "More ordinary narration after overflow"));
      if (failureFirst) assert.ok(entries.some((entry) => entry.text === "Tests passed after repair"));
    });
  }
}

test("ordinary words containing failure substrings are not prioritized", () => {
  const h: ProgressHolder = {};
  for (const text of ["Inspecting failover routing", "Reviewing the failureMode field", "Checking errorHandling options", "Reviewing timeoutMs settings", "Checking timeoutsEnabled options"]) say(h, text);
  assert.ok(h.progress!.entries.every((entry) => !entry.important));
});

test("rate-limit deadlines survive restart and unknown sends are not replayed", async () => {
  const h: ProgressHolder = {}; say(h, "Tests passed");
  const first = await delivery(h, async () => { throw { retryAfter: 400 }; });
  assert.equal(first, 400_000); assert.equal(h.progress!.slack!.claimed, 0);
  assert.equal(await delivery(h, async () => { assert.fail("before retry deadline"); }, 1_700_000_399_999), 1);
  let sends = 0;
  await delivery(h, async () => { sends++; throw new Error("timeout after acceptance"); }, 1_700_000_400_000);
  await delivery(h, async () => { sends++; }, 1_700_000_500_000);
  assert.equal(sends, 1); assert.equal(progressView(h, false)!.deliveryUncertain, true);
  say(h, "Preparing PR");
  await delivery(h, async () => {}, 1_700_000_600_000);
  assert.equal(progressView(h, false)!.deliveryUncertain, true, "later success does not conceal an earlier uncertain send");
});

test("reservation prevents concurrent or post-crash duplicate delivery; storage failure never sends", async () => {
  const h: ProgressHolder = {}; say(h, "Fixed synthetic test");
  let release!: () => void; const held = new Promise<void>((r) => { release = r; }); let sent = 0;
  const first = delivery(h, async () => { sent++; await held; });
  await Promise.resolve();
  await delivery(h, async () => { sent++; });
  assert.equal(sent, 1); release(); await first;
  say(h, "Starting next tests");
  await assert.rejects(deliverWorkflowProgress({ kind: "factory", id: "r", now: 0,
    store: { changeWorkflowProgress: async () => { throw new Error("disk unavailable"); } }, post: async () => { assert.fail("unreserved send"); } }));
});

test("persistence observer errors and callbacks after close never reach worker", async () => {
  let attempts = 0, errors = 0;
  const recorder = progressRecorder(async () => { attempts++; throw new Error("disk failed"); }, () => { errors++; });
  recorder.progress({ kind: "update", ...identity, text: "Starting tests" });
  await recorder.close(); recorder.progress({ kind: "update", ...identity, text: "too late" });
  assert.equal(attempts, 1); assert.equal(errors, 1);
});
