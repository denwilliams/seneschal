import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { assertLayoutDirectory, regularLayoutFileExists } from "./portable-paths.ts";

/** SQLite can open or recover sidecars itself, including when the main DB is read-only. */
export function assertSqliteFiles(path: string): boolean {
  const present = regularLayoutFileExists(path);
  for (const suffix of ["-journal", "-wal", "-shm"]) regularLayoutFileExists(path + suffix);
  return present;
}

export function durableFiles(dir: string) {
  assertLayoutDirectory(dir, "Durable storage directory");
  const ownerPath = join(dir, "owner.sqlite");
  const dbPath = join(dir, "conversations.sqlite");
  assertSqliteFiles(ownerPath);
  const hasDatabase = assertSqliteFiles(dbPath);
  return { ownerPath, dbPath, hasDatabase };
}

/** Lock the exact validated store layout. The OS releases this transaction on process exit. */
export function lockDurableFiles(dir: string) {
  durableFiles(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { ownerPath } = durableFiles(dir);
  const owner = new DatabaseSync(ownerPath);
  try {
    owner.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS owner (id INTEGER)");
    return { owner, ...durableFiles(dir) };
  } catch (error) {
    owner.close();
    throw error;
  }
}
