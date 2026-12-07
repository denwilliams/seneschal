import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, linkSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, symlinkSync, existsSync, realpathSync, readdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { adaptPiTools } from "../agent/durable/pi-tool-adapter.ts";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { ensureChannelDirs, channelPaths } from "./paths.ts";
import { channelBinding, portableReference, resolvePortable, validateHostBinding, WORKSPACE_ID_FILE } from "./portable-paths.ts";
import { migrateWorkspacePaths } from "./migrate-paths.ts";
import { DurableChannelStore } from "../agent/durable/channel-store.ts";
import { findStaged, stageAttachment } from "../agent/attachments.ts";
import { checkPath } from "../agent/jail.ts";
import { ScheduleStore } from "../agent/schedules.ts";
import { buildCreateArgs, containerCwd, dockerWorkspaceMountSource } from "../agent/sandbox.ts";
import { HarnessConfigSchema, SandboxSchema } from "../config/schema.ts";
import { ChannelRegistry } from "./registry.ts";
import { resolveChannel } from "./resolve.ts";
import { sandboxFingerprint } from "../agent/sandbox-lifecycle.ts";

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "portable-paths-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const old = join(root, "old"), moved = join(root, "moved");
  const faux = fauxProvider({ provider: "fixture", models: [{ id: "model" }], tokensPerSecond: 1_000_000 });
  const models = createModels(); models.setProvider(faux.provider);
  const options = (dataDir: string, channelId = "C1") => {
    const paths = channelPaths(dataDir, channelId);
    return { channelRoot: paths.root, storageDir: join(paths.root, "durable"), workspace: paths.workspace, channelId, models,
      model: { provider: "fixture", modelId: "model" }, allowedModels: ["fixture/model"] };
  };
  return { root, old, moved, options, faux };
}
async function storageAt<T>(data: string, id: string, work: (storage: SqliteStorage) => Promise<T>): Promise<T> {
  const db = await openNodeSqliteDatabase(join(channelPaths(data, id).root, "durable/conversations.sqlite"));
  const storage = await SqliteStorage.open(db);
  try { return await work(storage); } finally { await storage.close(context); }
}
async function hostAt(data: string, id: string) {
  return storageAt(data, id, async storage => {
    const record = await storage.findDocument({ kind: "slack.host", scope: { kind: "session" } }, "current", context);
    return (await storage.document(record!.id, "current", context))!.value;
  });
}
async function legacy(data: string, id: string, workspace?: string) {
  await storageAt(data, id, async storage => {
    const record = await storage.findDocument({ kind: "slack.host", scope: { kind: "session" } }, "current", context);
    const doc = (await storage.document(record!.id, "current", context))!;
    const value: Record<string, import("@earendil-works/chord/json").JsonValue> = { ...doc.value, workspace: workspace ?? channelPaths(data, id).workspace };
    delete value.pathVersion;
    delete value.workspaceId;
    assert.equal((await storage.commit([[{ type: "document.change", id: record!.id, content: { kind: "base", version: doc.version, value } }]], () => {}, context)).kind, "stored");
  });
  const marker = join(channelPaths(data, id).workspace, WORKSPACE_ID_FILE);
  if (existsSync(marker)) unlinkSync(marker);
}
function stableRows(data: string, id: string) {
  const db = new DatabaseSync(join(channelPaths(data, id).root, "durable/conversations.sqlite"), { readOnly: true });
  try { return Object.fromEntries(["conversations", "entries", "tasks", "submissions"].map(table => [table, db.prepare(`SELECT * FROM ${table} ORDER BY id`).all()])); }
  finally { db.close(); }
}

test("portable references round-trip independently of cwd and reject escapes, symlinks and unsafe nesting", t => {
  const f = fixture(t), paths = ensureChannelDirs(f.old, "C1");
  assert.equal(portableReference(paths.root, paths.workspace), "workspace");
  assert.equal(resolvePortable(paths.root, "workspace"), paths.workspace);
  const binding = channelBinding(f.options(f.old));
  assert.throws(() => validateHostBinding({ channelId: "C1", pathVersion: 99, workspace: "workspace" }, "C1", binding), /Unsupported/);
  assert.throws(() => validateHostBinding({ channelId: "C1", pathVersion: 2, workspace: "../C2/workspace" }, "C1", binding), /Invalid/);
  assert.throws(() => validateHostBinding({ channelId: "C1", pathVersion: 2, workspace: "memory" }, "C1", binding), /different channel/);
  assert.throws(() => validateHostBinding({ channelId: "C2", pathVersion: 2, workspace: "workspace" }, "C1", binding), /identity mismatch/);
  for (const ref of ["../elsewhere", "/tmp/escape", "workspace/../../escape", "workspace//a", "workspace/./a", ""]) {
    assert.throws(() => resolvePortable(paths.root, ref));
  }
  assert.throws(() => portableReference("relative-root", paths.workspace), /absolute/);
  symlinkSync(join(f.root, "missing-external"), join(paths.workspace, "dangling"));
  assert.throws(() => resolvePortable(paths.root, "workspace/dangling/new-leaf"), /ENOENT/);
  symlinkSync(f.root, join(paths.workspace, "escape"));
  assert.throws(() => resolvePortable(paths.root, "workspace/escape/new-leaf"), /escapes/);
  assert.throws(() => channelBinding({ ...f.options(f.old), storageDir: join(paths.workspace, "db") }), /outside the tool workspace/);
  assert.throws(() => channelBinding({ storageDir: paths.root, workspace: paths.workspace }), /escapes|outside/);
  const outside = join(f.root, "outside"); mkdirSync(outside);
  rmSync(paths.workspace, { recursive: true }); symlinkSync(outside, paths.workspace);
  assert.throws(() => channelBinding(f.options(f.old)), /Workspace directory.*no symlink/);
});

test("several intact channels reopen after removing the old root, from a different shell cwd, without rewriting absolute identities", async t => {
  const f = fixture(t);
  const saved = new Map<string, { main: number; thread: number; history: string }>();
  for (const id of ["C1", "C2"]) {
    const paths = ensureChannelDirs(f.old, id);
    writeFileSync(paths.memoryFile, `memory-${id}`);
    writeFileSync(join(paths.root, "schedules.json"), JSON.stringify({ pending: `schedule-${id}` }));
    writeFileSync(join(paths.workspace, "proof.txt"), id);
    const store = await DurableChannelStore.open(f.options(f.old, id));
    try {
      f.faux.setResponses([fauxAssistantMessage(`answer-${id}`)]);
      await store.wait(await store.submit("thread", { requestId: "r1", content: "question", userId: "U1" }));
      await store.updateState({ op: "set", path: "/retained", value: id, by: { source: "agent", threadKey: "thread" } });
      await store.recordDelivery("pending", "thread", { state: "intended", threadTs: "thread" });
      await store.changeTaskWorkflow("custom", () => ({ id: "custom", channelId: id, parentThreadKey: "thread", parentTaskId: "parent", revision: 1, status: "active", index: 0, steps: [], history: [] }));
      await store.setBlocked([{ conversationId: store.mainConversationId, threadKey: "thread", reason: "operator decision retained", since: 1 }]);
      saved.set(id, { main: store.mainConversationId, thread: (await store.listThreads())[0]!.conversationId, history: JSON.stringify((await store.transcript("thread")).messages) });
    } finally { await store.close(); }
    const host = await hostAt(f.old, id);
    assert.equal(host.workspace, "workspace");
    assert.equal(host.pathVersion, 2);
    assert.equal(host.workspaceId, readFileSync(join(paths.workspace, WORKSPACE_ID_FILE), "utf8").trim());
  }
  renameSync(f.old, f.moved); assert.equal(existsSync(f.old), false);
  const cwd = process.cwd(); process.chdir(f.root);
  try {
    for (const id of ["C1", "C2"]) {
      const store = await DurableChannelStore.open(f.options(f.moved, id));
      try {
        const paths = channelPaths(f.moved, id);
        assert.equal(store.mainConversationId, saved.get(id)!.main);
        assert.equal((await store.listThreads())[0]!.conversationId, saved.get(id)!.thread);
        assert.equal(JSON.stringify((await store.transcript("thread")).messages), saved.get(id)!.history);
        assert.equal((await store.stateSnapshot()).value.retained, id);
        assert.equal((await store.pendingDeliveries())[0]?.state, "intended");
        assert.equal((await store.blocked())[0]?.reason, "operator decision retained");
        assert.equal((await store.taskWorkflow("custom"))?.revision, 1);
        assert.equal(readFileSync(paths.memoryFile, "utf8"), `memory-${id}`);
        assert.equal(JSON.parse(readFileSync(join(paths.root, "schedules.json"), "utf8")).pending, `schedule-${id}`);
        assert.equal((await store.inspect()).scheduling, "paused");
        const jail = { cwd: paths.workspace, readRoots: [paths.workspace], writeRoots: [paths.workspace] };
        assert.equal(checkPath(jail, "proof.txt", "read").allowed, true);
        assert.equal(checkPath(jail, channelPaths(f.moved, id === "C1" ? "C2" : "C1").workspace, "read").allowed, false);
        assert.equal(checkPath(jail, channelPaths(f.old, id).workspace, "write").allowed, false);
        assert.equal(containerCwd(paths.workspace, join(paths.workspace, "tmp")), "/workspace/tmp");
      } finally { await store.close(); }
    }
  } finally { process.chdir(cwd); }
});

test("a portable DB copied alone cannot bind an unrelated same-ID workspace, initialized or empty", async t => {
  const f = fixture(t), origin = ensureChannelDirs(f.old, "C1"), target = ensureChannelDirs(f.moved, "C1");
  const sourceStore = await DurableChannelStore.open(f.options(f.old)); await sourceStore.close();
  const targetStore = await DurableChannelStore.open(f.options(f.moved)); await targetStore.close();
  const marker = join(target.workspace, WORKSPACE_ID_FILE);
  const targetId = readFileSync(marker, "utf8");
  assert.notEqual(targetId, readFileSync(join(origin.workspace, WORKSPACE_ID_FILE), "utf8"));
  copyFileSync(join(origin.root, "durable/conversations.sqlite"), join(target.root, "durable/conversations.sqlite"));
  for (const present of [true, false]) {
    if (!present) unlinkSync(marker);
    await assert.rejects(DurableChannelStore.open(f.options(f.moved)), /Workspace identity mismatch/);
    const [result] = await migrateWorkspacePaths({ dataDir: f.moved, stopped: true, fromDataDir: f.old, confirmChannels: ["C1"] });
    assert.equal(result?.status, "failed");
    assert.match(result!.error!, /Workspace identity mismatch/);
    if (present) assert.equal(readFileSync(marker, "utf8"), targetId);
    else assert.equal(existsSync(marker), false);
  }
});

test("migration reuses a workspace marker left before the DB update, then rejects a marker symlink", async t => {
  const f = fixture(t), paths = ensureChannelDirs(f.old, "C1");
  const store = await DurableChannelStore.open(f.options(f.old)); await store.close();
  const marker = join(paths.workspace, WORKSPACE_ID_FILE);
  const prior = readFileSync(marker, "utf8");
  await legacy(f.old, "C1");
  writeFileSync(marker, prior); // Simulate interruption after marker install, before DB commit.
  assert.equal((await migrateWorkspacePaths({ dataDir: f.old, stopped: true }))[0]?.status, "migrated");
  assert.equal((await hostAt(f.old, "C1")).workspaceId, prior.trim());
  assert.equal(readFileSync(marker, "utf8"), prior);
  const outside = join(f.root, "other-marker");
  renameSync(marker, outside);
  symlinkSync(outside, marker);
  await assert.rejects(DurableChannelStore.open(f.options(f.old)), /no symlinks or hard links.*workspace-id/);
  assert.equal(readFileSync(outside, "utf8"), prior);
});

for (const db of ["owner.sqlite", "conversations.sqlite"]) {
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    test(`runtime and migration refuse a redirected SQLite file: ${db}${suffix}`, async t => {
      const f = fixture(t), paths = ensureChannelDirs(f.old, "C1");
      const store = await DurableChannelStore.open(f.options(f.old)); await store.close();
      const dir = join(paths.root, "durable"), path = join(dir, db + suffix);
      if (existsSync(path)) unlinkSync(path);
      const outside = join(f.root, "external-file");
      writeFileSync(outside, "untouched");
      symlinkSync(outside, path);
      await assert.rejects(DurableChannelStore.open(f.options(f.old)), /no symlinks or hard links/);
      const [result] = await migrateWorkspacePaths({ dataDir: f.old, stopped: true });
      assert.equal(result?.status, "failed");
      assert.ok(result!.error?.includes(path));
      assert.equal(readFileSync(outside, "utf8"), "untouched");
      assert.equal(existsSync(join(dir, "path-backups")), false);
    });
  }
}

test("runtime and migration reject dangling locks and hard-linked conversation DBs", async t => {
  const f = fixture(t), paths = ensureChannelDirs(f.old, "C1");
  const store = await DurableChannelStore.open(f.options(f.old)); await store.close();
  const dir = join(paths.root, "durable"), lock = join(dir, "owner.sqlite");
  const outside = join(f.root, "missing-lock");
  unlinkSync(lock);
  symlinkSync(outside, lock);
  await assert.rejects(DurableChannelStore.open(f.options(f.old)), /owner\.sqlite/);
  assert.match((await migrateWorkspacePaths({ dataDir: f.old, stopped: true }))[0]!.error!, /owner\.sqlite/);
  assert.equal(existsSync(outside), false);
  unlinkSync(lock);
  linkSync(join(dir, "conversations.sqlite"), join(f.root, "other-db-name"));
  await assert.rejects(DurableChannelStore.open(f.options(f.old)), /single-link.*conversations\.sqlite/);
  assert.match((await migrateWorkspacePaths({ dataDir: f.old, stopped: true }))[0]!.error!, /single-link.*conversations\.sqlite/);
  assert.equal(existsSync(lock), false);
});

test("migration refuses a redirected backup parent before creating any backup files", async t => {
  const f = fixture(t), paths = ensureChannelDirs(f.old, "C1");
  const store = await DurableChannelStore.open(f.options(f.old)); await store.close();
  await legacy(f.old, "C1");
  const outside = join(f.root, "external-backups"); mkdirSync(outside);
  symlinkSync(outside, join(paths.root, "durable/path-backups"));
  const [result] = await migrateWorkspacePaths({ dataDir: f.old, stopped: true });
  assert.equal(result?.status, "failed"); assert.match(result!.error!, /Migration backup directory.*no symlink/);
  assert.equal(result?.backup, undefined);
  assert.deepEqual(readdirSync(outside), []);
  assert.equal((await hostAt(f.old, "C1")).workspace, paths.workspace);
  assert.equal(existsSync(join(paths.workspace, WORKSPACE_ID_FILE)), false);
});

test("initialization rejects workspace redirects before writing into their targets", t => {
  const f = fixture(t), paths = channelPaths(f.old, "C1");
  const outside = join(f.root, "outside"), sibling = join(paths.root, "sibling");
  mkdirSync(sibling, { recursive: true }); mkdirSync(outside);
  for (const target of [outside, sibling, join(f.root, "missing")]) {
    symlinkSync(target, paths.workspace);
    assert.throws(() => ensureChannelDirs(f.old, "C1"), /Workspace directory.*no symlink/);
    assert.equal(existsSync(paths.memoryFile), false);
    if (existsSync(target)) assert.deepEqual(readdirSync(target), []);
    else assert.equal(existsSync(target), false);
    unlinkSync(paths.workspace);
  }
});

test("legacy migration is locked, backed up, per-channel, restartable and requires explicit moved-channel confirmation", async t => {
  const f = fixture(t);
  for (const id of ["C1", "C2"]) {
    ensureChannelDirs(f.old, id);
    const store = await DurableChannelStore.open(f.options(f.old, id)); await store.close();
    await legacy(f.old, id);
  }
  await assert.rejects(migrateWorkspacePaths({ dataDir: f.old, stopped: false }), /Stop/);
  await assert.rejects(DurableChannelStore.open(f.options(f.old)), /Legacy absolute.*migrate-paths/);
  const rows = stableRows(f.old, "C1");
  renameSync(f.old, f.moved);
  await assert.rejects(DurableChannelStore.open(f.options(f.moved)), /Legacy relocation candidate/);
  let result = await migrateWorkspacePaths({ dataDir: f.moved, stopped: true, fromDataDir: f.old, confirmChannels: ["C1"] });
  assert.deepEqual(result.map(r => r.status), ["migrated", "failed"]);
  assert.match(result[1]!.error!, /confirm-channel/);
  assert.ok(existsSync(join(result[0]!.backup!, "conversations.sqlite")));
  assert.deepEqual(stableRows(f.moved, "C1"), rows);
  result = await migrateWorkspacePaths({ dataDir: f.moved, stopped: true, fromDataDir: f.old, confirmChannels: ["C2"] });
  assert.deepEqual(result.map(r => r.status), ["unchanged", "migrated"]);
  const store = await DurableChannelStore.open(f.options(f.moved));
  try {
    result = await migrateWorkspacePaths({ dataDir: f.moved, stopped: true });
    assert.equal(result[0]!.status, "failed"); assert.match(result[0]!.error!, /locked/);
    await assert.rejects(DurableChannelStore.open({ ...f.options(f.moved), channelId: "OTHER" }), /locked/);
  } finally { await store.close(); }
  await assert.rejects(DurableChannelStore.open({ ...f.options(f.moved), channelId: "OTHER" }), /channel identity mismatch/);
  await legacy(f.moved, "C2", "/unrelated/workspace");
  result = await migrateWorkspacePaths({ dataDir: f.moved, stopped: true, fromDataDir: f.old, confirmChannels: ["C2"] });
  assert.equal(result[1]!.status, "failed"); assert.match(result[1]!.error!, /does not match/);
  await storageAt(f.moved, "C2", async storage => {
    const record = await storage.findDocument({ kind: "slack.host", scope: { kind: "session" } }, "current", context);
    const host = (await storage.document(record!.id, "current", context))!;
    await storage.commit([[{ type: "document.change", id: record!.id, content: { kind: "base", version: host.version, value: { ...host.value, channelId: "WRONG" } } }]], () => {}, context);
  });
  result = await migrateWorkspacePaths({ dataDir: f.moved, stopped: true, fromDataDir: f.old, confirmChannels: ["C2"] });
  assert.equal(result[1]!.status, "failed"); assert.match(result[1]!.error!, /identity mismatch/);
  assert.equal((await hostAt(f.moved, "C2")).channelId, "WRONG");
});

test("reserved attachment names are staged without occupying manifest paths", async t => {
  const f = fixture(t), paths = ensureChannelDirs(f.old, "C1");
  const filenames = ["index.json", "INDEX.JSON", "index.json.tmp", "index.json.01234567-89ab-4def-8123-456789abcdef.tmp", "notes.txt"];
  const uploads = [];
  for (const filename of filenames) {
    const bytes = Buffer.from(`synthetic payload for ${filename}`);
    const { staged } = await stageAttachment(paths, { filename, bytes, mimeType: "text/plain" });
    assert.equal(staged.filename, filename);
    uploads.push({ staged, bytes });
  }
  const manifest = join(paths.attachments, "index.json");
  assert.equal(existsSync(join(paths.attachments, "index.json.tmp")), false);
  assert.equal(existsSync(join(paths.attachments, filenames[3]!)), false);
  const entries = JSON.parse(readFileSync(manifest, "utf8"));
  assert.deepEqual(entries.map((entry: { filename: string }) => entry.filename), filenames);
  for (const { staged, bytes } of uploads) {
    assert.notEqual(staged.originalPath.toLowerCase(), manifest.toLowerCase());
    assert.deepEqual(readFileSync(staged.originalPath), bytes);
    assert.equal(findStaged(paths, staged.textPath)?.originalPath, staged.originalPath);
  }
  assert.equal((await migrateWorkspacePaths({ dataDir: f.old, stopped: true }))[0]?.status, "unchanged");
});

test("invalid existing attachment manifests are refused before either payload is written", async t => {
  const f = fixture(t), paths = ensureChannelDirs(f.old, "C1");
  mkdirSync(paths.attachments);
  const manifest = join(paths.attachments, "index.json");
  for (const [raw, error] of [
    ["synthetic non-JSON text", /Invalid attachment manifest/],
    ['{"synthetic":"not an attachment manifest"}', /Invalid attachment manifest/],
    [JSON.stringify([{ pathVersion: 2, originalPath: "attachments/index.json", textPath: "workspace/attachments/old.txt" }]), /reserved manifest path/],
  ] as const) {
    writeFileSync(manifest, raw);
    await assert.rejects(stageAttachment(paths, { filename: "notes.txt", bytes: Buffer.from("synthetic notes") }), error);
    assert.equal(readFileSync(manifest, "utf8"), raw);
    assert.deepEqual(readdirSync(paths.attachments), ["index.json"]);
    assert.equal(existsSync(paths.attachmentText), false);
  }
});

test("redirected attachment text staging leaves both payloads and the manifest untouched", async t => {
  const f = fixture(t), paths = ensureChannelDirs(f.old, "C1");
  mkdirSync(paths.attachments);
  const manifest = join(paths.attachments, "index.json");
  const raw = Buffer.from("[\n]\n");
  writeFileSync(manifest, raw);
  const elsewhere = join(paths.workspace, "old-staging");
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, paths.attachmentText, "dir");

  await assert.rejects(stageAttachment(paths, { filename: "notes.txt", bytes: Buffer.from("synthetic notes") }),
    /Attachment text staging directory must be a real directory/);
  assert.deepEqual(readdirSync(paths.attachments), ["index.json"]);
  assert.deepEqual(readdirSync(elsewhere), []);
  assert.deepEqual(readFileSync(manifest), raw);
});

for (const staging of ["attachments", "attachmentText"] as const) {
  test(`a prospective attachment reference outside ${staging} is refused before staging`, async t => {
    const f = fixture(t), paths = ensureChannelDirs(f.old, "C1");
    const misplaced = join(staging === "attachments" ? paths.root : paths.workspace, "old-staging");
    await assert.rejects(stageAttachment({ ...paths, [staging]: misplaced },
      { filename: "notes.txt", bytes: Buffer.from("synthetic notes") }), /Attachment path is outside its staging directory/);
    assert.equal(existsSync(paths.attachments), false);
    assert.equal(existsSync(paths.attachmentText), false);
    assert.equal(existsSync(misplaced), false);
  });
}

test("attachments persist channel-relative references and an interrupted manifest phase can be retried", async t => {
  const f = fixture(t), paths = ensureChannelDirs(f.old, "C1");
  const store = await DurableChannelStore.open(f.options(f.old)); await store.close();
  const { staged } = await stageAttachment(paths, { filename: "proof.txt", bytes: Buffer.from("synthetic proof") });
  const manifest = join(paths.attachments, "index.json");
  const portable = readFileSync(manifest, "utf8");
  assert.equal(JSON.parse(portable)[0].textPath, "workspace/attachments/proof.txt");
  assert.equal(JSON.parse(portable)[0].originalPath, "attachments/proof.txt");
  assert.ok(!portable.includes(f.old));
  renameSync(f.old, f.moved);
  const next = channelPaths(f.moved, "C1");
  assert.equal(findStaged(next, join(next.attachmentText, "proof.txt"))?.originalPath, join(next.attachments, "proof.txt"));
  // Crash between host commit and manifest rename: host is already v2, manifest is still legacy.
  writeFileSync(join(next.attachments, "index.json"), JSON.stringify([staged]));
  let result = await migrateWorkspacePaths({ dataDir: f.moved, stopped: true, fromDataDir: f.old });
  assert.equal(result[0]?.status, "failed");
  result = await migrateWorkspacePaths({ dataDir: f.moved, stopped: true, fromDataDir: f.old, confirmChannels: ["C1"] });
  assert.equal(result[0]?.status, "migrated");
  assert.equal((await migrateWorkspacePaths({ dataDir: f.moved, stopped: true }))[0]?.status, "unchanged");
  const data = JSON.parse(readFileSync(join(next.attachments, "index.json"), "utf8"));
  data[0].originalPath = "../../elsewhere";
  writeFileSync(join(next.attachments, "index.json"), JSON.stringify(data));
  assert.throws(() => findStaged(next, join(next.attachmentText, "proof.txt")), /outside|Invalid/);
});

for (const moved of [false, true]) {
  test(`legacy canonical identity with configured-alias cwd and attachments migrates ${moved ? "after moving and removing the alias" : "in place"}`, async t => {
    const f = fixture(t), paths = ensureChannelDirs(f.old, "C1");
    const alias = join(f.root, "data-alias");
    symlinkSync(f.old, alias);
    const aliasPaths = channelPaths(alias, "C1");
    const registry = new ChannelRegistry(alias);
    registry.record({ id: "C1", name: "fixture", isDm: false });
    const store = await DurableChannelStore.open(f.options(alias));
    f.faux.setResponses([fauxAssistantMessage("retained answer")]);
    try {
      await store.wait(await store.submit("thread", { requestId: "alias-turn", content: "question", userId: "U1" }));
    } finally { await store.close(); }
    await legacy(f.old, "C1", paths.workspace);
    await storageAt(f.old, "C1", async storage => {
      const conversations = await storage.scanConversations({}, 100, undefined, context);
      assert.equal(conversations.items.length, 2);
      for (const [i, conversation] of conversations.items.entries()) {
        const record = (await storage.findDocument({ kind: "pi.agent", scope: { kind: "conversation", conversationId: conversation.id } }, "current", context))!;
        const doc = (await storage.document(record.id, "current", context))!;
        const cwd = i === 0 ? paths.workspace : aliasPaths.workspace;
        assert.equal((await storage.commit([[{ type: "document.change", id: record.id, content: { kind: "base", version: doc.version, value: { ...doc.value, cwd } } }]], () => {}, context)).kind, "stored");
      }
    });
    const { staged } = await stageAttachment(aliasPaths, { filename: "proof.txt", bytes: Buffer.from("synthetic proof") });
    assert.ok(staged.textPath.startsWith(alias));
    const legacyEntry = { ...staged, originalPath: join(paths.attachments, "proof.txt") };
    writeFileSync(join(paths.attachments, "index.json"), JSON.stringify([legacyEntry]));

    const dataDir = moved ? f.moved : alias;
    const opts = { dataDir, stopped: true, ...(moved ? { fromDataDir: f.old, fromDataDirAlias: alias, confirmChannels: ["C1"] } : {}) };
    if (moved) {
      renameSync(f.old, f.moved);
      unlinkSync(alias);
      const [unconfirmed] = await migrateWorkspacePaths({ ...opts, confirmChannels: ["C2"] });
      assert.match(unconfirmed!.error!, /confirm-channel C1/);
      const [unknownAlias] = await migrateWorkspacePaths({ ...opts, fromDataDirAlias: undefined });
      assert.equal(unknownAlias?.status, "failed");
      symlinkSync(f.moved, alias);
      await assert.rejects(migrateWorkspacePaths(opts), /alias.*old data root/i);
      unlinkSync(alias);
      assert.equal((await hostAt(dataDir, "C1")).workspace, paths.workspace);
      await legacy(dataDir, "C1", aliasPaths.workspace);
      const [wrongIdentity] = await migrateWorkspacePaths(opts);
      assert.match(wrongIdentity!.error!, /does not match.*old channel layout/);
      await legacy(dataDir, "C1", paths.workspace);
    }
    const legacyManifest = join(dataDir, "channels", "C1", "attachments", "index.json");
    writeFileSync(legacyManifest, JSON.stringify([{ ...legacyEntry, textPath: join(alias, "channels", "C2", "workspace", "attachments", "proof.txt") }]));
    const [wrongChannel] = await migrateWorkspacePaths(opts);
    assert.match(wrongChannel!.error!, /outside its staging directory/);
    writeFileSync(legacyManifest, JSON.stringify([legacyEntry]));
    const results = await migrateWorkspacePaths(opts);
    assert.deepEqual(results.map(r => r.channelId), ["C1"], JSON.stringify(results));
    assert.equal(results[0]!.status, "migrated", results[0]!.error);
    const next = channelPaths(dataDir, "C1");
    const attachment = findStaged(next, join(next.attachmentText, "proof.txt"));
    assert.ok(attachment);
    const manifest = JSON.parse(readFileSync(join(next.attachments, "index.json"), "utf8"));
    assert.equal(manifest[0].textPath, "workspace/attachments/proof.txt");
    assert.equal(manifest[0].originalPath, "attachments/proof.txt");
    assert.equal(readFileSync(attachment.originalPath, "utf8"), "synthetic proof");
    assert.equal((await hostAt(dataDir, "C1")).workspace, "workspace");
    await storageAt(dataDir, "C1", async storage => {
      for (const conversation of (await storage.scanConversations({}, 100, undefined, context)).items) {
        const record = (await storage.findDocument({ kind: "pi.agent", scope: { kind: "conversation", conversationId: conversation.id } }, "current", context))!;
        assert.equal((await storage.document(record.id, "current", context))!.value.cwd, "workspace");
      }
    });
    const reopened = await DurableChannelStore.open(f.options(dataDir));
    try { assert.match(JSON.stringify((await reopened.transcript("thread")).messages), /retained answer/); }
    finally { await reopened.close(); }
    assert.equal((await migrateWorkspacePaths(opts))[0]?.status, "unchanged");
  });
}

test("runtime and migration refuse channel-root redirects before channel I/O but allow a whole-data alias", async t => {
  const f = fixture(t), paths = ensureChannelDirs(f.old, "C2");
  const alias = join(f.root, "data-alias");
  symlinkSync(f.old, alias);
  const config = HarnessConfigSchema.parse({});
  const registry = new ChannelRegistry(alias);
  const channel = resolveChannel(config, alias, { id: "C2", isDm: false }, registry).channel!;
  const store = await DurableChannelStore.open({ ...f.options(alias, "C2"), channelRoot: channel.paths.root, workspace: channel.paths.workspace });
  await store.close();
  const outside = join(f.root, "outside"); mkdirSync(outside);
  symlinkSync(paths.root, join(f.old, "channels", "C1"));
  symlinkSync(outside, join(f.old, "channels", "C3"));
  for (const id of ["C1", "C3"]) {
    assert.throws(() => resolveChannel(config, alias, { id, isDm: false }, registry), /Channel directory.*redirect/);
  }
  assert.equal(existsSync(join(outside, "workspace")), false);
  assert.equal(existsSync(join(outside, "memory")), false);
  writeFileSync(join(paths.root, "schedules.json"), "[]");
  assert.deepEqual(new ScheduleStore(alias).channelsWithSchedules(), ["C2"]);
  const results = await migrateWorkspacePaths({ dataDir: alias, stopped: true });
  assert.deepEqual(results.map(({ channelId, status }) => [channelId, status]), [["C1", "failed"], ["C2", "unchanged"], ["C3", "failed"]]);
  assert.match(results[0]!.error!, /Channel directory.*redirect/);
  const redirectedParent = join(f.root, "bad-parent"); mkdirSync(redirectedParent);
  symlinkSync(join(f.old, "channels"), join(redirectedParent, "channels"));
  assert.throws(() => new ChannelRegistry(redirectedParent), /Channels directory.*redirect/);
  await assert.rejects(migrateWorkspacePaths({ dataDir: redirectedParent, stopped: true }), /Channels directory.*redirect/);
});

test("legacy live work and factory/checkpoint references are preserved without execution or text rewriting", async t => {
  const f = fixture(t), paths = ensureChannelDirs(f.old, "C1");
  const dir = join(paths.root, "durable"); mkdirSync(dir);
  const db = new DatabaseSync(join(dir, "conversations.sqlite"));
  db.exec(readFileSync(new URL("../agent/durable/fixtures/pi-durable-1.5.0.sql", import.meta.url), "utf8").replaceAll("__WORKSPACE__", paths.workspace)); db.close();
  // Upstream schema migrations occur offline; no task/model runtime is created by path migration.
  const before = stableRows(f.old, "C1");
  await storageAt(f.old, "C1", async storage => {
    for (const kind of ["slack.factory-run", "slack.factory-decision", "slack.factory-intake", "synthetic.checkpoint"]) {
      const value = { status: "needs_decision", pendingPath: join(paths.workspace, "do-not-replay"), decision: "retain", history: "do not rewrite " + paths.workspace };
      assert.equal((await storage.commit([[{ type: "document.create", record: { id: await storage.mintId(), kind, key: "retained", scope: { kind: "session" } }, content: { kind: "base", version: 1, value } }]], () => {}, context)).kind, "stored");
    }
  });
  renameSync(f.old, f.moved);
  const result = await migrateWorkspacePaths({ dataDir: f.moved, stopped: true, fromDataDir: f.old, confirmChannels: ["C1"] });
  assert.equal(result[0]?.status, "migrated"); assert.equal(f.faux.state.callCount, 0);
  // Indexed strings are legitimately decoded by upstream schema v3; records/side effects are unchanged.
  const after = stableRows(f.moved, "C1");
  for (const table of ["conversations", "entries", "tasks", "submissions"]) {
    assert.deepEqual((after[table] as { record: string }[]).map(r => r.record), (before[table] as { record: string }[]).map(r => r.record));
  }
  await storageAt(f.moved, "C1", async storage => {
    for (const kind of ["slack.factory-run", "slack.factory-decision", "slack.factory-intake", "synthetic.checkpoint"]) {
      const record = await storage.findDocument({ kind, key: "retained", scope: { kind: "session" } }, "current", context);
      const value = (await storage.document(record!.id, "current", context))!.value;
      assert.equal(value.pendingPath, join(paths.workspace, "do-not-replay")); assert.equal(value.decision, "retain");
    }
  });
});

test("container mount fingerprints change on root moves and canonical symlink escapes are rejected", t => {
  const f = fixture(t), paths = ensureChannelDirs(f.old, "C1");
  const args = (dataDir: string) => buildCreateArgs({ config: SandboxSchema.parse({ mode: "docker" }), workspace: channelPaths(dataDir, "C1").workspace,
    dataDir, dockerDataDir: dataDir, env: {}, channelId: "C1", threadKey: "thread" }, "harness-C1-thread");
  const old = sandboxFingerprint(args(f.old)); renameSync(f.old, f.moved);
  assert.notEqual(sandboxFingerprint(args(f.moved)), old);
  assert.equal(dockerWorkspaceMountSource(channelPaths(f.moved, "C1").workspace, f.moved, "/daemon/new", true), "/daemon/new/channels/C1/workspace");
  symlinkSync(f.root, join(channelPaths(f.moved, "C1").workspace, "escape"));
  assert.throws(() => dockerWorkspaceMountSource(join(channelPaths(f.moved, "C1").workspace, "escape/new"), f.moved, "/daemon/new", true), /not below/);
  assert.equal(existsSync(paths.workspace), false);
});

test("post-move trunk, thread, scheduled and subagent activations dispatch only current bound tools and cwd", async t => {
  const f = fixture(t), paths = ensureChannelDirs(f.old, "C1");
  let revokedCalls = 0;
  const oldTools = [{ name: "revoked", description: "revoked at restart", parameters: Type.Object({}), execute: async () => {
    revokedCalls++; return { output: [{ type: "text" as const, text: "not allowed" }] };
  } }];
  let store = await DurableChannelStore.open({ ...f.options(f.old), tools: oldTools });
  try {
    await store.openRun("thread"); await store.openRun("scheduled-1");
    await store.openSubagentRun("sub-worker", { model: f.options(f.old).model });
  } finally { await store.close(); }
  writeFileSync(join(paths.workspace, "proof.txt"), "moved contents");
  renameSync(f.old, f.moved);
  const next = channelPaths(f.moved, "C1");
  const executed: string[] = [];
  const read: ToolDefinition = { name: "read", label: "read", description: "read fixture", parameters: Type.Object({ path: Type.String() }), execute: async (_id, args) => {
    const path = (args as { path: string }).path; executed.push(path);
    return { content: [{ type: "text", text: readFileSync(path, "utf8") }], details: {} };
  } };
  const jail = { cwd: next.workspace, readRoots: [next.workspace], writeRoots: [next.workspace] };
  const tools = adaptPiTools([read], { resolve: async () => ({ tools: new Map([["read", read]]), jail }) });
  store = await DurableChannelStore.open({ ...f.options(f.moved), tools });
  try {
    for (const key of ["coordinator", "thread", "scheduled-1", "sub-worker"]) {
      f.faux.setResponses([fauxAssistantMessage(fauxToolCall("read", { path: "proof.txt" }), { stopReason: "toolUse" }), fauxAssistantMessage("read from moved workspace")]);
      await store.wait(await store.submit(key, { requestId: key, content: "read", userId: "U1" }));
    }
    f.faux.setResponses([fauxAssistantMessage(fauxToolCall("read", { path: paths.workspace + "/proof.txt" }), { stopReason: "toolUse" }), fauxAssistantMessage("blocked old path")]);
    await store.wait(await store.submit("thread", { requestId: "old-path", content: "old path", userId: "U1" }));
    assert.deepEqual(executed, Array(4).fill(join(next.workspace, "proof.txt")));
    assert.equal(revokedCalls, 0);
  } finally { await store.close(); }
  // Current Durable loadouts contain only the channel-root-relative cwd hint.
  await storageAt(f.moved, "C1", async storage => {
    const conversations = await storage.scanConversations({}, 100, undefined, context);
    for (const conversation of conversations.items) {
      const record = await storage.findDocument({ kind: "pi.agent", scope: { kind: "conversation", conversationId: conversation.id } }, "current", context);
      const agent = (await storage.document(record!.id, "current", context))!.value;
      assert.equal(agent.cwd, "workspace");
      assert.doesNotMatch(JSON.stringify(agent.tools), /revoked/);
    }
  });
});


test("the offline migration CLI uses configured roots from another cwd and reports channel results", async t => {
  const f = fixture(t);
  ensureChannelDirs(f.old, "C1");
  const store = await DurableChannelStore.open(f.options(f.old)); await store.close();
  await legacy(f.old, "C1");
  const alias = join(f.root, "former-configured-alias");
  symlinkSync(f.old, alias);
  const aliasPaths = channelPaths(alias, "C1");
  const { staged } = await stageAttachment(aliasPaths, { filename: "proof.txt", bytes: Buffer.from("synthetic") });
  writeFileSync(join(aliasPaths.attachments, "index.json"), JSON.stringify([staged]));
  renameSync(f.old, f.moved);
  unlinkSync(alias);
  const config = join(f.root, "harness.yaml");
  writeFileSync(config, `dataDir: ${JSON.stringify(f.moved)}\n`);
  const cli = fileURLToPath(new URL("../cli/migrate-paths.ts", import.meta.url));
  const run = (...args: string[]) => spawnSync(process.execPath, ["--experimental-strip-types", cli, ...args], {
    cwd: f.root, env: { ...process.env, HARNESS_CONFIG: config }, encoding: "utf8",
  });
  assert.notEqual(run().status, 0, "requires explicit stopped assertion");
  let output = run("--stopped", "--from-data-dir", f.old);
  assert.equal(output.status, 1); assert.equal(JSON.parse(output.stdout.trim()).status, "failed");
  output = run("--stopped", "--from-data-dir", f.old, "--from-data-dir-alias", alias, "--confirm-channel", "C1");
  assert.equal(output.status, 0, output.stderr); assert.equal(JSON.parse(output.stdout.trim()).status, "migrated");
  assert.equal((await hostAt(f.moved, "C1")).workspace, "workspace");
});
