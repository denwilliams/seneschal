import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { backup, DatabaseSync } from "node:sqlite";
import { isAbsolute, join, resolve } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Cursor, StorageWrite } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { channelPaths } from "./paths.ts";
import { assertLayoutDirectory, canonicalChannelsRoot, canonicalLocation, channelBinding, initializeWorkspaceId, regularLayoutFileExists, validateHostBinding } from "./portable-paths.ts";
import { assertSqliteFiles, durableFiles, lockDurableFiles } from "./durable-files.ts";
import { attachmentManifestEntries, portableAttachmentManifest } from "../agent/attachments.ts";

export interface PathMigrationOptions {
  dataDir: string;
  /** Required offline operator assertion. No Harness or scheduler is constructed here. */
  stopped: boolean;
  /** Old canonical data root (or an existing alias for it), supplied explicitly. */
  fromDataDir?: string;
  /** Previous configured data-root spelling when it differed from the canonical root. */
  fromDataDirAlias?: string;
  /** Exact channel IDs whose ambiguous legacy relocation the operator confirms. */
  confirmChannels?: readonly string[];
}
export interface PathMigrationResult { channelId: string; status: "migrated" | "unchanged" | "failed"; backup?: string; error?: string }

/** Per-channel atomic DB commit, preceded by a consistent SQLite backup. Partial runs are repeatable. */
export async function migrateWorkspacePaths(opts: PathMigrationOptions): Promise<PathMigrationResult[]> {
  if (!opts.stopped) throw new Error("Stop all harness processes and sandbox commands, take a whole-data backup, then pass --stopped");
  if ([opts.dataDir, opts.fromDataDir, opts.fromDataDirAlias].some(dir => dir !== undefined && !isAbsolute(dir))) throw new Error("Data roots must be absolute");
  const dataDir = canonicalLocation(resolve(opts.dataDir));
  const channels = canonicalChannelsRoot(dataDir);
  const fromDataDir = opts.fromDataDir && canonicalLocation(resolve(opts.fromDataDir));
  if (opts.fromDataDirAlias) {
    if (!fromDataDir || fromDataDir === dataDir) throw new Error("--from-data-dir-alias requires a distinct old data root via --from-data-dir");
    const alias = canonicalLocation(resolve(opts.fromDataDirAlias));
    if (existsSync(alias) && alias !== fromDataDir) throw new Error("--from-data-dir-alias must refer to the old data root");
  }
  const results: PathMigrationResult[] = [];
  if (!existsSync(channels)) return results;
  for (const entry of readdirSync(channels, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    // Ordinary files such as the registry index are not channels. Check symlinks explicitly.
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const channelId = entry.name;
    if (!/^[a-zA-Z0-9_-]+$/.test(channelId)) {
      results.push({ channelId, status: "failed", error: "Invalid channel directory name" }); continue;
    }
    let owner: DatabaseSync | undefined;
    let storage: Awaited<ReturnType<typeof SqliteStorage.open>> | undefined;
    let database: Awaited<ReturnType<typeof openNodeSqliteDatabase>> | undefined;
    let backupDir: string | undefined;
    try {
      const paths = channelPaths(dataDir, channelId);
      const storeDir = join(paths.root, "durable");
      const manifest = join(paths.attachments, "index.json");
      assertLayoutDirectory(paths.attachments, "Attachment staging directory");
      const hasManifest = regularLayoutFileExists(manifest);
      if (!durableFiles(storeDir).hasDatabase && !hasManifest) continue;
      const binding = channelBinding({ channelRoot: paths.root, workspace: paths.workspace, storageDir: storeDir });
      const backupRoot = join(binding.storageDir, "path-backups");
      assertLayoutDirectory(backupRoot, "Migration backup directory");
      const locked = lockDurableFiles(binding.storageDir);
      owner = locked.owner;
      const { hasDatabase, dbPath } = locked;
      const oldPaths = fromDataDir ? channelPaths(fromDataDir, channelId) : paths;
      if (canonicalLocation(oldPaths.workspace) !== oldPaths.workspace) throw new Error("Old workspace directory must not redirect through a symlink");
      const moved = oldPaths.root !== paths.root;
      const confirmed = opts.confirmChannels?.includes(channelId);
      const currentRoots = [paths.root, join(opts.dataDir, "channels", channelId)];
      const formerRoots = [oldPaths.root, ...[opts.fromDataDir, opts.fromDataDirAlias].flatMap(root => root ? [join(root, "channels", channelId)] : [])];
      const legacyRoots = [...currentRoots, ...formerRoots];
      let manifestUpdate: string | undefined;
      const rawManifest = hasManifest ? readFileSync(manifest, "utf8") : undefined;
      if (rawManifest !== undefined) {
        const entries = JSON.parse(rawManifest) as { pathVersion?: number; originalPath: string; textPath: string }[];
        const legacy = entries.some(e => e.pathVersion === undefined);
        if (legacy && moved && !confirmed) throw new Error("Legacy attachment relocation requires --confirm-channel " + channelId);
        const next = portableAttachmentManifest(paths, attachmentManifestEntries(paths, rawManifest, legacyRoots));
        if (next !== rawManifest) manifestUpdate = next;
      }
      // Back up BEFORE even opening upstream storage (which can migrate its schema).
      assertLayoutDirectory(backupRoot, "Migration backup directory");
      mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
      backupDir = mkdtempSync(join(backupRoot, "paths-")); // exclusive, mode 0700
      if (hasDatabase) {
        const destination = join(backupDir, "conversations.sqlite");
        if (assertSqliteFiles(destination)) throw new Error("Migration backup destination already exists");
        const source = new DatabaseSync(dbPath, { readOnly: true });
        try { await backup(source, destination); } finally { source.close(); }
      }
      if (rawManifest !== undefined) writeFileSync(join(backupDir, "attachments-index.json"), rawManifest, { flag: "wx", mode: 0o600 });
      const changes: StorageWrite[] = [];
      if (hasDatabase) {
        if (!durableFiles(binding.storageDir).hasDatabase) throw new Error("Store disappeared during migration; ensure all file writers are stopped");
        database = await openNodeSqliteDatabase(dbPath);
        await database.exec("PRAGMA synchronous=FULL");
        storage = await SqliteStorage.open(database);
        const record = await storage.findDocument({ kind: "slack.host", scope: { kind: "session" } }, "current", context);
        if (!record) throw new Error("Missing channel identity; refusing to invent one");
        const host = await storage.document(record.id, "current", context);
        if (!host || host.value.channelId !== channelId) throw new Error("Store channel identity mismatch");
        const value = host.value;
        if (value.pathVersion === undefined) {
          // An explicit former alias may match references, never the canonical store identity.
          if (value.workspace !== binding.workspace && value.workspace !== oldPaths.workspace) throw new Error("Legacy workspace does not match the configured old channel layout");
          if (value.workspace !== binding.workspace && !confirmed) throw new Error("Legacy relocation cannot be verified: pass --from-data-dir and --confirm-channel " + channelId);
        } else {
          validateHostBinding(value, channelId, binding);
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
          if (!currentRoots.some(root => agent.value.cwd === join(root, "workspace"))) {
            if (!formerRoots.some(root => agent.value.cwd === join(root, "workspace"))) throw new Error(`Conversation ${conversation.id} has an external cwd; inspect it before relocation`);
            if (moved && !confirmed) throw new Error("Legacy cwd relocation requires --confirm-channel " + channelId);
          }
          changes.push({ type: "document.change", id: agentRecord!.id, content: { kind: "base", version: agent.version, value: { ...agent.value, cwd: binding.workspaceRef } } });
        }
        if (value.pathVersion === undefined) {
          // Install the workspace half first. If the DB commit never lands, retry
          // reuses that marker after repeating the original legacy ownership checks.
          const workspaceId = initializeWorkspaceId(binding.workspace);
          changes.push({ type: "document.change", id: record.id, content: { kind: "base", version: host.version, value: { ...value, workspace: binding.workspaceRef, pathVersion: 2, workspaceId } } });
        }
        if (changes.length) {
          const committed = await storage.commit([changes], () => {}, context);
          if (committed.kind !== "stored") throw new Error("Path metadata transaction refused");
        }
      }
      // Separate atomic file replacement. If interrupted after the DB commit, rerunning finishes this phase.
      if (manifestUpdate !== undefined) {
        const temp = `${manifest}.${randomUUID()}.tmp`;
        writeFileSync(temp, manifestUpdate, { flag: "wx", mode: 0o600 }); renameSync(temp, manifest);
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
