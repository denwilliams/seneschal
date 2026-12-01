import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse, stringify } from "yaml";
import { inspectOperatorConfig, patchOperatorConfig, readOperatorConfig, saveOperatorConfig, validateOperatorConfig, type OperatorConfig } from "./operator.ts";
import { parseConfigText } from "./load.ts";
import { ChannelRegistry } from "../workspace/registry.ts";
import { resolveChannel } from "../workspace/resolve.ts";

const builtin = { threadBackfill: 50, channelBackfill: 0, dmBackfill: 20 };
const original = `# Synthetic fixture only
name: Example
defaults:
  model: deepseek-v4-pro # unrelated comment
  context:
    threadBackfill: 30 # keep sibling
    dmBackfill: 0
  preferences: \u0024{EXAMPLE_PREFERENCES}
channels:
  general:
    context:
      threadBackfill: 0 # explicit off
      dmBackfill: 10
  project:
    description: Inherits history policy
`;
const scopes = [["defaults", "context"], ["channels", "general", "context"]];

test("context inspection separates configured zero, built-ins and unexpanded unsupported references", () => {
  const form = inspectOperatorConfig(original);
  assert.deepEqual(form.contextDefaults, builtin);
  assert.deepEqual(form.defaults.context, { basic: true, values: { threadBackfill: 30, dmBackfill: 0 }, unsupported: [] });
  assert.deepEqual(form.channels[0]!.context.values, { threadBackfill: 0, dmBackfill: 10 });
  assert.deepEqual(form.channels[1]!.context.values, {});
  assert.deepEqual(inspectOperatorConfig("name: Example").defaults.context.values, {});
  for (const mapping of ["[]", "scalar", "'\u0024{CONTEXT_MAPPING}'"]) {
    assert.equal(inspectOperatorConfig("defaults: {context: " + mapping + "}").defaults.context.basic, false);
  }
  const unusual = inspectOperatorConfig("defaults: {context: {threadBackfill: '\u0024{COUNT}', channelBackfill: [1], dmBackfill: '12'}}");
  assert.deepEqual(unusual.defaults.context.unsupported, Object.keys(builtin));
});

test("every context field supports typed set, zero, unset and re-add at both scopes, retaining unrelated bytes", () => {
  for (const scope of scopes) for (const key of Object.keys(builtin)) {
    const path = [...scope, key];
    const changed = patchOperatorConfig(original, [{ path, value: 7 }, { path, value: 0 }]);
    const expected = parse(original);
    const mapping = scope[0] === "defaults" ? expected.defaults.context : expected.channels.general.context;
    mapping[key] = 0;
    assert.deepEqual(parse(changed), expected);
    assert.match(changed, /model: deepseek-v4-pro # unrelated comment/);
    assert.match(changed, /preferences: \$\{EXAMPLE_PREFERENCES\}/);
    if (!(scope[0] === "defaults" && key === "threadBackfill")) assert.match(changed, /threadBackfill: 30 # keep sibling/);
    const removed = patchOperatorConfig(changed, [{ path, remove: true }]);
    delete mapping[key];
    assert.deepEqual(parse(removed), expected);
    assert.equal((scope[0] === "defaults" ? inspectOperatorConfig(removed).defaults : inspectOperatorConfig(removed).channels[0]!).context.values[key], undefined);
    assert.doesNotThrow(() => patchOperatorConfig(removed, [{ path, value: 8 }]));
  }
  for (const text of ["name: Example\nchannels: {general: {}}\n", "defaults:\n  context: # unset\nchannels:\n  general:\n", "defaults: {context: {}}\nchannels: {general: {context: {}}}\n"]) for (const scope of scopes) {
    const path = [...scope, "channelBackfill"];
    assert.equal(patchOperatorConfig(text, [{ path, remove: true }]), text);
    const changed = patchOperatorConfig(text, [{ path, value: 0 }, { path, remove: true }, { path, value: 0 }]);
    assert.equal((scope[0] === "defaults" ? inspectOperatorConfig(changed).defaults : inspectOperatorConfig(changed).channels[0]!).context.values.channelBackfill, 0);
  }
});

test("context form edits and full validation reject wrong types, non-finite and nonnegative-integer violations", () => {
  for (const scope of scopes) for (const key of Object.keys(builtin)) {
    for (const value of [-1, 0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, "0", "12", "", true, null, [], {}]) {
      assert.throws(() => patchOperatorConfig(original, [{ path: [...scope, key], value }]), /numeric nonnegative integer/);
      const raw = { defaults: {}, channels: { general: {} } } as any;
      (scope[0] === "defaults" ? raw.defaults : raw.channels.general).context = { [key]: value };
      // The startup loader intentionally normalises raw YAML null to unset; form JSON must still reject it.
      if (value === null) assert.doesNotThrow(() => validateOperatorConfig(stringify(raw)));
      else assert.throws(() => validateOperatorConfig(stringify(raw)), /context/);
    }
  }
  for (const path of [["defaults", "context"], ["defaults", "context", "other"], ["defaults", "context", "threadBackfill", "nested"], ["channels", "new", "context", "threadBackfill"], ["channels", "general", "other", "threadBackfill"]]) {
    for (const edit of [{ path, value: 0 }, { path, remove: true }]) assert.throws(() => patchOperatorConfig(original, [edit]), /raw YAML/);
  }
});

test("context refuses unsupported ancestors, references and aliases with Raw YAML guidance; siblings remain editable", () => {
  const cases = [
    "defaults: '\u0024{DEFAULTS}'\n", "defaults: {context: '\u0024{CONTEXT}'}\n", "defaults: {context: []}\n",
    "defaults: &defaults {context: {threadBackfill: 30}}\nchannels: {general: *defaults}\n",
    "defaults:\n  context: &ctx {threadBackfill: 30}\nchannels:\n  general:\n    context: *ctx\n",
    "defaults:\n  context:\n    threadBackfill: &count 30\n    dmBackfill: *count\n",
    "defaults: {context: {threadBackfill: 30, # keep inner comment\n dmBackfill: 20}}\n",
    "name: &name Example\ndefaults: {preferences: *name, context: {threadBackfill: 30}}\n",
    "{defaults: {context: {threadBackfill: 30}}}\n",
  ];
  for (const text of cases) for (const edit of [{ path: [...scopes[0]!, "threadBackfill"], value: 0 }, { path: [...scopes[0]!, "threadBackfill"], remove: true }]) {
    const inspected = inspectOperatorConfig(text).defaults.context;
    assert.ok(!inspected.basic || inspected.unsupported.includes("threadBackfill"), text);
    assert.throws(() => patchOperatorConfig(text, [edit]), /Raw YAML/, text);
  }
  const referenced = "defaults:\n  context:\n    threadBackfill: \u0024{COUNT} # reference unchanged\n    dmBackfill: 20\nchannels:\n  general:\n    context: \u0024{CONTEXT}\n";
  for (const remove of [true, false]) assert.throws(() => patchOperatorConfig(referenced, [{ path: [...scopes[0]!, "threadBackfill"], value: 0, remove }]), /Raw YAML/);
  assert.equal(patchOperatorConfig(referenced, [{ path: [...scopes[0]!, "dmBackfill"], value: 0 }]), referenced.replace("dmBackfill: 20", "dmBackfill: 0"));
  assert.throws(() => patchOperatorConfig(referenced, [{ path: [...scopes[1]!, "dmBackfill"], value: 0 }]), /Raw YAML/);
  const unrelated = "name: &name Example\nchannels:\n  general:\n    description: *name\n";
  assert.match(patchOperatorConfig(unrelated, [{ path: [...scopes[1]!, "dmBackfill"], value: 0 }]), /description: \*name/);
});

test("context saves reopen with inheritance, backups, revision conflicts and reload rollback intact", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "operator-context-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const previous = process.env.EXAMPLE_PREFERENCES;
  process.env.EXAMPLE_PREFERENCES = "Synthetic guidance";
  t.after(() => { if (previous === undefined) delete process.env.EXAMPLE_PREFERENCES; else process.env.EXAMPLE_PREFERENCES = previous; });
  const service: OperatorConfig = { configPath: join(root, "config.yaml"), dataDir: root };
  writeFileSync(service.configPath, original);
  const registry = new ChannelRegistry(root);
  for (const key of Object.keys(builtin)) {
    for (const edits of [
      [{ path: [...scopes[0]!, key], value: 5 }, { path: [...scopes[1]!, key], value: 0 }],
      [{ path: [...scopes[1]!, key], remove: true }],
      [{ path: [...scopes[0]!, key], remove: true }],
    ]) {
      const before = readOperatorConfig(service);
      const draft = patchOperatorConfig(before.text, edits);
      const saved = await saveOperatorConfig(service, draft, before.revision, "test");
      assert.match(saved.warnings[0]!, /Restart required/);
      assert.equal(readFileSync(saved.backup, "utf8"), before.text);
      const reopened = readOperatorConfig(service);
      assert.equal(reopened.text, draft);
      assert.equal(reopened.revision, saved.revision);
      assert.match(reopened.text, /preferences: \$\{EXAMPLE_PREFERENCES\}/);
      const config = parseConfigText(reopened.text);
      for (const name of ["general", "project"]) {
        const resolved = resolveChannel(config, root, { id: name, name, isDm: false }, registry).channel!;
        assert.deepEqual(resolved.context, { ...config.defaults.context, ...config.channels[name]?.context });
      }
    }
  }
  assert.deepEqual(parseConfigText(readOperatorConfig(service).text).defaults.context, builtin);
  const stable = readOperatorConfig(service);
  const backups = readdirSync(join(root, "config-backups")).length;
  await assert.rejects(saveOperatorConfig(service, stable.text, "stale", "test"), /changed since/);
  const invalid = patchOperatorConfig(stable.text, [{ path: [...scopes[0]!, "threadBackfill"], value: 5 }]).replace("threadBackfill: 5", "threadBackfill: -1");
  await assert.rejects(saveOperatorConfig(service, invalid, stable.revision, "test"), /context/);
  assert.equal(readdirSync(join(root, "config-backups")).length, backups);
  service.reload = async () => ({ applied: false, warnings: [] });
  const draft = patchOperatorConfig(stable.text, [{ path: [...scopes[0]!, "channelBackfill"], value: 0 }]);
  await assert.rejects(saveOperatorConfig(service, draft, stable.revision, "test"), /previous file was restored/);
  assert.deepEqual(readOperatorConfig(service), stable);
});
