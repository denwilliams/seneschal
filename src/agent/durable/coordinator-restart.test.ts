import { test } from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import type { WebClient } from "@slack/web-api";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { DurableChannelStore } from "./channel-store.ts";
import { deliverRecoveredRequest } from "../../slack/delivery.ts";

test("SIGKILL during continuation preserves routing and context without copying the live tool or running it twice", { timeout: 20000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "coordinator-crash-")); await mkdir(join(root, "workspace"));
  const child = fork(fileURLToPath(new URL("./fixtures/coordinator-crash-child.ts", import.meta.url)), [root], {
    execArgv: ["--experimental-strip-types"], stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await rm(root, { recursive: true, force: true }); });
  await once(child, "message"); child.kill("SIGKILL"); await once(child, "exit");
  const faux = fauxProvider({ provider: "fixture", models: [{ id: "model" }], tokensPerSecond: 1_000_000 });
  const models = createModels(); models.setProvider(faux.provider); let effects = 0;
  const store = await DurableChannelStore.open({
    storageDir: join(root, "store"), workspace: join(root, "workspace"), channelId: "C1", models,
    model: { provider: "fixture", modelId: "model" }, allowedModels: ["fixture/model"],
    tools: [{ name: "continue_in_thread", description: "Fixture handoff", parameters: Type.Object({}), replay: "unsafe",
      execute: async () => { effects++; return { output: [{ type: "text", text: "Must not replay" }] }; } }],
  });
  try {
    assert.equal((await store.inspect()).scheduling, "paused");
    const live = await store.liveRoutes(); assert.equal(live.length, 1); assert.equal(live[0]!.route.threadKey, "coordinator");
    assert.equal(await store.threadDestination("coordinator"), "10.1");
    const nextKey = await store.incomingThreadKey("20.1"); assert.notEqual(nextKey, "coordinator");
    assert.doesNotMatch(JSON.stringify((await store.transcript(nextKey)).messages), /Original discussion/);
    faux.setResponses([async (context) => { assert.match(JSON.stringify(context.messages), /Original discussion/); return fauxAssistantMessage("Recovered answer"); }]);
    await store.resume();
    const posts: any[] = [];
    const client = { chat: { postMessage: async (args: any) => { posts.push(args); return { ts: "30.1" }; }, update: async () => { throw new Error("Must not touch the old channel preview"); } },
      conversations: { replies: async () => ({ messages: [] }), history: async () => ({ messages: [] }) } } as unknown as WebClient;
    const delivery = { store, client, channel: "C1", conversationId: live[0]!.conversationId, threadKey: "coordinator", threadTs: "", requestId: "original" };
    await deliverRecoveredRequest(delivery); await deliverRecoveredRequest(delivery);
    assert.equal(posts.length, 1); assert.equal(posts[0].thread_ts, "10.1"); assert.match(posts[0].text, /Recovered answer/);
    const replay = await store.submit("coordinator", { requestId: "original", userId: "U1", content: "Original discussion", fingerprint: "original" });
    await store.wait(replay);
    assert.equal(effects, 0); assert.equal(faux.state.callCount, 1);
    assert.equal(await store.incomingThreadKey("10.2", "10.1"), "coordinator");
    assert.equal((await store.listThreads()).length, 2, "one source worker and one idle coordinator, never a duplicate live worker");
  } finally { await store.close(); }
});
