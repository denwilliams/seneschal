import assert from "node:assert/strict";
import { test } from "node:test";
import { appendProgress, progressView, progressRecorder, type ProgressHolder } from "./progress.ts";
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
