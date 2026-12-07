import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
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
  if (!isAbsolute(opts.workspace) || !statSync(opts.workspace).isDirectory()) throw new Error("Workspace must be an existing absolute directory");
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

export function validateHostBinding(host: { channelId: string; workspace: string; pathVersion?: number }, channelId: string, binding: ReturnType<typeof channelBinding>): void {
  if (!host.channelId) return;
  if (host.channelId !== channelId) throw new Error("Store is bound to a different channel/workspace (channel identity mismatch)");
  if (host.pathVersion === 2) {
    const resolved = resolvePortable(binding.root, host.workspace);
    if (host.workspace !== binding.workspaceRef || resolved !== binding.workspace) throw new Error("Store is bound to a different channel/workspace");
  } else if (host.pathVersion !== undefined) {
    throw new Error(`Unsupported workspace path version ${host.pathVersion}`);
  } else {
    if (!isAbsolute(host.workspace)) throw new Error("Invalid legacy workspace identity");
    const same = existsSync(host.workspace) && canonicalLocation(host.workspace) === binding.workspace;
    throw new Error(same
      ? "Legacy absolute workspace metadata: stop the harness, back up, then run npm run migrate-paths (see docs/relocation.md)"
      : "Legacy relocation candidate, not an ownership rebind: stop and back up, then use npm run migrate-paths with --from-data-dir and --confirm-channel (see docs/relocation.md). Store is bound to a different channel/workspace");
  }
}
