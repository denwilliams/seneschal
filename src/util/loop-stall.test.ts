import { test } from "node:test";
import assert from "node:assert/strict";
import { stallWarning, STALL_WARN_MS, watchEventLoop } from "./loop-stall.ts";

test("a stall is reported with its length; ordinary scheduling delay is not", () => {
  assert.equal(stallWarning({ max: STALL_WARN_MS - 1, p99: 30, mean: 21 }), undefined);
  assert.equal(stallWarning({ max: Number.NaN, p99: Number.NaN, mean: Number.NaN }), undefined);
  assert.match(stallWarning({ max: 5_432.1, p99: 800, mean: 40 })!, /longest block 5432 ms in the last 10 s \(p99 800 ms, mean 40 ms\)/);
});

test("the watcher measures a real block of the main thread and stops cleanly", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const warnings: string[] = [];
  const stop = watchEventLoop((message) => warnings.push(message));
  await new Promise((resolve) => setTimeout(resolve, 100)); // let the sampler tick around the block
  const until = Date.now() + 1_200;
  while (Date.now() < until) { /* hold the thread, as a synchronous child process does */ }
  await new Promise((resolve) => setTimeout(resolve, 100)); // let the sampler tick around the block
  t.mock.timers.tick(10_000);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /event loop stalled: longest block 1[0-9]{3} ms/);
  t.mock.timers.tick(10_000);
  assert.equal(warnings.length, 1, "a quiet window says nothing");
  stop();
});
