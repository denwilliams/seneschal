// Feed to the sandbox image's Node with --input-type=module, --network none and env -i.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

assert.notEqual(process.getuid(), 0, "smoke must run as an unprivileged runtime user");
const home = mkdtempSync(join(tmpdir(), "camoufox-smoke-"));
process.env.HOME = home;
process.env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = "1";
const require = createRequire("/opt/sandbox-clis/package.json");
let browser;
try {
  const Database = require("better-sqlite3");
  const db = new Database(":memory:");
  try {
    assert.deepEqual(db.prepare("SELECT 1 AS ok").get(), { ok: 1 });
  } finally { db.close(); }
  const { Camoufox } = await import(require.resolve("camoufox-js"));
  browser = await Camoufox({ headless: true, geoip: false });
  const page = await browser.newPage();
  await page.setContent("<title>ZIP remediation smoke</title><h1>offline browser works</h1>");
  assert.equal(await page.title(), "ZIP remediation smoke");
  assert.equal(await page.locator("h1").textContent(), "offline browser works");
  const png = await page.screenshot();
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  console.log("Non-root offline Camoufox/native SQLite smoke passed.");
} finally {
  try { await browser?.close(); }
  finally { rmSync(home, { recursive: true, force: true }); }
}
