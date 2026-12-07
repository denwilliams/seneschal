import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { gzipSync } from "node:zlib";
import { once } from "node:events";

const root = new URL("../../", import.meta.url);
const require = createRequire(import.meta.url);
const sdkEntry = import.meta.resolve("@earendil-works/pi-coding-agent");
const sdkRequire = createRequire(sdkEntry);

// Advisory floors from issues #267 and #45. Check every copy, not just the hoisted package:
// the SDK and Wrangler pin different Undici majors. This supplements, not replaces, npm audit.
const floors: Record<string, string> = {
  "body-parser": "2.4.0",
  "fast-uri": "3.1.9",
  "ip-address": "10.7.4",
  "minimatch": "11.0.9",
  "cross-spawn": "7.1.1",
  "ws": "8.23.0",
  "qs": "6.16.1",
  "zod": "4.6.6",
};

function atLeast(version: string, floor: string): boolean {
  const actual = version.split(".").map(Number);
  const minimum = floor.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (actual[i] !== minimum[i]) return actual[i]! > minimum[i]!;
  }
  return true;
}

for (const file of ["package-lock.json", "scripts/wrangler/package-lock.json"]) {
  test(`${file} has no copies below the confirmed advisory fixes`, () => {
    const lock = JSON.parse(readFileSync(new URL(file, root), "utf8")) as {
      packages: Record<string, { version?: string }>;
    };
    let checked = 0;
    for (const [path, entry] of Object.entries(lock.packages)) {
      const name = path.split("node_modules/").at(-1)!;
      let floor = floors[name];
      if (name === "undici") floor = entry.version?.startsWith("7.") ? "7.30.1" : "8.12.2";
      if (!floor) continue;
      assert.ok(entry.version && atLeast(entry.version, floor), `${path}: ${entry.version} must be >= ${floor}`);
      checked++;
    }
    assert.ok(checked > 0, "the lockfile must contain the affected dependencies");
  });
}

test("the SDK's upgraded minimatch preserves model scopes and package globs", async () => {
  // Exercise the real SDK consumer, not just its resolved package version.
  const { resolveModelScopeFromModels } = await import(new URL("core/model-resolver.js", sdkEntry).href);
  const models = [
    { provider: "anthropic", id: "claude-sonnet" },
    { provider: "anthropic", id: "claude-opus" },
    { provider: "openai", id: "gpt-5" },
  ];
  const { scopedModels, diagnostics } = resolveModelScopeFromModels(["ANTHROPIC/claude-*:high", "gpt-?"], models);
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(scopedModels.map((entry: { model: unknown }) => entry.model), models);
  assert.deepEqual(scopedModels.map((entry: { thinkingLevel?: string }) => entry.thinkingLevel), ["high", "high", undefined]);

  const { minimatch } = sdkRequire("minimatch");
  assert.equal(minimatch("extensions/nested/tool.ts", "extensions/**/*.ts"), true);
  assert.equal(minimatch("extensions/tool.js", "extensions/*.{ts,js}"), true);
  assert.equal(minimatch("extensions/tool.txt", "extensions/*.{ts,js}"), false);
});

for (const [name, load] of [["harness", require], ["Pi SDK", sdkRequire]] as const) {
  test(`${name}'s patched Undici fetch still decodes compressed JSON`, async (t) => {
    const { Agent, fetch } = load("undici");
    const payload = gzipSync(JSON.stringify({ ok: true }));
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
      response.end(payload);
    });
    const dispatcher = new Agent({ allowH2: false });
    t.after(async () => {
      await dispatcher.close();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const response = await fetch(`http://127.0.0.1:${address.port}/`, { dispatcher });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
  });
}


test("the SDK's cross-spawn preserves argument boundaries, environment and failure status", () => {
  const spawn = sdkRequire("cross-spawn");
  const args = ["space separated", "quote\" and 'quote", "$(not-a-shell)", "café"];
  const result = spawn.sync(process.execPath, ["-e", "console.log(JSON.stringify({args: process.argv.slice(1), value: process.env.SPAWN_FIXTURE})); process.exitCode = 7", ...args], {
    encoding: "utf8", env: { ...process.env, SPAWN_FIXTURE: "fixture value" },
  });
  assert.ok(result.error == null, String(result.error));
  assert.equal(result.status, 7);
  assert.deepEqual(JSON.parse(result.stdout), { args, value: "fixture value" });
  assert.equal(spawn.sync("seneschal-nonexistent-fixture-command", []).error?.code, "ENOENT");
});

test("Google GenAI's patched ws exchanges compressed frames over a local connection", async (t) => {
  const genaiRequire = createRequire(import.meta.resolve("@google/genai"));
  const { WebSocket, WebSocketServer } = genaiRequire("ws");
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, perMessageDeflate: true });
  t.after(() => {
    for (const client of server.clients) client.terminate();
    server.close();
  });
  server.on("connection", (socket: { on: Function; send: Function }) => socket.on("message", (data: Buffer) => socket.send(data)));
  await once(server, "listening");
  const client = new WebSocket(`ws://127.0.0.1:${server.address().port}`, { perMessageDeflate: true });
  t.after(() => client.terminate());
  await once(client, "open");
  assert.match(client.extensions, /permessage-deflate/);
  const received = once(client, "message");
  const message = JSON.stringify({ text: "fixture message ".repeat(500) });
  client.send(message);
  assert.equal((await received)[0].toString(), message);
});

test("the sandbox image installs its audited CLI lockfile rather than resolving inline pins", () => {
  const manifest = JSON.parse(readFileSync(new URL("scripts/sandbox-clis/package.json", root), "utf8"));
  const lock = JSON.parse(readFileSync(new URL("scripts/sandbox-clis/package-lock.json", root), "utf8"));
  assert.deepEqual(lock.packages[""].dependencies, manifest.dependencies);
  assert.deepEqual(manifest.overrides, { "camoufox-js": { "adm-zip": "0.6.1" } });
  let checked = 0;
  for (const [path, entry] of Object.entries(lock.packages) as [string, { version?: string; integrity?: string }][]) {
    if (path.endsWith("node_modules/adm-zip")) {
      assert.ok(entry.version && atLeast(entry.version, "0.6.1"), `${path} must clear all five high ZIP advisories`);
      checked++;
    }
    if (path) assert.match(entry.integrity ?? "", /^sha512-/, `${path} must have an integrity hash`);
  }
  assert.ok(checked > 0);
  const dockerfile = readFileSync(new URL("Dockerfile.sandbox", root), "utf8");
  assert.match(dockerfile, /COPY scripts\/sandbox-clis\/package\.json scripts\/sandbox-clis\/package-lock\.json \.\//);
  const stage = dockerfile.split("AS sandbox-clis")[1]!.split("FROM debian")[0]!;
  assert.match(stage, /npm ci --omit=dev --ignore-scripts --no-audit --no-fund/);
  assert.doesNotMatch(stage, /npm install/);
  assert.match(stage, /npm_config_build_from_source=true npm_config_nodedir=\/usr\/local npm rebuild better-sqlite3/);
});
