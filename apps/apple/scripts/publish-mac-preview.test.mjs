import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const publisher = fileURLToPath(new URL('./publish-mac-preview.sh', import.meta.url));
const archive = 'Seneschal-macOS-arm64.zip';
const sha = 'a'.repeat(40);
const repo = 'example/fixture';
const api = `repos/${repo}`;
const source = `https://github.com/${repo}/commit/${sha}`;
const run = `https://github.com/${repo}/actions/runs/12345`;
const tag = 'mac-preview-42.2';
const release = (tag_name, flags = {}) => ({ tag_name, prerelease: true, draft: false, ...flags });

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mac-preview-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, 'calls');
  const assets = [archive, 'SHA256SUMS.txt', 'build-info.txt'];
  const payload = 'synthetic archive';
  writeFileSync(join(dir, archive), payload);
  writeFileSync(join(dir, assets[1]), `${createHash('sha256').update(payload).digest('hex')}  ${archive}\n`);
  writeFileSync(join(dir, assets[2]), `Source commit: ${sha}\nSource: ${source}\nWorkflow run: ${run}\n`);
  // The only gh on PATH used by the script is this fixture; no GitHub token is passed.
  writeFileSync(join(dir, 'gh'), `#!${process.execPath}
const { appendFileSync } = require('node:fs');
const args = process.argv.slice(2);
const { pages, comparison, existingTag, failList, failCreate } = JSON.parse(process.env.SCENARIO);
appendFileSync(process.env.CALL_LOG, JSON.stringify(args) + '\\n');
if (args[0] === 'api' && args[1] === '--paginate') {
  for (const page of pages) console.log(JSON.stringify(page));
  if (failList) process.exit(1);
} else if (args[0] === 'api' && args[1].includes('/compare/')) {
  console.log(comparison[args[1]] ?? 'ahead');
} else if (args[0] === 'api' && args[1].includes('/git/matching-refs/tags/')) {
  console.log(existingTag);
} else if (args[0] === 'release' && args[1] === 'create') {
  if (failCreate) process.exit(1);
} else {
  throw new Error('Unexpected call: ' + JSON.stringify(args));
}
`, { mode: 0o755 });
  return {
    dir,
    assets,
    run(scenario = {}, context = {}) {
      writeFileSync(log, '');
      const result = spawnSync('bash', [publisher, dir], {
        encoding: 'utf8',
        env: {
          PATH: `${dir}:${process.env.PATH}`, CALL_LOG: log,
          SCENARIO: JSON.stringify({ pages: [[]], comparison: {}, existingTag: false, ...scenario }),
          GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: repo,
          GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'push', GITHUB_SHA: sha,
          GITHUB_RUN_NUMBER: '42', GITHUB_RUN_ATTEMPT: '2', GITHUB_RUN_ID: '12345',
          ...context,
        },
      });
      assert.ifError(result.error);
      const calls = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
      return { ...result, calls, mutations: calls.filter(args => args[0] === 'release') };
    },
  };
}

test('publishes three direct assets from a trusted main run without claiming Latest', t => {
  const f = fixture(t);
  const result = f.run({ pages: [[release('mac-preview-42.1', { draft: true })],
    [release('mac-preview-9.1'), release('mac-preview-41.1'), release('mac-preview-100.1', { prerelease: false })]] },
  { GITHUB_EVENT_NAME: 'workflow_dispatch' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls.slice(0, 4).map(args => args.slice(0, 2)), [
    ['api', '--paginate'], ['api', `${api}/compare/mac-preview-41.1...${sha}`],
    ['api', `${api}/compare/${sha}...main`], ['api', `${api}/git/matching-refs/tags/${tag}`],
  ]);
  assert.equal(result.mutations.length, 1);
  const args = result.mutations[0];
  assert.deepEqual(args.slice(0, -1), ['release', 'create', tag, ...f.assets,
    '--repo', repo, '--target', sha, '--title', 'Mac preview · Apple Silicon · build 42',
    '--prerelease', '--latest=false', '--notes']);
  const notes = args.at(-1);
  for (const text of [source, run, 'not Apple-notarized', 'Gatekeeper']) assert.ok(notes.includes(text));
});

for (const [label, context] of [
  ['pull requests even with a main ref', { GITHUB_EVENT_NAME: 'pull_request' }],
  ['manual dispatch on a branch', { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/feature' }],
  ['manual dispatch of a tag', { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/tags/main' }],
]) {
  test(`rejects ${label} before any GitHub calls`, t => {
    const result = fixture(t).run({}, context);
    assert.equal(result.status, 1);
    assert.deepEqual(result.calls, []);
  });
}

for (const [label, damage, message] of [
  ['missing asset', dir => unlinkSync(join(dir, 'build-info.txt')), /Missing or invalid asset/],
  ['mismatched ZIP checksum', dir => writeFileSync(join(dir, archive), 'changed'), /checksum mismatch/],
  ['wrong run metadata', dir => writeFileSync(join(dir, 'build-info.txt'), `Source commit: ${sha}\nSource: ${source}\n`), /does not identify this commit and run/],
]) {
  test(`rejects ${label} before any GitHub calls`, t => {
    const f = fixture(t);
    damage(f.dir);
    const result = f.run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
    assert.deepEqual(result.calls, []);
  });
}

for (const [label, scenario] of [
  ['an already published run', { pages: [[release('mac-preview-42.1')]] }],
  ['an older run than the existing preview', { pages: [[], [release('mac-preview-100.1')]] }],
  ['a commit older than the existing preview', { pages: [[release('mac-preview-41.1')]], comparison: { [`${api}/compare/mac-preview-41.1...${sha}`]: 'behind' } }],
  ['a commit no longer on main', { comparison: { [`${api}/compare/${sha}...main`]: 'diverged' } }],
]) {
  test(`skips ${label} with a visible notice`, t => {
    const result = fixture(t).run(scenario);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /::notice::/);
    assert.deepEqual(result.mutations, []);
  });
}

test('does not reuse a tag or proceed after a release listing error', t => {
  for (const scenario of [{ existingTag: true }, { failList: true }]) {
    const result = fixture(t).run(scenario);
    assert.equal(result.status, 1);
    assert.deepEqual(result.mutations, []);
  }
});

test('propagates publication failure with no edits or deletes of existing releases', t => {
  const result = fixture(t).run({ failCreate: true });
  assert.equal(result.status, 1);
  assert.deepEqual(result.mutations.map(args => args.slice(0, 3)), [['release', 'create', tag]]);
});
