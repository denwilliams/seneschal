/** Offline built-code startup check: npm run build && node scripts/smoke-durable.mjs */
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { Agent } from "@earendil-works/pi-agent-core";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
// Link the built startup graph too: a declaration-only export must not pass just because tsc accepts it.
import "../dist/agent/session.js";
import "../dist/slack/app.js";
import "../dist/factory/workflow/task.js";
import { DurableChannelStore } from "../dist/agent/durable/channel-store.js";

assert.equal(typeof Agent, "function");
assert.equal(typeof ModelRuntime, "function");
const root = await mkdtemp(join(tmpdir(), "durable-built-smoke-"));
const workspace = join(root, "workspace"); await mkdir(workspace);
const faux = fauxProvider({ provider: "fixture", models: [{ id: "model" }], tokensPerSecond: 1_000_000 });
const models = createModels(); models.setProvider(faux.provider);
let calls = 0;
const options = {
  storageDir: join(root, "store"), workspace, channelId: "C1", models,
  model: { provider: "fixture", modelId: "model" }, allowedModels: ["fixture/model"],
  tools: [{ name: "synthetic", description: "No external effects", parameters: Type.Object({}), execute: async () => {
    calls++; return { output: [{ type: "text", text: "synthetic result" }] };
  } }],
};
let store, watch;
try {
  store = await DurableChannelStore.open(options);
  assert.equal((await store.inspect()).scheduling, "paused");
  await store.updateState({ op: "set", path: "/smoke", value: true, by: { source: "operator" } });
  await store.openRun("thread");
  watch = await store.watch("thread");
  const events = [];
  watch.start(async (batch) => { events.push(...batch.map((event) => event.type)); });
  faux.setResponses([fauxAssistantMessage(fauxToolCall("synthetic", {}), { stopReason: "toolUse" }), fauxAssistantMessage("built runtime ready")]);
  const request = { requestId: "built-smoke", content: "exercise synthetic tool", userId: "U1" };
  assert.equal((await store.wait(await store.submit("thread", request))).text, "built runtime ready");
  await store.waitForIdle();
  // Watch callbacks are asynchronous; stopping after a microtask drain keeps this smoke deterministic.
  for (let i = 0; i < 100 && !events.includes("tool_execution_end"); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(events.includes("tool_execution_start")); assert.ok(events.includes("tool_execution_end"));
  await watch.stop(); watch = undefined;
  await store.close(); store = await DurableChannelStore.open(options);
  assert.equal((await store.stateSnapshot()).value.smoke, true);
  assert.equal((await store.wait(await store.submit("thread", request))).text, "built runtime ready");
  assert.equal(calls, 1); assert.equal(faux.state.callCount, 2);
  console.log("Built startup imports, events, tool execution and SQLite reopen: OK (offline)");
} finally {
  await watch?.stop(); await store?.close(); await rm(root, { recursive: true, force: true });
}
