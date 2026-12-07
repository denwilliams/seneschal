import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { Type } from "typebox";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { DurableChannelStore } from "./channel-store.ts";
import { makeJobTask } from "../../jobs/task.ts";
import { migrateWorkspacePaths } from "../../workspace/migrate-paths.ts";

test("a real 1.3 SQLite store migrates, preserves state and receipts, and never replays its interrupted unsafe tool", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "durable-upgrade-"));
  const workspace = join(root, "channels/C1/workspace"), storageDir = join(root, "channels/C1/durable");
  await mkdir(workspace, { recursive: true }); await mkdir(storageDir);
  const path = join(storageDir, "conversations.sqlite");
  const old = new DatabaseSync(path);
  const sql = await readFile(new URL("./fixtures/pi-durable-1.3.0.sql", import.meta.url), "utf8");
  old.exec(sql.replaceAll("__WORKSPACE__", workspace));
  assert.equal(old.prepare("SELECT version FROM durable_schema").get()!.version, 1);
  old.close();
  const faux = fauxProvider({ provider: "fixture", models: [{ id: "model" }], tokensPerSecond: 1_000_000 });
  const models = createModels(); models.setProvider(faux.provider);
  let effects = 0;
  const options = { storageDir, workspace, channelId: "C1", models,
    model: { provider: "fixture", modelId: "model" }, allowedModels: ["fixture/model"],
    tools: [{ name: "mutation", description: "Test mutation", parameters: Type.Object({}), execute: async () => {
      effects++; return { output: [{ type: "text" as const, text: "must not replay" }] };
    } }],
  };
  let store: DurableChannelStore | undefined;
  t.after(async () => { await store?.close(); await rm(root, { recursive: true, force: true }); });
  assert.equal((await migrateWorkspacePaths({ dataDir: root, stopped: true }))[0]?.status, "migrated");
  store = await DurableChannelStore.open(options);
  const migrated = new DatabaseSync(path, { readOnly: true });
  assert.equal(migrated.prepare("SELECT version FROM durable_schema").get()!.version, 3);
  migrated.close();
  assert.equal((await store.inspect()).scheduling, "paused");
  assert.equal(effects, 0); assert.equal(faux.state.callCount, 0);
  assert.equal((await store.stateSnapshot()).value.retained, "from 1.3.0");
  const completed = await store.submit("thread", { requestId: "old-complete", content: "old question", userId: "U1" });
  assert.equal((await store.wait(completed)).text, "old answer");
  faux.setResponses([fauxAssistantMessage("interrupted mutation needs review")]);
  const pending = await store.submit("thread", { requestId: "old-pending", content: "do mutation", userId: "U1" });
  assert.equal((await store.wait(pending)).text, "interrupted mutation needs review");
  assert.equal(effects, 0); assert.equal(faux.state.callCount, 1);
  await store.close(); store = await DurableChannelStore.open(options);
  const duplicate = await store.submit("thread", { requestId: "old-pending", content: "do mutation", userId: "U1" });
  assert.equal(duplicate.id, pending.id);
  assert.equal((await store.wait(duplicate)).text, "interrupted mutation needs review");
  assert.equal((await store.stateSnapshot()).value.retained, "from 1.3.0");
  assert.equal(effects, 0); assert.equal(faux.state.callCount, 1);
});

test("a real 1.5 SQLite snapshot preserves forks, queued work and background recovery through 1.8 and reopen", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "durable-upgrade-1.5-"));
  const workspace = join(root, "channels/C1/workspace"), storageDir = join(root, "channels/C1/durable");
  await mkdir(workspace, { recursive: true }); await mkdir(storageDir);
  const path = join(storageDir, "conversations.sqlite");
  const old = new DatabaseSync(path);
  old.exec((await readFile(new URL("./fixtures/pi-durable-1.5.0.sql", import.meta.url), "utf8")).replaceAll("__WORKSPACE__", workspace));
  assert.equal(old.prepare("SELECT version FROM durable_schema").get()!.version, 2);
  assert.equal(old.prepare("SELECT count(*) AS n FROM submissions WHERE status = 'queued'").get()!.n, 1);
  old.close();
  const faux = fauxProvider({ provider: "fixture", models: [{ id: "model" }], tokensPerSecond: 1_000_000 });
  const models = createModels(); models.setProvider(faux.provider);
  let effects = 0;
  const jobTask = makeJobTask(() => ({
    phaseProblem: () => undefined,
    exec: async () => { effects++; throw new Error("Interrupted exec must not replay"); },
  }));
  const options = { storageDir, workspace, channelId: "C1", models,
    model: { provider: "fixture", modelId: "model" }, allowedModels: ["fixture/model"], jobTask,
    tools: [{ name: "mutation", description: "Test mutation", parameters: Type.Object({}), execute: async () => {
      effects++; throw new Error("Interrupted unsafe tool must not replay");
    } }],
  };
  let store: DurableChannelStore | undefined;
  t.after(async () => { await store?.close(); await rm(root, { recursive: true, force: true }); });
  assert.equal((await migrateWorkspacePaths({ dataDir: root, stopped: true }))[0]?.status, "migrated");
  store = await DurableChannelStore.open(options);
  assert.equal((await store.inspect()).scheduling, "paused");
  assert.equal(faux.state.callCount, 0); assert.equal(effects, 0);
  assert.equal((await store.stateSnapshot()).value.retained, "from 1.5.0");
  const threads = await store.listThreads();
  assert.deepEqual(threads.map((thread) => thread.threadKey).sort(), ["sibling", "thread"]);
  const history = JSON.stringify((await store.transcript("thread")).messages);
  assert.match(history, /old question/); assert.match(history, /old answer/);
  assert.match(history, /TRUNK-BEFORE-1.5/); assert.doesNotMatch(history, /TRUNK-AFTER-1.5|sibling question/);
  assert.deepEqual(await store.threadTurns("sibling"), [{ role: "user", text: "sibling question" }, { role: "assistant", text: "sibling answer" }]);
  const [job] = await store.listJobRuns();
  assert.ok(job); assert.equal(job.status, "running");
  assert.equal((await store.liveJobs())[0]?.runId, job.runId);
  const completed = await store.submit("thread", { requestId: "old-complete", content: "old question", userId: "U1" });
  assert.equal((await store.wait(completed)).text, "old answer");
  faux.setResponses([fauxAssistantMessage("interrupted mutation reviewed"), fauxAssistantMessage("queued answer")]);
  const pending = await store.submit("thread", { requestId: "old-pending", content: "do mutation", userId: "U1" });
  const queued = await store.submit("thread", { requestId: "old-queued", content: "queued question", userId: "U1" });
  assert.equal((await store.wait(pending)).text, "interrupted mutation reviewed");
  assert.equal((await store.wait(queued)).text, "queued answer");
  const reachJob = async (status: string) => {
    for (let i = 0; i < 300 && (await store!.jobRun(job.runId))?.status !== status; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal((await store!.jobRun(job.runId))?.status, status);
  };
  await reachJob("needs_decision");
  assert.equal(effects, 0);
  // An explicit skip acknowledges the interrupted external effect; opening alone never repeats it.
  await store.decideJob(job.runId, "skip", "U1");
  await reachJob("completed");
  await store.close(); store = await DurableChannelStore.open(options);
  assert.deepEqual((await store.listThreads()).map((thread) => thread.conversationId), threads.map((thread) => thread.conversationId));
  assert.equal((await store.stateSnapshot()).value.retained, "from 1.5.0");
  for (const [requestId, content, answer] of [["old-pending", "do mutation", "interrupted mutation reviewed"], ["old-queued", "queued question", "queued answer"]]) {
    assert.equal((await store.wait(await store.submit("thread", { requestId: requestId!, content: content!, userId: "U1" }))).text, answer);
  }
  assert.equal(faux.state.callCount, 2); assert.equal(effects, 0);
  const upgraded = new DatabaseSync(path, { readOnly: true });
  assert.equal(upgraded.prepare("SELECT version FROM durable_schema").get()!.version, 3);
  // Schema 3 changes indexed values from JSON string literals to plain text.
  assert.equal(upgraded.prepare("SELECT request_id FROM submissions WHERE request_id = 'old-complete'").get()!.request_id, "old-complete");
  assert.equal(upgraded.prepare("SELECT count(*) AS n FROM tasks WHERE substr(kind, 1, 1) = char(34)").get()!.n, 0);
  upgraded.close();
});

for (const unsafe of ["request\u0000id", "request\ud800id"]) {
  test(`1.8 migration refuses an unrepresentable indexed string atomically (${JSON.stringify(unsafe)})`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "durable-upgrade-refused-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspace = join(root, "workspace"), storageDir = join(root, "store");
    await mkdir(workspace); await mkdir(storageDir);
    const path = join(storageDir, "conversations.sqlite");
    const old = new DatabaseSync(path);
    old.exec((await readFile(new URL("./fixtures/pi-durable-1.5.0.sql", import.meta.url), "utf8")).replaceAll("__WORKSPACE__", workspace));
    old.prepare("UPDATE submissions SET request_id = ? WHERE request_id IS NOT NULL").run(JSON.stringify(unsafe));
    const before = old.prepare("SELECT id, request_id FROM submissions ORDER BY id").all();
    old.close();
    const models = createModels();
    await assert.rejects(DurableChannelStore.open({ storageDir, workspace, channelId: "C1", models,
      model: { provider: "fixture", modelId: "model" }, allowedModels: ["fixture/model"], tools: [],
    }), /an indexed string holds a lone surrogate or NUL/);
    const refused = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(refused.prepare("SELECT version FROM durable_schema").get()!.version, 2);
      assert.deepEqual(refused.prepare("SELECT id, request_id FROM submissions ORDER BY id").all(), before);
    } finally { refused.close(); }
  });
}
