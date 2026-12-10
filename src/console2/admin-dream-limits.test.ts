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
    // Stay under the 20-per-minute limit without aging the one-hour fixture token out.
    t.mock.timers.tick(5_000);
    return operatorFetch(url, { method: "POST", headers, body: JSON.stringify(body) });
  };
  const max = ["dreams", "maxConversations"];
  const days = ["dreams", "forgetAfterDays"];
  const transcripts = ["dreams", "keepTranscripts"];
  const patch = (text: string, ...edits: object[]) => post({ operation: "patch", text, edits });
  const stable = await load();

  const field = (defaultValue: number, value?: number) => ({ basic: true, present: value !== undefined, defaultValue, ...(value === undefined ? {} : { value }) });
  const inspect = async (text: string) => {
    const response = await post({ operation: "inspect", text });
    assert.equal(response.status, 200);
    return (await response.json() as { dreams: unknown }).dreams;
  };
  assert.deepEqual(await inspect(stable.text), { maxConversations: field(8), forgetAfterDays: field(90), keepTranscripts: field(14) });

  for (const path of [max, days, transcripts]) {
    const qualifier = path === transcripts ? "non-negative" : "positive";
    const malformed = [-1, 1.25, Number.MAX_SAFE_INTEGER + 1, "8", "0", "", null, false, [], {}, undefined];
    for (const value of path === transcripts ? malformed : [0, ...malformed]) {
      const invalid = await patch(original, { path: max, value: 12 }, { path, value });
      assert.equal(invalid.status, 422);
      assert.match((await invalid.json() as { error: string }).error, new RegExp(path.join("\\.") + ` requires a numeric ${qualifier} safe integer`));
    }
  }
  for (const path of [["dreams"], ["dreams", "enabled"], ["dreams", "cron"], ["dreams", "timezone"], ["dreams", "announce"], [...transcripts, "nested"], [...max, "nested"], ["channels", "example", ...days]]) {
    assert.equal((await patch(original, { path, value: 10 })).status, 400);
    assert.equal((await patch(original, { path, remove: true })).status, 400);
  }
  for (const operation of ["validate", "save"]) {
    for (const path of [days, transcripts]) {
      const invalid = await post({ operation, text: original + `  ${path[1]}: 9007199254740992\n`, revision: stable.revision });
      assert.equal(invalid.status, 422);
      assert.match((await invalid.json() as { error: string }).error, new RegExp(path.join("\\.")));
    }
  }
  for (const [text, path] of [
    [original + "  maxConversations: '${EXAMPLE_LIMIT}' # reference\n", max],
    [original + "  keepTranscripts: '${EXAMPLE_LIMIT}' # reference\n", transcripts],
    ["dreams: &review\n  keepTranscripts: 14\n", transcripts],
    ["dreams: {keepTranscripts: 14}\n", transcripts],
  ] as const) {
    for (const edit of [{ path, value: 8 }, { path, remove: true }]) {
      const refused = await patch(text, edit);
      assert.equal(refused.status, 422);
      assert.match((await refused.json() as { error: string }).error, new RegExp(path.join("\\.") + ".*Raw YAML"));
    }
  }
  assert.deepEqual(await load(), stable);
  assert.equal(reloads, 0);

  for (const [edits, after, expectedMax, expectedDays, expectedTranscripts] of [
    [[{ path: max, value: 8 }, { path: days, value: 120 }, { path: transcripts, value: 14 }], "  maxConversations: 8\n  forgetAfterDays: 120\n  keepTranscripts: 14\n", 8, 120, 14],
    [[{ path: max, remove: true }, { path: transcripts, value: 0 }], "  forgetAfterDays: 120\n  keepTranscripts: 0\n", undefined, 120, 0],
    [[{ path: transcripts, remove: true }], "  forgetAfterDays: 120\n", undefined, 120, undefined],
    [[{ path: max, value: 13 }, { path: days, remove: true }], "  maxConversations: 13\n", 13, undefined, undefined],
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
    assert.deepEqual(await inspect((await load()).text), { maxConversations: field(8, expectedMax), forgetAfterDays: field(90, expectedDays), keepTranscripts: field(14, expectedTranscripts) });
  }
  assert.equal(reloads, 4);
});
