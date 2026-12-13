import { test } from "node:test";
import assert from "node:assert/strict";
import { authorizedSource, configRevision } from "./authorization.ts";
import { buildTree } from "./tree.ts";
import type { Console2Source } from "./source.ts";

/** A source with many channels and a long task history, whose configuration counts how often it is serialised. */
function large(channels = 20, tasks = 5_000) {
  const counted = { serialised: 0 };
  const make = (name = "harness") => {
    const config: Record<string, unknown> = { name, webConsole: { companion: { users: { "member@example.test": "UMEMBER" } } }, channels: {} };
    for (let i = 0; i < channels; i++) (config.channels as Record<string, unknown>)[`C${1000 + i}ABCDEF`] = { systemPrompt: "x".repeat(2_000), tools: Array.from({ length: 30 }, (_, n) => `tool-${n}`) };
    Object.defineProperty(config, "toJSON", { enumerable: false, value() { counted.serialised++; return { ...this }; } });
    return config;
  };
  let config = make();
  const records = Object.keys(config.channels as object).map((id) => ({ id, name: id.toLowerCase(), isDm: false, firstSeen: "2026-01-01", lastSeen: "2026-12-01" }));
  const history = Array.from({ length: tasks }, (_, i) => ({ id: `t${i}`, channelId: records[i % channels]!.id, status: "done", updatedAt: "2026-12-01T00:00:00Z" }));
  const source = {
    baseUrl: "http://console.test/", dataDir: "/nonexistent", config: () => config, tasks: { all: () => history.map((task) => ({ ...task })) },
    channels: () => records, resolve: () => undefined, runtime: () => undefined, channelAccess: { canRead: async () => true },
  } as unknown as Console2Source;
  return { source, counted, records, reload: (name: string) => { config = make(name); } };
}

test("a tree read with a long task history serialises the configuration once, not once per task", async () => {
  const { source, counted, records } = large();
  const scoped = await authorizedSource(source, { email: "member@example.test" } as never);
  const began = performance.now();
  const tree = await buildTree(scoped);
  const took = performance.now() - began;
  assert.equal(tree.channels.length, records.length);
  assert.equal(counted.serialised, 1, "one fingerprint per configuration object");
  // Before this was fixed the same read took about 475 ms here. The bound is loose so a slow machine does not fail it.
  assert.ok(took < 200, `tree took ${Math.round(took)} ms`);
});

test("a changed mapping withdraws what a request may see at once", async () => {
  const { source, records } = large(3, 10);
  const id = records[0]!.id;
  const first = await authorizedSource(source, { email: "member@example.test" } as never);
  assert.equal(first.visibleChannel!(id), true);
  // The speaker's mapping changed in place: denied at once, without waiting for a reload.
  (source.config().webConsole!.companion!.users as Record<string, string>)["member@example.test"] = "UOTHER";
  assert.equal(first.visibleChannel!(id), false);
  assert.deepEqual(first.channels(), []);

});

test("a reload withdraws a snapshot only when the configuration actually changed", async () => {
  const { source, records, reload } = large(3, 10);
  const id = records[0]!.id;
  const second = await authorizedSource(source, { email: "member@example.test" } as never);
  assert.equal(second.visibleChannel!(id), true);
  const before = configRevision(source.config());
  // A reload replaces the object. The same content keeps the snapshot, as before; different content withdraws it.
  reload("harness");
  assert.equal(configRevision(source.config()), before);
  assert.equal(second.visibleChannel!(id), true);
  reload("renamed");
  assert.notEqual(configRevision(source.config()), before);
  assert.equal(second.visibleChannel!(id), false);
});
