// Render just the public nightly memory card: node website/screenshots-nightly-memory.mjs
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { build, root } from './build.mjs';
import { preview } from './preview.mjs';

await build();
const server = preview('/seneschal/');
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
let browser;
try {
  browser = await chromium.launch();
  const folder = resolve(root, '../docs/screenshots/nightly-memory-review');
  await mkdir(folder, { recursive: true });
  for (const [name, width, height] of [['desktop', 1440, 1000], ['mobile', 390, 844]]) {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
    await page.goto(`http://127.0.0.1:${server.address().port}/seneschal/features.html#dreams`);
    await page.locator('#dreams').screenshot({ path: resolve(folder, `website-${name}.png`), scale: 'css' });
    await page.close();
  }
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}
