// Narrow host admission hook for Pi Durable 1.8.0. Remove when upstream can
// park selected tasks without running their phase or changing their checkpoint.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const root = dirname(require.resolve('@earendil-works/pi-durable/package.json'));
const hash = text => createHash('sha256').update(text).digest('hex');
const patches = [
  ['harness.js', 'd609227fdad775947555702fa75acccdee5300978f0ecc172b9e08eb26c548b5', [
    ['registry: options.registry,\n            models:', 'registry: options.registry,\n            taskAdmission: options.taskAdmission,\n            models:'],
    ['    resume() {\n', '    get taskAdmissionEnabled() { return this.#tasks.taskAdmissionEnabled === true; }\n    resume() {\n'],
  ]],
  ['scheduler.js', 'bb028e6d009b71d75db9de729a96dd05e4e01b896c6d3e6719a30983d106428f', [
    ['    #runnable = new Set();', '    #runnable = new Set();\n    #taskAdmission;\n    get taskAdmissionEnabled() { return this.#taskAdmission !== undefined; }'],
    ['this.#readOnly = options.readOnly === true;', 'this.#readOnly = options.readOnly === true;\n        this.#taskAdmission = options.taskAdmission ?? (() => true);'],
    ['if (this.#asleep(record, now) && record.state.until !== undefined)', 'if (this.#taskAdmission(record) && this.#asleep(record, now) && record.state.until !== undefined)'],
    ['    #runsNow(now) {\n        let snapshot;\n        let snapshotFailed = false;\n        for (const record of this.#live.values()) {',
      '    #runsNow(now) {\n        let snapshot;\n        let snapshotFailed = false;\n        for (const record of this.#live.values()) {\n            if (!this.#taskAdmission(record)) continue;'],
    // Keep held IDs in #runnable: resume() kicks another pass after the host
    // changes admission. The check precedes migration, faulting and invocation.
    ['for (const { record, woke } of plan.ready) {', 'for (const { record, woke } of plan.ready) {\n                    if (!this.#taskAdmission(record)) continue;'],
  ]],
];

const changes = patches.map(([name, original, replacements]) => {
  const path = join(root, 'dist/harness', name);
  const current = readFileSync(path, 'utf8');
  let patched = current;
  if (hash(current) !== original) {
    // Reconstruct and check the exact original when npm runs postinstall again.
    for (const [before, after] of [...replacements].reverse()) patched = patched.replace(after, before);
    if (hash(patched) !== original) throw new Error(`Review/update the Pi Durable admission patch for ${name}`);
    return [];
  }
  for (const [before, after] of replacements) {
    if (patched.split(before).length !== 2) throw new Error(`Ambiguous admission patch in ${name}`);
    patched = patched.replace(before, after);
  }
  return [[path, patched]];
});
for (const [path, patched] of changes.flat()) writeFileSync(path, patched);
