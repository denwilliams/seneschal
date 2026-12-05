// Opt-in evidence: node website/screenshots-coordinator.mjs
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { build, root } from './build.mjs';
import { preview } from './preview.mjs';

await build();
const folder = resolve(root, '../docs/screenshots/channel-coordinator');
await mkdir(folder, { recursive: true });
const server = preview('/seneschal/');
await new Promise(done => server.listen(0, '127.0.0.1', done));
const browser = await chromium.launch({ headless: true });
try {
  const base = `http://127.0.0.1:${server.address().port}/seneschal/`;
  for (const [name, width, height] of [['desktop', 1440, 1000], ['mobile', 390, 844]]) {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
    await page.goto(base + 'features.html#conversation');
    await page.locator('#conversation').scrollIntoViewIfNeeded();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: resolve(folder, `conversation-${name}.png`) });
    await page.goto(base + 'getting-started.html');
    await page.getByRole('heading', { name: 'Give one channel a job' }).scrollIntoViewIfNeeded();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: resolve(folder, `setup-${name}.png`) });
    await page.close();
  }
} finally {
  await browser.close();
  await new Promise(done => server.close(done));
}
