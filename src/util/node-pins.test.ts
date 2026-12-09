import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";

const root = new URL("../../", import.meta.url);
const read = (file: string) => readFileSync(new URL(file, root), "utf8");
const pin = read(".node-version").trim();

test("the CI pin is an exact patched Node 24 release and all Docker Node stages use it", () => {
  assert.match(pin, /^24\.\d+\.\d+$/, "use an exact Node 24 version, not a floating tag or range");
  const minor = Number(pin.split(".")[1]);
  assert.ok(minor >= 24, `Node ${pin} is below the 24.24.0 security baseline for issue #70`);
  for (const file of ["Dockerfile.harness", "Dockerfile.sandbox"]) {
    assert.deepEqual([...read(file).matchAll(/^ARG\s+NODE_VERSION=(\S+)$/gm)].map((m) => m[1]), [pin], file);
    const bases = [...read(file).matchAll(/^FROM\s+(?:--platform=\S+\s+)?(?:docker\.io\/library\/)?node:(\S+)/gim)];
    assert.ok(bases.length > 0, `${file} must have a Node base stage`);
    for (const [, tag] of bases) assert.equal(tag, "${NODE_VERSION}-bookworm-slim", file);
  }
});

test("all Actions setup-node steps use the same exact pin as Docker", () => {
  const dir = ".github/workflows/";
  let checked = 0;
  for (const file of readdirSync(new URL(dir, root)).filter((file) => /\.ya?ml$/.test(file))) {
    const workflow = parse(read(dir + file)) as {
      jobs: Record<string, { steps?: { uses?: string; with?: Record<string, unknown> }[] }>;
    };
    for (const [job, { steps = [] }] of Object.entries(workflow.jobs)) {
      for (const step of steps) {
        if (!step.uses?.startsWith("actions/setup-node@")) continue;
        const location = `${file}, ${job}`;
        assert.equal(step.with?.["node-version-file"], ".node-version", location);
        assert.equal(step.with?.["node-version"], undefined, `${location}: do not override .node-version`);
        checked++;
      }
    }
  }
  assert.ok(checked > 0, "expected to check Actions setup-node steps");
});
