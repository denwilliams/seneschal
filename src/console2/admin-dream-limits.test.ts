import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixture, operatorFetch } from "./fixture.ts";

test("nightly review limits round-trip through authorized draft, validation, save and reload", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const f = fixture({ operator: true });
  const configPath = join(f.source.dataDir, "harness.yaml");
  const original = "# Example config\nname: Example\ndreams:\n  enabled: false # keep\n  announce: true\n";
  writeFileSync(configPath, original);
  let reloads = 0;
  f.source.admin = { configPath, dataDir: f.source.dataDir, reload: async () => {
    reloads++;
    return { applied: true, warnings: [] };
  } };
  await f.server.start();
  t.after(() => f.server.stop());
  const port = (f.server.address() as { port: number }).port;
  const url = `http://127.0.0.1:${port}/console2/api/v1/config`;
  const headers = { host: "console.test", "content-type": "application/json", "x-console-admin": "1" };
  const load = async () => await (await operatorFetch(url, { headers })).json() as { text: string; revision: string };
  const post = (body: unknown) => {
    t.mock.timers.tick(60_001);
    return operatorFetch(url, { method: "POST", headers, body: JSON.stringify(body) });
  };
  const max = ["dreams", "maxConversations"];
  const days = ["dreams", "forgetAfterDays"];
  const patch = (text: string, ...edits: object[]) => post({ operation: "patch", text, edits });
  const stable = await load();

  for (const path of [max, days]) {
    for (const value of [0, -1, 1.25, Number.MAX_SAFE_INTEGER + 1, "8", "", null, false, [], {}, undefined]) {
      const invalid = await patch(original, { path: max, value: 12 }, { path, value });
      assert.equal(invalid.status, 422);
      assert.match((await invalid.json() as { error: string }).error, new RegExp(path.join("\\.") + " requires a numeric positive safe integer"));
    }
  }
  for (const path of [["dreams"], ["dreams", "enabled"], ["dreams", "cron"], ["dreams", "timezone"], ["dreams", "announce"], ["dreams", "keepTranscripts"], [...max, "nested"], ["channels", "example", ...days]]) {
    assert.equal((await patch(original, { path, value: 10 })).status, 400);
    assert.equal((await patch(original, { path, remove: true })).status, 400);
  }
  for (const operation of ["validate", "save"]) {
    const invalid = await post({ operation, text: original + "  forgetAfterDays: 9007199254740992\n", revision: stable.revision });
    assert.equal(invalid.status, 422);
    assert.match((await invalid.json() as { error: string }).error, /dreams\.forgetAfterDays/);
  }
  const unsafe = original + "  maxConversations: '${EXAMPLE_LIMIT}' # reference\n";
  const refused = await patch(unsafe, { path: max, value: 8 });
  assert.equal(refused.status, 422);
  assert.match((await refused.json() as { error: string }).error, /dreams\.maxConversations.*Raw YAML/);
  assert.deepEqual(await load(), stable);
  assert.equal(reloads, 0);

  for (const [edits, after, expectedMax, expectedDays] of [
    [[{ path: max, value: 8 }, { path: days, value: 120 }], "  maxConversations: 8\n  forgetAfterDays: 120\n", 8, 120],
    [[{ path: max, remove: true }], "  forgetAfterDays: 120\n", undefined, 120],
    [[{ path: max, value: 13 }, { path: days, remove: true }], "  maxConversations: 13\n", 13, undefined],
  ] as const) {
    const before = await load();
    const response = await patch(before.text, ...edits);
    assert.equal(response.status, 200);
    const { text } = await response.json() as { text: string };
    assert.equal(text, original + after);
    assert.deepEqual(await load(), before);
    assert.equal((await post({ operation: "validate", text })).status, 200);
    const saved = await post({ operation: "save", text, revision: before.revision });
    assert.equal(saved.status, 200);
    assert.equal((await load()).text, text);
    const reopened = await post({ operation: "inspect", text: (await load()).text });
    assert.equal(reopened.status, 200);
    const { dreams } = await reopened.json() as { dreams: unknown };
    const field = (defaultValue: number, value?: number) => ({ basic: true, present: value !== undefined, defaultValue, ...(value === undefined ? {} : { value }) });
    assert.deepEqual(dreams, { maxConversations: field(8, expectedMax), forgetAfterDays: field(90, expectedDays) });
  }
  assert.equal(reloads, 3);
});
