import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { operatorFetch as fetch, operatorToken, fixture } from "./fixture.ts";

test("HTTP context inspection and typed patches retain guarded save/reload and stale-revision behavior", async () => {
  const f = fixture({ operator: true });
  const configPath = join(f.source.dataDir, "harness.yaml");
  const original = "# Synthetic fixture\nchannels: {general: {}}\n";
  writeFileSync(configPath, original);
  f.source.admin = { configPath, dataDir: f.source.dataDir, reload: async () => ({ applied: true, warnings: ["Existing reload warning"] }) };
  await f.server.start();
  try {
    const port = (f.server.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}/console2/api/v1/config`;
    const headers = { host: "console.test", "cf-access-jwt-assertion": operatorToken, "content-type": "application/json", "x-console-admin": "1" };
    const post = (body: unknown, extra = {}) => fetch(url, { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(body) });
    const loaded = await (await fetch(url, { headers })).json() as { revision: string };
    const inspect = await post({ operation: "inspect", text: original });
    const form = await inspect.json() as any;
    assert.deepEqual(form.contextDefaults, { threadBackfill: 50, channelBackfill: 0, dmBackfill: 20 });
    assert.deepEqual(form.defaults.context.values, {});
    assert.deepEqual(form.channels[0].context.values, {});
    const edits = [{ path: ["defaults", "context", "channelBackfill"], value: 0 }, { path: ["channels", "general", "context", "threadBackfill"], value: 0 }];
    const patch = { operation: "patch", text: original, edits };
    assert.equal((await post(patch, { "x-console-admin": "" })).status, 403);
    for (const value of ["0", -1, 0.5, null, true, [], {}]) {
      const invalid = await post({ ...patch, edits: [{ ...edits[0], value }] });
      assert.equal(invalid.status, 422);
      assert.match((await invalid.json() as { error: string }).error, /numeric nonnegative integer/);
    }
    const patched = await post(patch);
    assert.equal(patched.status, 200);
    const draft = await patched.json() as any;
    assert.equal(draft.defaults.context.values.channelBackfill, 0);
    assert.equal(draft.channels[0].context.values.threadBackfill, 0);
    assert.equal(readFileSync(configPath, "utf8"), original);
    const save = { operation: "save", text: draft.text, revision: loaded.revision };
    const saved = await post(save);
    assert.equal(saved.status, 200);
    const result = await saved.json() as { revision: string; warnings: string[]; applied: boolean };
    assert.equal(result.applied, true);
    assert.deepEqual(result.warnings, ["Existing reload warning"]);
    assert.equal(readFileSync(configPath, "utf8"), draft.text);
    assert.equal((await post(save)).status, 409);
    const reopened = await (await fetch(url, { headers })).json() as { revision: string; text: string };
    assert.equal(reopened.revision, result.revision);
    assert.equal(reopened.text, draft.text);
    const removed = await post({ operation: "patch", text: draft.text, edits: edits.map(({ path }) => ({ path, remove: true })) });
    const removedDraft = await removed.json() as any;
    assert.deepEqual(removedDraft.defaults.context.values, {});
    assert.deepEqual(removedDraft.channels[0].context.values, {});
    f.source.admin.reload = async () => { throw new Error("fixture reload refusal"); };
    const failed = await post({ operation: "save", text: removedDraft.text, revision: result.revision });
    assert.equal(failed.status, 500);
    assert.equal(readFileSync(configPath, "utf8"), draft.text);
  } finally { await f.server.stop(); }
});
