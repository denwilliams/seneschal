import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScheduleStore } from "../agent/schedules.ts";
import { runCommand, type CommandContext } from "./commands.ts";

test("!schedules inspects escaped titles separately from prompts within its channel", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "schedule-command-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const store = new ScheduleStore(dataDir);
  const limits = { maxPerChannel: 5, minIntervalMinutes: 5, defaultTimezone: "UTC" };
  store.create({ channelId: "C1", createdBy: "U1", title: "Digest & <@U123>", prompt: "Standalone instructions", cron: "0 8 * * *" }, limits);
  store.create({ channelId: "C2", createdBy: "U1", title: "Other channel title", prompt: "Foreign prompt", cron: "0 8 * * *" }, limits);
  const ctx = { dataDir, channel: { ref: { id: "C1" }, schedulesEnabled: true } } as CommandContext;
  const text = await runCommand("!schedules", ctx);
  assert.match(text, /Digest &amp; &lt;@U123&gt;/);
  assert.match(text, /Prompt: Standalone instructions/);
  assert.ok(!text.includes("Other channel title"));
  assert.ok(!text.includes("Foreign prompt"));
  ctx.channel.schedulesEnabled = false;
  assert.match(await runCommand("!schedules", ctx), /disabled/);
});
