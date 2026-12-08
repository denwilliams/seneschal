// Feed to both images' final runtime with --input-type=module and --network none.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { brotliCompressSync, brotliDecompressSync } from "node:zlib";

const { node, brotli, sqlite } = process.versions;
console.log(`Node ${node}, Brotli ${brotli}, SQLite ${sqlite}`);
assert.match(brotli, /^\d+\.\d+\.\d+$/);
const [major, minor, patch] = brotli.split(".").map(Number);
assert.ok(major > 1 || (major === 1 && (minor > 2 || (minor === 2 && patch >= 1))), "Brotli 1.2.1+ required");
const payload = Buffer.from("offline runtime smoke");
assert.deepEqual(brotliDecompressSync(brotliCompressSync(payload)), payload);

const db = new DatabaseSync(":memory:", { timeout: 500 });
try {
  assert.equal(db.prepare("SELECT 1 AS ok").get().ok, 1);
} finally {
  db.close();
}
