import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fixture } from "./fixture.ts";
import { buildWorkflows } from "./workflows.ts";
import { emptyFactoryRun } from "../factory/workflow/docs.ts";
import { nativeWorkflowFixtures } from "./native-workflow-fixtures.ts";

test("native workflow fixture stays identical to the real factory/custom read adapters", () => {
  const data = JSON.parse(readFileSync(new URL("../../apps/apple/Packages/SeneschalCore/Tests/SeneschalCoreTests/Fixtures/workflows.json", import.meta.url), "utf8"));
  assert.deepEqual(data, nativeWorkflowFixtures());
  assert.ok(data.runs.some((r: { status: string }) => r.status === "running"));
  assert.ok(!JSON.stringify(data).includes("Not exposed in the read API"));
  assert.ok(!JSON.stringify(data).includes("Synthetic instruction, not exposed"));
});

test("workflow read health distinguishes closed runtime, partial failure, total failure and empty success without leaking errors", async () => {
  const f = fixture();
  const channel = f.source.channels()[0]!;
  const runtime = f.source.runtime(channel.id)!;
  const failed = async () => { throw new Error("sensitive store diagnostic"); };
  const closed = await buildWorkflows({ ...f.source, runtime: () => undefined }, channel);
  assert.equal(closed.availability, "unavailable"); assert.deepEqual(closed.problems, ["runtime_closed"]);
  Object.assign(runtime.store, { listTaskWorkflows: failed });
  const partial = await buildWorkflows(f.source, channel);
  assert.equal(partial.availability, "partial"); assert.deepEqual(partial.problems, ["task_read_failed"]);
  assert.ok(partial.runs.length > 0, "task failure does not hide factory work");
  Object.assign(runtime.store, { listFactoryRuns: failed });
  const unavailable = await buildWorkflows(f.source, channel);
  assert.equal(unavailable.availability, "unavailable"); assert.equal(unavailable.problems?.length, 2);
  assert.ok(!JSON.stringify(unavailable).includes("sensitive"));
  Object.assign(runtime.store, { listFactoryRuns: async () => [], listTaskWorkflows: async () => [] });
  const empty = await buildWorkflows(f.source, channel);
  assert.equal(empty.availability, "available"); assert.deepEqual(empty.runs, []); assert.deepEqual(empty.problems, []);
});

test("the combined index stays bounded and discloses possibly omitted history even when custom reads fail", async () => {
  const f = fixture(); const channel = f.source.channels()[0]!; const runtime = f.source.runtime(channel.id)!;
  Object.assign(runtime.store, { listFactoryRuns: async () => Array.from({ length: 20 }, (_, i) => emptyFactoryRun(`f${i}`)),
    listTaskWorkflows: async () => { throw new Error("read failed"); } });
  const page = await buildWorkflows(f.source, channel);
  assert.equal(page.runs.length, 20); assert.deepEqual(page.history, { limit: 20, mayHaveMore: true });
  const taskFixtures = nativeWorkflowFixtures().runs.filter(r => r.kind === "task");
  assert.equal(taskFixtures.length, 3);
});
