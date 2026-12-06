import assert from "node:assert/strict";
import { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixture } from "./fixture.ts";
import type { inspectOperatorConfig } from "../config/operator.ts";

// Separate fixtures keep each case below the real HTTP API's per-remote rate limit.
for (const scope of [["defaults"], ["channels", "general"], []]) {
  test(`HTTP interactive form ${scope.join(".") || "scope/alias"} rejects invalid patches without persistence`, async (t) => {
    const f = fixture();
    t.after(() => rmSync(f.source.dataDir, { recursive: true, force: true }));
    const configPath = join(f.source.dataDir, "harness.yaml");
    const original = "name: Synthetic\nchannels:\n  general:\n    description: Example\n";
    writeFileSync(configPath, original);
    f.source.admin = { configPath, dataDir: f.source.dataDir };
    await f.server.start();
    try {
      const port = (f.server.address() as { port: number }).port;
      const url = `http://127.0.0.1:${port}/console2/api/v1/config`;
      const headers = { host: "console.test", "content-type": "application/json", "x-console-admin": "1" };
      const post = (text: string, edits: unknown[]) => fetch(url, { method: "POST", headers, body: JSON.stringify({ operation: "patch", text, edits }) });
      const initial = await (await fetch(url, { headers })).json();
      if (scope.length) {
        const path = [...scope, "interactiveComponents", "enabled"];
        for (const value of [true, false]) {
          const response = await post(original, [{ path, value }]);
          assert.equal(response.status, 200);
          const patched = await response.json() as ReturnType<typeof inspectOperatorConfig>;
          const projection = scope[0] === "defaults" ? patched.defaults : patched.channels[0]!;
          assert.deepEqual(projection.interactiveComponents, { basic: true, present: true, enabled: value });
        }
        for (const value of ["false", "true", 0, 1, null, [], {}]) assert.equal((await post(original, [{ path, value }])).status, 422);
        assert.equal((await post(original, [{ path, remove: true, value: "false" }])).status, 422);
        assert.equal((await post(original, [{ path, remove: "true" }])).status, 400);
        assert.equal((await post(original, [{ path, create: true, value: true }])).status, 400);
      } else {
        for (const path of [["defaults", "interactiveComponents"], ["defaults", "interactiveComponents", "callback"], ["channels", "new", "interactiveComponents", "enabled"], ["channels", "general", "admin"]]) {
          assert.equal((await post(original, [{ path, value: true }])).status, 400);
        }
        const unsupported = "defaults:\n  interactiveComponents: &buttons\n    enabled: true\nchannels:\n  general:\n    interactiveComponents: *buttons\n";
        assert.equal((await post(unsupported, [{ path: ["channels", "general", "interactiveComponents", "enabled"], value: false }])).status, 422);
        assert.equal((await post(original, [{ path: ["defaults", "interactiveComponents", "enabled"], value: true }, { path: ["channels", "general", "interactiveComponents", "enabled"], value: "false" }])).status, 422);
      }
      assert.deepEqual(await (await fetch(url, { headers })).json(), initial);
      assert.equal(readFileSync(configPath, "utf8"), original);
      assert.ok(!readdirSync(f.source.dataDir).includes("config-backups"));
    } finally { await f.server.stop(); }
  });
}
