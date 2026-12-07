import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { backup, DatabaseSync } from "node:sqlite";
import { isAbsolute, join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Cursor, StorageWrite } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { channelPaths } from "./paths.ts";
import { canonicalLocation, channelBinding, validateHostBinding } from "./portable-paths.ts";
import { attachmentManifestEntries, portableAttachmentManifest } from "../agent/attachments.ts";

export interface PathMigrationOptions {
  dataDir: string;
  /** Required offline operator assertion. No Harness or scheduler is constructed here. */
  stopped: boolean;
  /** Old configured data root, not inferred from a database or process cwd. */
  fromDataDir?: string;
  /** Exact channel IDs whose ambiguous legacy relocation the operator confirms. */
  confirmChannels?: readonly string[];
}
export interface PathMigrationResult { channelId: string; status: "migrated" | "unchanged" | "failed"; backup?: string; error?: string }

/** Per-channel atomic DB commit, preceded by a consistent SQLite backup. Partial runs are repeatable. */
export async function migrateWorkspacePaths(opts: PathMigrationOptions): Promise<PathMigrationResult[]> {
  if (!opts.stopped) throw new Error("Stop all harness processes and sandbox commands, take a whole-data backup, then pass --stopped");
  if (!isAbsolute(opts.dataDir) || (opts.fromDataDir && !isAbsolute(opts.fromDataDir))) throw new Error("Data roots must be absolute");
  const dataDir = canonicalLocation(opts.dataDir);
  const channels = join(dataDir, "channels");
  const results: PathMigrationResult[] = [];
  if (!existsSync(channels)) return results;
  for (const channelId of readdirSync(channels).sort()) {
    if (!/^[a-zA-Z0-9_-]+$/.test(channelId)) {
      results.push({ channelId, status: "failed", error: "Invalid channel directory name" }); continue;
    }
    const paths = channelPaths(dataDir, channelId);
    const storeDir = join(paths.root, "durable");
    const dbPath = join(storeDir, "conversations.sqlite");
    const manifest = join(paths.attachments, "index.json");
    if (!existsSync(dbPath) && !existsSync(manifest)) continue;
    let owner: DatabaseSync | undefined;
    let storage: Awaited<ReturnType<typeof SqliteStorage.open>> | undefined;
    let database: Awaited<ReturnType<typeof openNodeSqliteDatabase>> | undefined;
    let backupDir: string | undefined;
    try {
      // A symlinked channel must not attach another channel or leave the configured data root.
      if (canonicalLocation(paths.root) !== paths.root) throw new Error("Channel directory must not redirect through a symlink");
      const binding = channelBinding({ channelRoot: paths.root, workspace: paths.workspace, storageDir: storeDir });
      mkdirSync(storeDir, { recursive: true, mode: 0o700 });
      owner = new DatabaseSync(join(storeDir, "owner.sqlite"));
      owner.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS owner (id INTEGER)");
      const oldRoot = opts.fromDataDir ? channelPaths(opts.fromDataDir, channelId).root : paths.root;
      const oldWorkspace = join(oldRoot, "workspace");
      let manifestUpdate: string | undefined;
      if (existsSync(manifest)) {
        const raw = readFileSync(manifest, "utf8");
        const entries = JSON.parse(raw) as { pathVersion?: number; originalPath: string; textPath: string }[];
        const legacy = entries.some(e => e.pathVersion === undefined);
        if (legacy && oldRoot !== paths.root && !opts.confirmChannels?.includes(channelId)) throw new Error("Legacy attachment relocation requires --confirm-channel " + channelId);
        const next = portableAttachmentManifest(paths, attachmentManifestEntries(paths, raw, oldRoot));
        if (next !== raw) manifestUpdate = next;
      }
      // Back up BEFORE even opening upstream storage (which can migrate its schema).
      backupDir = join(storeDir, "path-backups", randomUUID());
      mkdirSync(backupDir, { recursive: true, mode: 0o700 });
      if (existsSync(dbPath)) {
        const source = new DatabaseSync(dbPath, { readOnly: true });
        try { await backup(source, join(backupDir, "conversations.sqlite")); } finally { source.close(); }
      }
      if (existsSync(manifest)) writeFileSync(join(backupDir, "attachments-index.json"), readFileSync(manifest), { mode: 0o600 });
      const changes: StorageWrite[] = [];
      if (existsSync(dbPath)) {
        database = await openNodeSqliteDatabase(dbPath);
        await database.exec("PRAGMA synchronous=FULL");
        storage = await SqliteStorage.open(database);
        const record = await storage.findDocument({ kind: "slack.host", scope: { kind: "session" } }, "current", context);
        if (!record) throw new Error("Missing channel identity; refusing to invent one");
        const host = await storage.document(record.id, "current", context);
        if (!host || host.value.channelId !== channelId) throw new Error("Store channel identity mismatch");
        const value = host.value;
        if (value.pathVersion === undefined) {
          if (value.workspace !== binding.workspace && value.workspace !== oldWorkspace) throw new Error("Legacy workspace does not match the configured old channel layout");
          if (value.workspace !== binding.workspace && !opts.confirmChannels?.includes(channelId)) throw new Error("Legacy relocation cannot be verified: pass --from-data-dir and --confirm-channel " + channelId);
          changes.push({ type: "document.change", id: record.id, content: { kind: "base", version: host.version, value: { ...value, workspace: binding.workspaceRef, pathVersion: 2 } } });
        } else {
          validateHostBinding(value as { channelId: string; workspace: string; pathVersion: number }, channelId, binding);
        }
        // Agent cwd is only a hint (no Durable env); change current loadouts, not rewind/history/checkpoints.
        const conversations = [];
        let cursor: Cursor | undefined;
        do {
          const page = await storage.scanConversations({}, 200, cursor, context);
          conversations.push(...page.items); cursor = page.next;
        } while (cursor);
        for (const conversation of conversations) {
          const agentRecord = await storage.findDocument({ kind: "pi.agent", scope: { kind: "conversation", conversationId: conversation.id } }, "current", context);
          const agent = agentRecord && await storage.document(agentRecord.id, "current", context);
          if (!agent || agent.value.cwd === undefined || agent.value.cwd === binding.workspaceRef) continue;
          if (agent.value.cwd !== oldWorkspace && agent.value.cwd !== binding.workspace) throw new Error(`Conversation ${conversation.id} has an external cwd; inspect it before relocation`);
          changes.push({ type: "document.change", id: agentRecord!.id, content: { kind: "base", version: agent.version, value: { ...agent.value, cwd: binding.workspaceRef } } });
        }
        if (changes.length) {
          const committed = await storage.commit([changes], () => {}, context);
          if (committed.kind !== "stored") throw new Error("Path metadata transaction refused");
        }
      }
      // Separate atomic file replacement. If interrupted after the DB commit, rerunning finishes this phase.
      if (manifestUpdate !== undefined) {
        const temp = `${manifest}.${randomUUID()}.tmp`;
        writeFileSync(temp, manifestUpdate, { mode: 0o600 }); renameSync(temp, manifest);
      }
      results.push({ channelId, status: changes.length || manifestUpdate !== undefined ? "migrated" : "unchanged", backup: backupDir });
    } catch (error) {
      results.push({ channelId, status: "failed", ...(backupDir ? { backup: backupDir } : {}), error: error instanceof Error ? error.message : String(error) });
    } finally {
      let closeError: unknown;
      try { if (storage) await storage.close(context); else if (database) await database.close(); }
      catch (error) { closeError = error; }
      try { owner?.close(); } catch (error) { closeError ??= error; }
      if (closeError) {
        const result = results[results.length - 1]!;
        result.status = "failed";
        result.error = `${result.error ? result.error + "; " : ""}Closing migration resources failed: ${String(closeError)}. Inspect backups and rerun while stopped.`;
      }
    }
  }
  return results;
}
