import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { operatorFetch as fetch, operatorToken, fixture } from "./fixture.ts";

test("HTTP compaction edits retain operator guards, save/reopen, backups, revision conflicts and rollback", async (t) => {
  // Each request gets a fresh rate-limit window; the real limiter stays enabled.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const f = fixture({ operator: true });
  const configPath = join(f.source.dataDir, "harness.yaml");
  const original = "# Synthetic fixture\nchannels:\n  general: {}\n";
  writeFileSync(configPath, original);
  f.source.admin = { configPath, dataDir: f.source.dataDir, reload: async () => ({ applied: true, warnings: ["Existing restart warning"] }) };
  await f.server.start();
  try {
    const port = (f.server.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}/console2/api/v1/config`;
    const headers = { host: "console.test", "cf-access-jwt-assertion": operatorToken, "content-type": "application/json", "x-console-admin": "1" };
    const post = (body: unknown, extra = {}) => {
      t.mock.timers.tick(60_001);
      return fetch(url, { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(body) });
    };
    const load = async () => await (await fetch(url, { headers })).json() as { text: string; revision: string };
    const path = ["defaults", "compaction", "backgroundFraction"];
    const patch = (text: string, edit: object) => post({ operation: "patch", text, edits: [{ path, ...edit }] });
    const form = await (await post({ operation: "inspect", text: original })).json() as any;
    assert.deepEqual(form.defaults.compaction, { basic: true, present: false, defaultFraction: 0.5 });
    assert.equal((await post({ operation: "patch", text: original, edits: [{ path, value: 0.6 }] }, { "x-console-admin": "" })).status, 403);
    assert.equal((await post({ operation: "patch", text: original, edits: [{ path, value: 0.6 }] }, { origin: "https://untrusted.test" })).status, 403);
    for (const value of ["0.5", "", "no", true, false, 0, 1, -1, 2, null, [], {}]) {
      const invalid = await patch(original, { value });
      assert.equal(invalid.status, 422);
      assert.match((await invalid.json() as any).error, /finite numeric fraction strictly between 0 and 1/);
    }
    for (const other of [["defaults", "compaction"], ["channels", "general", "compaction", "backgroundFraction"], [...path, "nested"]]) {
      assert.equal((await post({ operation: "patch", text: original, edits: [{ path: other, value: 0.6 }] })).status, 400);
    }
    const noOp = await (await patch(original, { remove: true })).json() as any;
    assert.equal(noOp.text, original);
    for (const representation of ["'${EXAMPLE_FRACTION}'", "'0.5'", "[0.5]", "&fraction 0.5"]) {
      const text = `defaults:\n  compaction:\n    backgroundFraction: ${representation} # retained\nchannels:\n  general:\n    description: Old\n`;
      const rejected = await patch(text, { value: 0.6 });
      assert.equal(rejected.status, 422);
      assert.match((await rejected.json() as any).error, /Raw YAML/);
      const sibling = await (await post({ operation: "patch", text, edits: [{ path: ["channels", "general", "description"], value: "New" }] })).json() as any;
      assert.equal(sibling.text, text.replace("description: Old", "description: New"));
    }
    assert.equal((await patch("defaults: &defaults {compaction: {backgroundFraction: 0.5}}\nother: *defaults\n", { value: 0.6 })).status, 422);
    const invalidText = "defaults:\n  compaction:\n    backgroundFraction: 1\n";
    assert.equal((await post({ operation: "validate", text: invalidText })).status, 422);
    const stable = await load();
    assert.equal((await post({ operation: "save", text: invalidText, revision: stable.revision })).status, 422);
    assert.deepEqual(await load(), stable);
    for (const edit of [{ value: 0.6 }, { value: 0.5 }, { remove: true }]) {
      const before = await load();
      const patched = await patch(before.text, edit);
      assert.equal(patched.status, 200);
      const draft = await patched.json() as any;
      assert.equal(readFileSync(configPath, "utf8"), before.text);
      assert.equal((await post({ operation: "validate", text: draft.text })).status, 200);
      const save = { operation: "save", text: draft.text, revision: before.revision };
      const saved = await post(save);
      assert.equal(saved.status, 200);
      const result = await saved.json() as any;
      assert.equal(readFileSync(result.backup, "utf8"), before.text);
      assert.deepEqual(result.warnings, ["Existing restart warning"]);
      assert.deepEqual(await load(), { text: draft.text, revision: result.revision });
      assert.equal((await post(save)).status, 409);
      const reopened = await (await post({ operation: "inspect", text: (await load()).text })).json() as any;
      assert.deepEqual(reopened.defaults.compaction, { basic: true, present: "value" in edit, defaultFraction: 0.5, ...("value" in edit ? { value: edit.value } : {}) });
    }
    const before = await load();
    const draft = await (await patch(before.text, { value: 0.6 })).json() as any;
    f.source.admin.reload = async () => { throw new Error("fixture refusal"); };
    const failed = await post({ operation: "save", text: draft.text, revision: before.revision });
    assert.equal(failed.status, 500);
    assert.deepEqual(await load(), before);
  } finally { await f.server.stop(); }
});
