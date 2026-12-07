import { randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

/** Resolve existing ancestors too: a missing leaf beneath an escaping symlink is not safe. */
export function canonicalLocation(path: string): string {
  if (!isAbsolute(path)) throw new Error("Path roots must be absolute, not relative to process cwd");
  try { lstatSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = dirname(path);
    if (parent === path) throw new Error(`Cannot resolve path root: ${path}`);
    return join(canonicalLocation(parent), basename(path));
  }
  // In particular, a dangling symlink is an error, not a safe missing leaf.
  return realpathSync(path);
}

function layoutEntry(path: string) {
  try { return lstatSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

/** Call on each fixed layout component, from the validated root down. Missing entries are allowed. */
export function assertLayoutDirectory(path: string, label: string): void {
  const entry = layoutEntry(path);
  if (entry && !entry.isDirectory()) throw new Error(`${label} must be a real directory (no symlink redirects): ${path}`);
}

/** Refuse aliases (including hard links), dangling links and non-regular entries. */
export function regularLayoutFileExists(path: string): boolean {
  const entry = layoutEntry(path);
  if (entry && (!entry.isFile() || entry.nlink !== 1)) throw new Error(`Expected a plain, single-link regular file (no symlinks or hard links): ${path}`);
  return entry !== undefined;
}

/** Trust only the operator-configured data root as an alias, not its channel layout. */
export function canonicalChannelsRoot(dataDir: string): string {
  if (!isAbsolute(dataDir)) throw new Error("Path roots must be absolute, not relative to process cwd");
  const root = join(canonicalLocation(resolve(dataDir)), "channels");
  if (canonicalLocation(root) !== root) throw new Error("Channels directory must not redirect through a symlink");
  return root;
}

export function assertConfiguredChannelRoot(dataDir: string, channelId: string): void {
  if (!channelId || channelId === "." || channelId === ".." || /[\\/\0]/.test(channelId)) throw new Error("Invalid channel directory name");
  const root = join(canonicalChannelsRoot(dataDir), channelId);
  if (canonicalLocation(root) !== root) throw new Error("Channel directory must not redirect through a symlink");
}

export function below(root: string, path: string): boolean {
  const ref = relative(root, path);
  return !!ref && ref !== ".." && !ref.startsWith("../") && !isAbsolute(ref);
}

/** References are anchored at the configured channel root, NEVER process cwd. */
export function portableReference(root: string, path: string): string {
  const anchor = canonicalLocation(root);
  const actual = canonicalLocation(path);
  if (!below(anchor, actual)) throw new Error(`Path escapes configured channel root: ${path}`);
  return relative(anchor, actual);
}

export function resolvePortable(root: string, ref: string): string {
  if (!ref || ref.includes("\\") || isAbsolute(ref) || ref.split(/[\\/]/).some(part => !part || part === "." || part === "..")) {
    throw new Error(`Invalid root-relative path: ${ref}`);
  }
  const path = resolve(root, ref);
  portableReference(root, path);
  return canonicalLocation(path);
}

export function channelBinding(opts: { channelRoot?: string; storageDir: string; workspace: string }) {
  // The public store API historically accepted sibling store/workspace directories.
  // Its explicit storageDir supplies the fallback anchor; production passes channelRoot.
  const root = canonicalLocation(opts.channelRoot ?? dirname(opts.storageDir));
  if (!isAbsolute(opts.workspace)) throw new Error("Workspace must be an existing absolute directory");
  assertLayoutDirectory(opts.workspace, "Workspace directory");
  assertLayoutDirectory(opts.storageDir, "Durable storage directory");
  const workspace = realpathSync(opts.workspace);
  const storageDir = canonicalLocation(opts.storageDir);
  const workspaceRef = portableReference(root, workspace);
  portableReference(root, storageDir);
  if (storageDir === workspace || below(workspace, storageDir) || below(storageDir, workspace)) {
    throw new Error("Durable storage must be outside the tool workspace (neither may contain the other)");
  }
  if (opts.channelRoot && (workspaceRef !== "workspace" || relative(root, storageDir) !== "durable")) {
    throw new Error("Configured channel root requires workspace/ and durable/ siblings; symlink escapes are not allowed");
  }
  return { root, workspace, storageDir, workspaceRef };
}

export const WORKSPACE_ID_FILE = ".seneschal-workspace-id";
const WORKSPACE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\n$/;

function readWorkspaceId(workspace: string): string | undefined {
  const marker = join(workspace, WORKSPACE_ID_FILE);
  if (!regularLayoutFileExists(marker)) return undefined;
  const fd = openSync(marker, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== 37) throw new Error(`Invalid workspace identity marker: ${marker}`);
    const content = readFileSync(fd, "utf8");
    if (!WORKSPACE_ID.test(content)) throw new Error(`Invalid workspace identity marker: ${marker}`);
    return content.trimEnd();
  } finally { closeSync(fd); }
}

/** Only for an unbound store or a verified legacy migration, under the owner lock. */
export function initializeWorkspaceId(workspace: string): string {
  const existing = readWorkspaceId(workspace);
  const id = existing ?? randomUUID();
  if (!existing) {
    const marker = join(workspace, WORKSPACE_ID_FILE);
    const temp = `${marker}.${randomUUID()}.tmp`;
    writeFileSync(temp, `${id}\n`, { flag: "wx", mode: 0o600, flush: true });
    try { renameSync(temp, marker); }
    catch (error) { unlinkSync(temp); throw error; }
  }
  // Persist the marker before committing the DB record that refers to it, even
  // on retry after an interruption between publishing and syncing the marker.
  const dir = openSync(workspace, constants.O_RDONLY);
  try { fsyncSync(dir); } finally { closeSync(dir); }
  return id;
}

export function validateHostBinding(host: { channelId?: unknown; workspace?: unknown; pathVersion?: unknown; workspaceId?: unknown }, channelId: string, binding: ReturnType<typeof channelBinding>): void {
  if (host.channelId !== channelId) throw new Error("Store is bound to a different channel/workspace (channel identity mismatch)");
  if (host.pathVersion === 2) {
    if (typeof host.workspace !== "string") throw new Error("Invalid root-relative workspace identity");
    const resolved = resolvePortable(binding.root, host.workspace);
    if (host.workspace !== binding.workspaceRef || resolved !== binding.workspace) throw new Error("Store is bound to a different channel/workspace");
    const workspaceId = readWorkspaceId(binding.workspace);
    if (!workspaceId || host.workspaceId !== workspaceId) {
      throw new Error("Workspace identity mismatch (missing or different marker); restore the correct intact workspace from the stopped backup (see docs/relocation.md)");
    }
  } else if (host.pathVersion !== undefined) {
    throw new Error(`Unsupported workspace path version ${host.pathVersion}`);
  } else {
    if (typeof host.workspace !== "string" || !isAbsolute(host.workspace)) throw new Error("Invalid legacy workspace identity");
    const same = existsSync(host.workspace) && canonicalLocation(host.workspace) === binding.workspace;
    throw new Error(same
      ? "Legacy absolute workspace metadata: stop the harness, back up, then run the migrate-paths CLI (see docs/relocation.md)"
      : "Legacy relocation candidate, not an ownership rebind: stop and back up, then use the migrate-paths CLI with --from-data-dir and --confirm-channel (see docs/relocation.md). Store is bound to a different channel/workspace");
  }
}
