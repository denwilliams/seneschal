import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScheduleStore, ScheduleError, type CreateScheduleInput } from "./schedules.ts";
import { createScheduleTools } from "./schedule-tools.ts";
import { createHeartbeatTools } from "./heartbeat-tools.ts";
import { Scheduler } from "../slack/scheduler.ts";

const limits = { maxPerChannel: 10, minIntervalMinutes: 5, defaultTimezone: "UTC" };
const base = { channelId: "C1", createdBy: "U1", prompt: "Standalone execution instructions", cron: "0 8 * * *" };
const invalid = [undefined, null, 42, "", "   ", "a\nb", "a\rb", "a\u2028b", "a\u2029b", "a\tb", "a\0b", "Title\n", "😀".repeat(81)];
function fixture(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), "schedule-title-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, store: new ScheduleStore(dir) };
}

test("titles are explicitly required, bounded by Unicode code points, trimmed and editable independently", (t) => {
  const { dir, store } = fixture(t);
  for (const title of invalid) {
    assert.throws(() => store.create({ ...base, title } as CreateScheduleInput, limits), ScheduleError);
    assert.deepEqual(store.list("C1"), []);
  }
  const task = store.create({ ...base, title: "  " + "😀".repeat(80) + "  " }, limits);
  assert.equal(task.title, "😀".repeat(80));
  const file = join(dir, "channels/C1/schedules.json");
  const saved = readFileSync(file, "utf8");
  for (const title of invalid.filter((v) => v !== undefined)) {
    assert.throws(() => store.update("C1", task.id, { title: title as string }, limits), ScheduleError);
    assert.equal(readFileSync(file, "utf8"), saved);
  }
  const edited = store.update("C1", task.id, { title: " Meaningful title " }, limits)!;
  assert.deepEqual(edited, { ...task, title: "Meaningful title" });
  const unrelated = store.update("C1", task.id, { prompt: "Different instructions", quiet: true }, limits)!;
  assert.deepEqual(unrelated, { ...edited, prompt: "Different instructions", quiet: true });
  assert.deepEqual(new ScheduleStore(dir).list("C1"), [unrelated]);
});

test("legacy migration persists once, preserves all other fields and handles multiline/long/Unicode/blank prompts", (t) => {
  const { dir, store } = fixture(t);
  const prompts = [" First\r\n  second\tthird ", "😀".repeat(79) + "xy", "界".repeat(80), " \n\t ", "a\0b"];
  const titles = ["First second third", "😀".repeat(79) + "…", "界".repeat(80), "Scheduled job", "a b"];
  const original = prompts.map((prompt, i) => ({ ...base, id: `legacy-${i}`, prompt,
    createdAt: "2026-01-01T00:00:00Z", timezone: "Asia/Kathmandu", quiet: i === 1,
    runIfMissed: i === 2, runCount: i, lastRun: "2026-01-02T08:00:00Z", lastError: "old error",
    ...(i === 3 ? { cron: undefined, runAt: "2099-01-01T00:00:00Z", thread: { threadKey: "old", threadTs: "123.4" } } : {}),
    ...(i === 4 ? { cron: undefined, heartbeat: true, intervalMinutes: 15, nextHeartbeatAt: "2099-01-01T00:00:00Z", enabled: false, quiet: true } : {}),
  }));
  const file = join(dir, "channels/C1/schedules.json");
  mkdirSync(join(dir, "channels/C1"), { recursive: true });
  writeFileSync(file, JSON.stringify({ tasks: original }));
  const migrated = store.list("C1");
  assert.deepEqual(migrated, JSON.parse(JSON.stringify(original.map((task, i) => ({ ...task, title: titles[i] })))));
  const saved = readFileSync(file, "utf8");
  assert.deepEqual(JSON.parse(saved).tasks, migrated);
  assert.deepEqual(new ScheduleStore(dir).list("C1"), migrated);
  assert.equal(readFileSync(file, "utf8"), saved, "repeat migration does not rewrite the file");
  const promptEdited = store.update("C1", migrated[0]!.id, { prompt: "Changed instructions" }, limits)!;
  assert.equal(promptEdited.title, titles[0]);
  assert.equal(new ScheduleStore(dir).list("C1")[0]!.title, titles[0], "a migrated title is not regenerated after a prompt edit");
  const edited = store.update("C1", migrated[0]!.id, { prompt: "New prompt", title: "Operator title" }, limits)!;
  assert.equal(new ScheduleStore(dir).list("C1")[0]!.title, "Operator title");
  assert.deepEqual(edited, { ...migrated[0], title: "Operator title", prompt: "New prompt" });
});

test("failed migration writes propagate without hiding legacy jobs", (t) => {
  const { dir, store } = fixture(t);
  const file = join(dir, "channels/C1/schedules.json");
  mkdirSync(file + ".tmp", { recursive: true });
  const original = JSON.stringify({ tasks: [{ ...base, id: "legacy" }] });
  writeFileSync(file, original);
  assert.throws(() => store.list("C1"));
  assert.equal(readFileSync(file, "utf8"), original);
});

test("scheduler startup migrates without running, duplicating or retiming jobs", async (t) => {
  const { dir, store } = fixture(t);
  const task = store.create({ ...base, title: "Legacy" }, limits);
  const file = join(dir, "channels/C1/schedules.json");
  const { title: _title, ...legacy } = task;
  writeFileSync(file, JSON.stringify({ tasks: [legacy] }));
  let fired = 0;
  const scheduler = new Scheduler(dir, limits, async () => { fired++; return { status: "completed" }; });
  t.after(() => scheduler.stop());
  scheduler.start();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(fired, 0);
  assert.deepEqual(scheduler.list("C1"), [{ ...legacy, title: base.prompt }]);
  assert.equal((scheduler as any).jobs.size, 1);
});

test("schedule tools require and return a title, inspect it, edit only it, and preserve it on unrelated edits", async (t) => {
  const { dir } = fixture(t);
  const scheduler = new Scheduler(dir, limits, async () => ({ status: "completed" }));
  t.after(() => scheduler.stop());
  const [create, list, update] = createScheduleTools({ service: scheduler, channelId: "C1", currentUserId: () => "U1", defaultTimezone: "UTC" }) as any[];
  assert.ok(create.parameters.required.includes("title"));
  for (const title of invalid) await assert.rejects(() => create.execute("c", { ...base, title }), /single-line title/);
  const result = await create.execute("c", { ...base, title: "  Backup summary  " });
  assert.equal(result.details.title, "Backup summary");
  assert.match((await list.execute("l", {})).content[0].text, /Backup summary/);
  const id = result.details.id;
  for (const title of invalid.filter((v) => v !== undefined)) await assert.rejects(() => update.execute("u", { id, title }), /single-line title/);
  const before = scheduler.list("C1")[0]!;
  const edited = await update.execute("u", { id, title: "Nightly backup report" });
  assert.equal(edited.details.title, "Nightly backup report");
  assert.deepEqual(scheduler.list("C1"), [{ ...before, title: "Nightly backup report" }]);
  const unrelated = await update.execute("u", { id, quiet: true });
  assert.equal(unrelated.details.title, "Nightly backup report");
});

test("heartbeat creation also requires a title; title-only edits preserve prompt and next interval", async (t) => {
  const { dir } = fixture(t);
  const scheduler = new Scheduler(dir, limits, async () => ({ status: "completed" }));
  t.after(() => scheduler.stop());
  const [read, update] = createHeartbeatTools({ service: scheduler, channelId: "C1", currentUserId: () => "U1", defaultTimezone: "UTC" }) as any[];
  for (const title of invalid) await assert.rejects(() => update.execute("u", { title, interval_minutes: 15 }), /single-line title/);
  await update.execute("u", { title: "Quiet monitoring", interval_minutes: 15 });
  const before = scheduler.list("C1")[0]!;
  await update.execute("u", { title: "Backup watch" });
  assert.deepEqual(scheduler.list("C1"), [{ ...before, title: "Backup watch" }]);
  await update.execute("u", { enabled: false });
  assert.equal((await read.execute("r", {})).details.title, "Backup watch");
  await assert.rejects(() => update.execute("u", { title: "bad\nline" }), /single-line title/);
});
