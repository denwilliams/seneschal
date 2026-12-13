import { test } from "node:test";
import assert from "node:assert/strict";
import { slowRequestWarning, SLOW_REQUEST_MS } from "./handler.ts";

test("a slow console request is logged with its endpoint and where the time went, and nothing private", () => {
  assert.equal(slowRequestWarning("thread", "GET", SLOW_REQUEST_MS - 1, 10), undefined);
  assert.equal(slowRequestWarning("thread", "GET", 4_321.4, 1_200.2),
    "console2 thread: slow GET took 4321 ms (1200 ms checking access, 3121 ms building the answer)");
  assert.match(slowRequestWarning("message", "POST", 20_000, 0)!, /^console2 message: slow POST took 20000 ms/);
});

test("the minute-long event stream and static files are never reported as slow", () => {
  assert.equal(slowRequestWarning("events", "GET", 60_000, 5), undefined);
  assert.equal(slowRequestWarning("app", "GET", 5_000, 0), undefined);
});
