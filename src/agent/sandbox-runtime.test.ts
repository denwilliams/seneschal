import { test } from "node:test";
import assert from "node:assert/strict";
import { runCli } from "./sandbox-runtime.ts";

test("a container CLI call leaves the event loop free while it runs", async () => {
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 10);
  try {
    assert.equal(await runCli("/bin/sh", ["-c", "sleep 0.4; printf done"]), "done");
  } finally { clearInterval(timer); }
  assert.ok(ticks >= 10, `timers kept firing during the call (${ticks} ticks); a synchronous child would allow none`);
});

test("a failed call rejects with the command's stderr, which callers match for absence", async () => {
  await assert.rejects(runCli("/bin/sh", ["-c", "echo 'Error: No such container: x' >&2; exit 1"]), /No such container: x/);
  await assert.rejects(runCli("/nonexistent/container-cli", ["inspect"]), /ENOENT/);
});

test("a call that outlives its timeout is stopped and rejected, never left running", async () => {
  const began = Date.now();
  await assert.rejects(runCli("/bin/sh", ["-c", "sleep 30"], { timeout: 200 }));
  assert.ok(Date.now() - began < 5_000);
});

test("a call does not wait on standard input", async () => {
  assert.equal(await runCli("/bin/cat", [], { timeout: 5_000 }), "");
});
