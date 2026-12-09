import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { operatorFetch as fetch, operatorToken, fixture } from "./fixture.ts";

test("HTTP scheduling limits stay leaf-scoped, validate drafts, and save/reopen through the operator flow", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const f = fixture({ operator: true });
  const configPath = join(f.source.dataDir, "harness.yaml");
  const original = "# Example config\nname: Example\nschedules:\n  enabled: false # unchanged\n  timezone: UTC\n";
  writeFileSync(configPath, original);
  let reloads = 0;
  f.source.admin = { configPath, dataDir: f.source.dataDir, reload: async () => {
    reloads++;
    return { applied: true, warnings: [] };
  } };
  await f.server.start();
  try {
    const port = (f.server.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}/console2/api/v1/config`;
    const headers = { host: "console.test", "cf-access-jwt-assertion": operatorToken, "content-type": "application/json", "x-console-admin": "1" };
    function post(body: unknown) {
      t.mock.timers.tick(60_001);
      return fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
    }
    const load = async () => await (await fetch(url, { headers })).json() as { text: string; revision: string };
    const max = ["schedules", "maxPerChannel"];
    const min = ["schedules", "minIntervalMinutes"];
    const patch = (text: string, ...edits: object[]) => post({ operation: "patch", text, edits });
    const stable = await load();
    for (const path of [max, min]) {
      for (const value of [0, -1, 2.5, Number.MAX_SAFE_INTEGER + 1, "20", true, null]) {
        const invalid = await patch(original, { path: max, value: 22 }, { path, value });
        assert.equal(invalid.status, 422);
        assert.match((await invalid.json() as { error: string }).error, new RegExp(path.join("\\.") + " requires a numeric positive safe integer"));
      }
    }
    for (const path of [["schedules", "enabled"], ["schedules", "other"], [...max, "nested"]]) {
      assert.equal((await patch(original, { path, value: 10 })).status, 400);
      assert.equal((await patch(original, { path, remove: true })).status, 400);
    }
    const invalidRaw = original + "  minIntervalMinutes: '5'\n";
    for (const operation of ["validate", "save"]) {
      const invalid = await post({ operation, text: invalidRaw, revision: stable.revision });
      assert.equal(invalid.status, 422);
      assert.match((await invalid.json() as { error: string }).error, /schedules\.minIntervalMinutes/);
    }
    const unsafe = original + "  maxPerChannel: '${EXAMPLE_LIMIT}' # reference\n";
    const refused = await patch(unsafe, { path: max, value: 20 });
    assert.equal(refused.status, 422);
    assert.match((await refused.json() as { error: string }).error, /schedules\.maxPerChannel.*Raw YAML/);
    const sibling = await patch(unsafe, { path: min, value: 8 });
    assert.equal(sibling.status, 200);
    assert.equal((await sibling.json() as { text: string }).text, unsafe + "  minIntervalMinutes: 8\n");
    assert.deepEqual(await load(), stable);
    assert.equal(reloads, 0);

    for (const [edits, expectedTail, expectedMax, expectedMin] of [
      [[{ path: max, value: 20 }, { path: min, value: 9 }], "  maxPerChannel: 20\n  minIntervalMinutes: 9\n", 20, 9],
      [[{ path: max, value: 22 }, { path: min, remove: true }], "  maxPerChannel: 22\n", 22, undefined],
      [[{ path: max, remove: true }, { path: min, remove: true }], "", undefined, undefined],
    ] as const) {
      const before = await load();
      const changed = await patch(before.text, ...edits);
      assert.equal(changed.status, 200);
      const draft = await changed.json() as { text: string };
      assert.equal(draft.text, original + expectedTail);
      assert.deepEqual(await load(), before);
      assert.equal((await post({ operation: "validate", text: draft.text })).status, 200);
      const save = { operation: "save", text: draft.text, revision: before.revision };
      const saved = await post(save);
      assert.equal(saved.status, 200);
      const result = await saved.json() as { backup: string; revision: string };
      assert.equal(readFileSync(result.backup, "utf8"), before.text);
      assert.deepEqual(await load(), { text: draft.text, revision: result.revision });
      assert.equal((await post(save)).status, 409);
      const reopened = await (await post({ operation: "inspect", text: (await load()).text })).json() as { schedules: { limits: unknown } };
      assert.deepEqual(reopened.schedules.limits, {
        maxPerChannel: { basic: true, present: expectedMax !== undefined, defaultValue: 20, ...(expectedMax === undefined ? {} : { value: expectedMax }) },
        minIntervalMinutes: { basic: true, present: expectedMin !== undefined, defaultValue: 5, ...(expectedMin === undefined ? {} : { value: expectedMin }) },
      });
    }
    assert.equal(reloads, 3);
  } finally { await f.server.stop(); }
});
