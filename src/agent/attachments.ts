import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { assertLayoutDirectory, portableReference, regularLayoutFileExists, resolvePortable } from "../workspace/portable-paths.ts";
import type { ChannelPaths } from "../workspace/paths.ts";
import { MAX_ATTACHMENT_BYTES } from "./attachment-limits.ts";
import { extractText, type Extraction } from "./extract.ts";

/**
 * Files people attach, on their way to being readable.
 *
 * A Slack attachment arrives as bytes with a private URL, which is no use to
 * anything: the agent cannot open a PDF, and a model cannot be handed one. So
 * an attachment is split in two the moment it lands.
 *
 * - The **original** goes to `channels/<id>/attachments/`, outside the jail.
 *   It is the record — what the library keeps, and what settles an argument
 *   about a summary — so the agent must not be able to edit it between it
 *   arriving and it being filed.
 * - The **text** goes to `workspace/attachments/`, inside the jail, where the
 *   agent reads it with the same `read` it uses for everything else. No new
 *   tool, no bytes through the model, and paging for free.
 *
 * The manifest ties the two together, so `add_document` can be handed the path
 * the agent read and still file the file that arrived, with the extraction
 * metadata the harness already worked out rather than the model's account of
 * it.
 *
 * This directory is a staging area, not storage: it keeps the last
 * `KEEP_STAGED` attachments per channel and drops the rest. Anything worth
 * more than that is in the document library, which is the point of the
 * library.
 */

export interface StagedAttachment {
  /** Absolute path of the extracted text, inside the channel's workspace. */
  textPath: string;
  /** Absolute path of the file as uploaded, outside the jail. */
  originalPath: string;
  filename: string;
  mimeType?: string;
  bytes: number;
  chars: number;
  /** How the text was got out — see `extract.ts`. */
  via: string;
  approximate: boolean;
  truncated: boolean;
  /** Slack permalink, when there is one. */
  source?: string;
  /** Who attached it. */
  userId?: string;
  stagedAt: string;
}

const MANIFEST = "index.json";
const KEEP_STAGED = 40;

export function attachmentManifestPath(paths: ChannelPaths): string {
  return join(paths.attachments, MANIFEST);
}

function isReservedOriginalName(name: string): boolean {
  const lower = name.toLowerCase();
  // Include case variants for case-insensitive volumes, and both the old fixed
  // temporary name and per-replacement names.
  return lower === MANIFEST || (lower.startsWith(`${MANIFEST}.`) && lower.endsWith(".tmp"));
}

type AttachmentManifestEntry = StagedAttachment & { pathVersion?: number };

type StagingDirectory = "workspace/attachments" | "attachments";

function inStagingDir(ref: string, prefix: StagingDirectory): boolean {
  return ref.startsWith(`${prefix}/`) && !ref.slice(prefix.length + 1).includes("/");
}

/** The same check applies to a manifest entry and to a path we are about to stage. */
function resolveAttachmentReference(paths: ChannelPaths, ref: string, prefix: StagingDirectory): string {
  if (!inStagingDir(ref, prefix)) throw new Error("Attachment path is outside its staging directory; see docs/relocation.md");
  if (prefix === "attachments" && ref.slice(prefix.length + 1).toLowerCase() === MANIFEST) throw new Error("Attachment points to a reserved manifest path");
  const resolved = resolvePortable(paths.root, ref);
  if (portableReference(paths.root, resolved) !== ref) throw new Error("Attachment path redirects through a symlink; inspect the staging directory");
  return resolved;
}

/** On disk v2 paths are relative to ChannelPaths.root; the public tool API stays absolute. */
export function attachmentManifestEntries(paths: ChannelPaths, raw: string, legacyRoots: readonly string[] = [paths.root]): AttachmentManifestEntry[] {
  let entries: unknown;
  try { entries = JSON.parse(raw); }
  catch (error) { throw new Error("Invalid attachment manifest: expected JSON", { cause: error }); }
  if (!Array.isArray(entries)) throw new Error("Invalid attachment manifest: expected an array");
  return (entries as AttachmentManifestEntry[]).map(entry => {
    if (!entry || typeof entry.textPath !== "string" || typeof entry.originalPath !== "string") throw new Error("Invalid attachment manifest entry");
    if (entry.pathVersion !== undefined && entry.pathVersion !== 2) throw new Error("Unsupported attachment path version");
    const path = (value: string, prefix: StagingDirectory) => {
      if (entry.pathVersion !== 2 && !isAbsolute(value)) throw new Error("Invalid legacy attachment path");
      // Match an exact old staging location, not where a stale old path happens to resolve today.
      const ref = entry.pathVersion === 2 ? value : legacyRoots.map(root => relative(root, value))
        .find((ref, i) => inStagingDir(ref, prefix) && join(legacyRoots[i]!, ref) === value);
      return resolveAttachmentReference(paths, ref ?? "", prefix);
    };
    return { ...entry, textPath: path(entry.textPath, "workspace/attachments"), originalPath: path(entry.originalPath, "attachments") };
  });
}

function stagedAttachments(paths: ChannelPaths): StagedAttachment[] {
  assertLayoutDirectory(paths.attachments, "Attachment staging directory");
  const file = attachmentManifestPath(paths);
  if (!regularLayoutFileExists(file)) return [];
  return attachmentManifestEntries(paths, readFileSync(file, "utf-8"));
}

export function portableAttachmentManifest(paths: ChannelPaths, entries: StagedAttachment[]): string {
  return JSON.stringify(entries.map(entry => ({ ...entry, pathVersion: 2,
    textPath: portableReference(paths.root, entry.textPath), originalPath: portableReference(paths.root, entry.originalPath),
  })), null, 2);
}

/** Runtime and the offline migrator use the same exclusive temporary-file scheme. */
export function replaceAttachmentManifest(paths: ChannelPaths, contents: string): void {
  const file = attachmentManifestPath(paths);
  const tmp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(tmp, contents, { flag: "wx", mode: 0o600 });
  try { renameSync(tmp, file); }
  catch (error) { rmSync(tmp, { force: true }); throw error; }
}

/**
 * The attachment a path refers to, whether the caller names the text or the
 * original. The agent will name the text, because that is what it read.
 */
function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export function findStaged(paths: ChannelPaths, path: string): StagedAttachment | undefined {
  const wanted = canonicalPath(path);
  return stagedAttachments(paths).find(
    (a) => canonicalPath(a.textPath) === wanted || canonicalPath(a.originalPath) === wanted,
  );
}

/** Keep names boring: this becomes a filename in the agent's own workspace. */
function safeName(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? "attachment";
  const clean = base.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^[-.]+/, "").slice(0, 80);
  return clean || "attachment";
}

function unusedPath(dir: string, name: string): string {
  if (!existsSync(join(dir, name))) return join(dir, name);
  const dot = name.indexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const rest = dot > 0 ? name.slice(dot) : "";
  for (let n = 2; n < 1000; n++) {
    const candidate = `${stem}-${n}${rest}`;
    if (!existsSync(join(dir, candidate))) return join(dir, candidate);
  }
  return join(dir, `${stem}-${Date.now().toString(36)}${rest}`);
}

export interface StageInput {
  bytes: Uint8Array;
  filename: string;
  mimeType?: string;
  source?: string;
  userId?: string;
}

/**
 * Read a file and put both halves where they belong.
 *
 * Throws `UnreadableFile` when there is no text to be had, which is not a
 * failure of the harness — a scanned page really has no words in it — and is
 * reported to the conversation rather than logged and swallowed.
 */
export async function stageAttachment(
  paths: ChannelPaths,
  input: StageInput,
  now = new Date(),
): Promise<{ staged: StagedAttachment; extraction: Extraction }> {
  if (input.bytes.length > MAX_ATTACHMENT_BYTES) {
    throw new Error(`${input.filename} is over the ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MiB attachment limit, so it was not staged.`);
  }

  const extraction = await extractText(input.bytes, {
    filename: input.filename,
    ...(input.mimeType ? { mimeType: input.mimeType } : {}),
  });

  // Validate the layout and any existing manifest after the last await.
  assertLayoutDirectory(paths.workspace, "Workspace directory");
  assertLayoutDirectory(paths.attachmentText, "Attachment text staging directory");
  const entries = stagedAttachments(paths);

  const name = safeName(input.filename);
  const originalPath = unusedPath(paths.attachments, isReservedOriginalName(name) ? `attachment-${name}` : name);

  // `report.pdf.txt` keeps the original format visible, which is worth the
  // double extension — but `notes.txt.txt` is just silly.
  const textPath = unusedPath(
    paths.attachmentText,
    name.toLowerCase().endsWith(".txt") ? name : `${name}.txt`,
  );

  // Check the intended references before creating either payload. Deriving
  // these from canonical paths first would hide a redirected staging path.
  resolveAttachmentReference(paths, relative(paths.root, originalPath), "attachments");
  resolveAttachmentReference(paths, relative(paths.root, textPath), "workspace/attachments");

  const staged: StagedAttachment = {
    textPath,
    originalPath,
    filename: input.filename,
    ...(input.mimeType ? { mimeType: input.mimeType } : {}),
    bytes: input.bytes.length,
    chars: extraction.text.length,
    via: extraction.via,
    approximate: extraction.approximate,
    truncated: extraction.truncated,
    ...(input.source ? { source: input.source } : {}),
    ...(input.userId ? { userId: input.userId } : {}),
    stagedAt: now.toISOString(),
  };

  mkdirSync(paths.attachments, { recursive: true });
  mkdirSync(paths.attachmentText, { recursive: true });
  writeFileSync(originalPath, input.bytes, { flag: "wx" });
  writeFileSync(textPath, `${extraction.text}\n`, { flag: "wx" });
  replaceAttachmentManifest(paths, portableAttachmentManifest(paths, prune([...entries, staged])));
  return { staged, extraction };
}

/**
 * Drop the oldest staged files once there are too many.
 *
 * `data/` growing forever is the harness's standing problem, and a directory
 * that fills up with everything anybody ever attached is the fastest way to
 * make it worse. Filing a document copies it into the library, so what is
 * dropped here is what nobody thought was worth keeping.
 */
function prune(entries: StagedAttachment[]): StagedAttachment[] {
  if (entries.length <= KEEP_STAGED) return entries;
  const drop = entries.slice(0, entries.length - KEEP_STAGED);
  for (const old of drop) {
    rmSync(old.originalPath, { force: true });
    rmSync(old.textPath, { force: true });
  }
  return entries.slice(-KEEP_STAGED);
}
