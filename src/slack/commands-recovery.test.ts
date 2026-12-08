import { test } from "node:test";
import assert from "node:assert/strict";
import { recoveryTarget, type BlockedRecovery } from "../agent/durable/channel-store.ts";
import { runCommand, type CommandContext } from "./commands.ts";

const modelHold: BlockedRecovery = {
  threadKey: "111.22", conversationId: 2 as never, since: 1000, isolated: true, kind: "checkpoint-model",
  reason: "Pinned checkpoint (pi.generation: Model is not allowed: fixture/retired)", requestIds: ["synthetic-request"],
};
const otherHold: BlockedRecovery = {
  threadKey: "333.44", conversationId: 3 as never, since: 2000, isolated: true, kind: "conversation-model",
  reason: "Interrupted conversation model: Unknown model: fixture/gone",
};

function fixture() {
  const holds = [modelHold, otherHold];
  const decisions: (string | undefined)[][] = [];
  const store = {
    blocked: async () => holds.slice(),
    discardInterrupted: async (target?: string) => {
      decisions.push(["discard", target]);
      const selected = holds.findIndex((hold) => recoveryTarget(hold) === target);
      if (selected < 0) return 0;
      holds.splice(selected, 1);
      return 1;
    },
  };
  const ctx = {
    withRuntime: async (fn: (runtime: { store: typeof store }) => unknown) => fn({ store }),
    recover: async (target?: string) => {
      decisions.push(["retry", target]);
      return { resumed: true, blocked: holds.slice(), recovered: [], abandoned: [] };
    },
  } as unknown as CommandContext;
  return { ctx, decisions };
}

test("recovery shows scoped holds and never discards on a bare or unknown target", async () => {
  const { ctx, decisions } = fixture();
  const list = await runCommand("!recovery", ctx);
  assert.match(list, /Other conversations can continue/);
  assert.match(list, /111\.22.*1 pending request.*Pinned checkpoint/);
  assert.match(list, /333\.44.*Interrupted conversation model/);
  assert.ok(list.includes(recoveryTarget(modelHold)));
  assert.match(await runCommand("!recovery discard", ctx), /Usage:/);
  assert.match(await runCommand("!recovery discard hold-unknown", ctx), /not found/);
  assert.deepEqual(decisions, []);
});

test("the Slack retry and discard commands pass the exact hold through", async () => {
  const { ctx, decisions } = fixture();
  const target = recoveryTarget(modelHold);
  assert.match(await runCommand(`!recovery retry ${target}`, ctx), /2 recovery hold/);
  assert.match(await runCommand(`!recovery discard ${target}`, ctx), /Discarded 1 held conversation.*1 recovery hold/);
  assert.deepEqual(decisions, [["retry", target], ["discard", target], ["retry", undefined]]);
});
