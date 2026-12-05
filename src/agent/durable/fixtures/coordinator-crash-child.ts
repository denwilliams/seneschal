import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Type } from "typebox";
import { awaitWithContext } from "@earendil-works/chord/context";
import { DurableChannelStore } from "../channel-store.ts";

const [root] = process.argv.slice(2);
if (!root) throw new Error("root required");
const faux = fauxProvider({ provider: "fixture", models: [{ id: "model" }], tokensPerSecond: 1_000_000 });
const models = createModels(); models.setProvider(faux.provider);
const store = await DurableChannelStore.open({
  storageDir: join(root, "store"), workspace: join(root, "workspace"), channelId: "C1", models,
  model: { provider: "fixture", modelId: "model" }, allowedModels: ["fixture/model"],
  tools: [{ name: "continue_in_thread", description: "Fixture handoff", parameters: Type.Object({}), replay: "unsafe",
    execute: async (_args, api, context) => {
      const transition = await store.intendThreadTransition({ id: api.callId, kind: "continue", sourceKey: "coordinator", userId: "U1", summary: "", prompt: "" });
      await store.completeThreadTransition(transition.id);
      process.send?.({ ready: true });
      // Crash while the source's tool call is still live: the native fork must not inherit/replay it.
      return awaitWithContext(new Promise<never>(() => {}), context);
    },
  }],
});
await store.recordTurnOrigin("coordinator", { sourceTs: "10.1", requestId: "original", userId: "U1", threadTs: "" });
await store.recordDelivery("original", "coordinator", { threadTs: "", state: "sent", ts: "old-channel-preview" });
faux.setResponses([fauxAssistantMessage(fauxToolCall("continue_in_thread", {}, { id: "handoff" }), { stopReason: "toolUse" })]);
await store.submit("coordinator", { requestId: "original", userId: "U1", content: "Original discussion", fingerprint: "original" });
setInterval(() => {}, 1000);
