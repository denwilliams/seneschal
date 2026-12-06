// Opt-in public-only evidence: node website/screenshots-spoken-replies.mjs
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { build, root } from './build.mjs';
import { preview } from './preview.mjs';

await build();
const folder = resolve(root, '../docs/screenshots/spoken-replies');
await mkdir(folder, { recursive: true });
const server = preview('/seneschal/');
await new Promise(done => server.listen(0, '127.0.0.1', done));
const browser = await chromium.launch({ headless: true });
try {
  for (const [name, width, height] of [['desktop', 1440, 580], ['mobile', 390, 844]]) {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
    await page.goto(`http://127.0.0.1:${server.address().port}/seneschal/features.html#native-spoken-replies`);
    await page.locator('#native-spoken-replies').scrollIntoViewIfNeeded();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: resolve(folder, `website-${name}.png`) });
    await page.close();
  }
} finally {
  await browser.close();
  await new Promise(done => server.close(done));
}
