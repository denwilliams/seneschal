// Opt-in captures of public, static copy only; no runtime data or private UI.
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { build, root } from './build.mjs';
import { preview } from './preview.mjs';

await build();
const server = preview('/seneschal/');
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const folder = resolve(root, '../docs/screenshots/website');
await mkdir(folder, { recursive: true });
let browser;
try {
  browser = await chromium.launch();
  for (const [name, width, height] of [['desktop', 1440, 1000], ['mobile', 390, 844]]) {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
    await page.goto(`http://127.0.0.1:${server.address().port}/seneschal/features.html#recovery`);
    const card = page.locator('#recovery');
    await card.scrollIntoViewIfNeeded();
    const capture = name === 'desktop' ? card : page;
    await capture.screenshot({ path: resolve(folder, `recovery-${name}.png`) });
    await page.close();
  }
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}
