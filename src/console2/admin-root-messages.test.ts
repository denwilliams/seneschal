import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { operatorFetch as fetch, operatorToken, fixture } from "./fixture.ts";

test("HTTP root-message edits retain operator guards, save/reopen, backups, revision conflicts and rollback", async (t) => {
  // Each request gets a fresh rate-limit window; the real limiter stays enabled.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const f = fixture({ operator: true });
  const configPath = join(f.source.dataDir, "harness.yaml");
  const original = "# Synthetic fixture\nchannels:\n  general: {}\n  off: {respondToRootMessages: false}\n  on: {respondToRootMessages: true}\n";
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
    const path = ["channels", "general", "respondToRootMessages"];
    const patch = (text: string, edit: object) => post({ operation: "patch", text, edits: [{ path, ...edit }] });
    const form = await (await post({ operation: "inspect", text: original })).json() as any;
    assert.deepEqual(form.channels.map((c: any) => c.respondToRootMessages), [{ basic: true }, { basic: true, value: false }, { basic: true, value: true }]);
    assert.equal((await post({ operation: "patch", text: original, edits: [{ path, value: true }] }, { "x-console-admin": "" })).status, 403);
    assert.equal((await post({ operation: "patch", text: original, edits: [{ path, value: true }] }, { origin: "https://untrusted.test" })).status, 403);
    for (const value of ["false", "true", 0, 1, null, [], {}]) {
      const invalid = await patch(original, { value });
      assert.equal(invalid.status, 422);
      assert.match((await invalid.json() as any).error, /requires a boolean/);
    }
    for (const path of [["defaults", "respondToRootMessages"], ["channels", "missing", "respondToRootMessages"], ["channels", "general", "respondToRootMessages", "nested"]]) {
      assert.equal((await post({ operation: "patch", text: original, edits: [{ path, value: true }] })).status, 400);
    }
    const noOp = await (await patch(original, { remove: true })).json() as any;
    assert.equal(noOp.text, original);
    for (const representation of ["'\u0024{ROOT_REPLY}'", "'false'", "[false]"]) {
      const text = `channels:\n  general:\n    respondToRootMessages: ${representation} # retained\n    description: Old\n`;
      assert.equal((await patch(text, { value: true })).status, 422);
      const sibling = await (await post({ operation: "patch", text, edits: [{ path: ["channels", "general", "description"], value: "New" }] })).json() as any;
      assert.equal(sibling.text, text.replace("description: Old", "description: New"));
    }
    assert.equal((await patch("channels:\n  general: &channel {respondToRootMessages: false}\n  other: *channel\n", { value: true })).status, 422);
    for (const edit of [{ value: true }, { value: false }, { remove: true }]) {
      const before = await load();
      const patched = await patch(before.text, edit);
      assert.equal(patched.status, 200);
      const draft = await patched.json() as any;
      assert.equal(readFileSync(configPath, "utf8"), before.text);
      const save = { operation: "save", text: draft.text, revision: before.revision };
      const saved = await post(save);
      assert.equal(saved.status, 200);
      const result = await saved.json() as any;
      assert.equal(readFileSync(result.backup, "utf8"), before.text);
      assert.deepEqual(result.warnings, ["Existing restart warning"]);
      assert.deepEqual(await load(), { text: draft.text, revision: result.revision });
      assert.equal((await post(save)).status, 409);
      const reopened = await (await post({ operation: "inspect", text: (await load()).text })).json() as any;
      assert.deepEqual(reopened.channels[0].respondToRootMessages, { basic: true, ...("value" in edit ? { value: edit.value } : {}) });
    }
    const before = await load();
    const draft = await (await patch(before.text, { value: true })).json() as any;
    f.source.admin.reload = async () => { throw new Error("fixture refusal"); };
    const failed = await post({ operation: "save", text: draft.text, revision: before.revision });
    assert.equal(failed.status, 500);
    assert.deepEqual(await load(), before);
  } finally { await f.server.stop(); }
});
