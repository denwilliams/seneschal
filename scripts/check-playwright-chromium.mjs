import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

// CVE-2026-147994: Linux is affected below this version. This is a regression
// floor, not a substitute for checking current browser advisories on upgrades.
const minimum = '159.0.8154.58';

function checkVersion(label, output) {
  const version = output.match(/\b\d+\.\d+\.\d+\.\d+\b/)?.[0];
  if (!version) throw new Error(`${label}: no Chromium version in ${JSON.stringify(output)}`);
  const actual = version.split('.').map(Number);
  const required = minimum.split('.').map(Number);
  const firstDifference = actual.findIndex((part, i) => part !== required[i]);
  if (firstDifference !== -1 && actual[firstDifference] < required[firstDifference]) {
    throw new Error(`${label}: Chromium ${version} is below the ${minimum} security floor`);
  }
  console.log(`${label}: Chromium ${version}`);
}

const mode = process.argv[2];
const projects = {
  'configure-harness': '../package.json',
  harness: '../package.json',
  console: '../web/console2/package.json',
  website: '../website/package.json',
};
if (!Object.hasOwn(projects, mode)) {
  throw new Error('Usage: node scripts/check-playwright-chromium.mjs configure-harness|harness|console|website');
}
let requirePlaywright = createRequire(new URL(projects[mode], import.meta.url));
if (mode === 'console') requirePlaywright = createRequire(requirePlaywright.resolve('@playwright/test'));
const { chromium } = requirePlaywright('playwright');
const executablePath = chromium.executablePath();
const configDir = new URL('../.playwright/', import.meta.url);
const configPath = new URL('cli.config.json', configDir);

if (mode === 'harness') {
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  if (config.browser.launchOptions.executablePath !== executablePath) {
    throw new Error('QA config does not select the independently pinned Chromium executable');
  }
}
checkVersion(executablePath, execFileSync(executablePath, ['--version'], { encoding: 'utf8', timeout: 10_000 }));

if (mode === 'configure-harness') {
  const config = JSON.parse(readFileSync(new URL('playwright-qa.json', import.meta.url), 'utf8'));
  config.browser.launchOptions.executablePath = executablePath;
  mkdirSync(configDir, { recursive: true });
  writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n', { mode: 0o444, flag: 'wx' });
} else if (mode !== 'harness') {
  // Both CI suites launch the default headless browser (not the full Chrome
  // above). Check the running browser rather than its npm package metadata.
  const browser = await chromium.launch();
  try {
    checkVersion(`${mode} default headless browser`, browser.version());
  } finally {
    await browser.close();
  }
}
