import { test } from "node:test";
import assert from "node:assert/strict";
import { createThreadTools } from "./thread-tools.ts";
import { createPermissionTools } from "./permission-tools.ts";

test("thread tools bind channel-local conversation and speaker identity, not model-supplied routing", async () => {
  const calls: unknown[] = []; let speaker = "U1";
  const tools = createThreadTools({ currentThreadTs: () => "", transition: async (input) => { calls.push(input); return { rootTs: "10.1" }; } }, "coordinator", () => speaker);
  const spawn = tools.find((tool) => tool.name === "spawn_thread")!;
  await spawn.execute("call-one", { summary: "  Separate task  ", prompt: "  Independent prompt  ", sourceKey: "foreign", userId: "FOREIGN" } as never, undefined, undefined, {} as never);
  speaker = "U2";
  await tools.find((tool) => tool.name === "continue_in_thread")!.execute("call-two", {} as never, undefined, undefined, {} as never);
  assert.deepEqual(calls, [
    { id: "call-one", kind: "spawn", sourceKey: "coordinator", userId: "U1", summary: "Separate task", prompt: "Independent prompt" },
    { id: "call-two", kind: "continue", sourceKey: "coordinator", userId: "U2", summary: "", prompt: "" },
  ]);
  await assert.rejects(spawn.execute("empty", { summary: " ", prompt: "prompt" } as never, undefined, undefined, {} as never), /required/);
});

test("concurrent permission requests carry their own speaker and mutable thread route rather than channel-global pending state", async () => {
  const requests: unknown[] = [];
  const service = { grantable: () => ["web" as const], active: () => [], request: async (input: unknown) => { requests.push(input); } };
  let route = "";
  const a = createPermissionTools({ service, channelId: "C1", requestable: ["web"], currentTurn: () => ({ userId: "U1", threadKey: "coordinator", threadTs: route }) });
  const b = createPermissionTools({ service, channelId: "C1", requestable: ["web"], currentTurn: () => ({ userId: "U2", threadKey: "20.1", threadTs: "20.1" }) });
  route = "10.1";
  await Promise.all([a, b].map((tools) => tools.find((tool) => tool.name === "request_access")!.execute("request", { capability: "web", reason: "Read public reference" }, undefined, undefined, {} as never)));
  assert.deepEqual(requests, [
    { channelId: "C1", capability: "web", reason: "Read public reference", userId: "U1", threadKey: "coordinator", threadTs: "10.1" },
    { channelId: "C1", capability: "web", reason: "Read public reference", userId: "U2", threadKey: "20.1", threadTs: "20.1" },
  ]);
});
