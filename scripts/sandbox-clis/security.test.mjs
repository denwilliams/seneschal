// Run after npm ci --ignore-scripts: no browser, native build or external downloads required.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";

const require = createRequire(import.meta.url);
const camoufoxRequire = createRequire(require.resolve("camoufox-js"));
const AdmZip = camoufoxRequire("adm-zip");
const dir = mkdtempSync(join(tmpdir(), "camoufox-zip-regression-"));
// Set before loading the real installer: never touch an installed browser or user cache.
process.env.CAMOUFOX_INSTALL_DIR = join(dir, "browser");
const { CamoufoxFetcher, INSTALL_DIR, installedVerStr, launchPath } = await import("camoufox-js/dist/pkgman.js");
const { downloadAndExtract, confirmPaths } = await import("camoufox-js/dist/addons.js");
after(() => rmSync(dir, { recursive: true, force: true }));

function archive(name, data, mode = 0o100755) {
  const zip = new AdmZip();
  zip.addFile(name, Buffer.from(data), "", mode);
  return zip.toBuffer();
}

async function serve(t, data) {
  const server = createServer((_req, res) => res.end(data));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}/fixture.zip`;
}

function centralOffset(buffer) {
  const offset = buffer.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  assert.ok(offset >= 0);
  return offset;
}

test("only Camoufox's ZIP dependency is overridden, at the combined advisory floor", () => {
  const manifest = JSON.parse(readFileSync(new URL("package.json", import.meta.url)));
  assert.deepEqual(manifest.overrides, { "camoufox-js": { "adm-zip": "0.6.1" } });
  assert.equal(camoufoxRequire("adm-zip/package.json").version, "0.6.1");
  assert.equal(require("camoufox-js/package.json").version, "0.11.2");
  assert.equal(require("camoufox-cli/package.json").version, "0.7.6");
});

test("Camoufox downloads, extracts and installs a browser archive using the patched API", async (t) => {
  const url = await serve(t, archive("camoufox-bin", "browser fixture"));
  class FixtureFetcher extends CamoufoxFetcher {
    async getAsset() {
      return this.checkAsset({ name: `camoufox-135.0-beta.24-${process.platform === "darwin" ? "mac" : "lin"}.${this.arch}.zip`, browser_download_url: url });
    }
  }
  await new FixtureFetcher().install();
  assert.equal(readFileSync(launchPath(), "utf8"), "browser fixture");
  assert.equal(installedVerStr(), "135.0-beta.24");
  assert.ok(statSync(launchPath()).mode & 0o111);
  assert.equal(INSTALL_DIR, join(dir, "browser"));
});

test("Camoufox downloads and extracts an addon through its real consumer API", async (t) => {
  const url = await serve(t, archive("manifest.json", JSON.stringify({ manifest_version: 2 })));
  const target = join(dir, "addon");
  await downloadAndExtract(url, target, "fixture");
  confirmPaths([target]);
  assert.deepEqual(JSON.parse(readFileSync(join(target, "manifest.json"))), { manifest_version: 2 });
});

test("ZIP extraction strips SUID/SGID permission bits", () => {
  const zip = new AdmZip(archive("executable", "fixture", 0o106755));
  const target = join(dir, "permissions");
  zip.extractAllTo(target, true, true);
  assert.equal(statSync(join(target, "executable")).mode & 0o6000, 0);
});

for (const declaredSize of [0, 1]) {
  test(`ZIP inflation is bounded when the declared size is ${declaredSize}`, async () => {
    const buffer = archive("data", "x".repeat(4096));
    buffer.writeUInt32LE(declaredSize, centralOffset(buffer) + 24);
    assert.throws(() => new AdmZip(buffer).getEntries()[0].getData(), /larger than|exceed|length/i);
    const error = await new Promise((resolve) => new AdmZip(buffer).getEntries()[0].getDataAsync((_data, error) => resolve(error)));
    assert.ok(error instanceof Error);
    assert.match(error.message, /declared uncompressed size/);
  });
}

test("an inflated declared size does not force an allocation or pad the output", () => {
  const buffer = archive("data", "tiny fixture");
  buffer.writeUInt32LE(0x7fffffff, centralOffset(buffer) + 24);
  assert.equal(new AdmZip(buffer).getEntries()[0].getData().toString(), "tiny fixture");
});

test("malformed deflate data is returned as an async error, not an uncaught exception", async () => {
  const buffer = archive("data", "fixture".repeat(100));
  const dataOffset = 30 + buffer.readUInt16LE(26) + buffer.readUInt16LE(28);
  buffer[dataOffset] = 0x07; // reserved DEFLATE block type
  const error = await new Promise((resolve) => new AdmZip(buffer).getEntries()[0].getDataAsync((_data, error) => resolve(error)));
  assert.ok(error instanceof Error);
  assert.match(error.message, /invalid block type/);
});
