import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { inspectOperatorConfig, patchOperatorConfig, readOperatorConfig, saveOperatorConfig, type OperatorConfig } from "./operator.ts";
import { parseConfigText } from "./load.ts";
import { ChannelRegistry } from "../workspace/registry.ts";
import { resolveChannel } from "../workspace/resolve.ts";

const original = `# Synthetic fixture
name: Example
defaults:
  model: deepseek-v4-pro # keep model comment
  preferences: \u0024{EXAMPLE_PREFERENCES}
channels:
  general:
    description: Example channel # keep channel comment
  project:
    description: Inherits policy
`;
const scopes = [["defaults"], ["channels", "general"]];
const path = (scope: string[]) => [...scope, "interactiveComponents", "enabled"];
const setting = (text: string, scope: string[]) => {
  const form = inspectOperatorConfig(text);
  return (scope[0] === "defaults" ? form.defaults : form.channels.find((c) => c.key === scope[1])!).interactiveComponents;
};

test("interactive projection separates absent built-in false from literal global/channel booleans", () => {
  assert.deepEqual(inspectOperatorConfig("").defaults.interactiveComponents, { basic: true, present: false });
  for (const scope of scopes) {
    assert.deepEqual(setting(original, scope), { basic: true, present: false });
    for (const value of [true, false]) {
      const changed = patchOperatorConfig(original, [{ path: path(scope), value }]);
      assert.deepEqual(setting(changed, scope), { basic: true, present: true, enabled: value });
      const removed = patchOperatorConfig(changed, [{ path: path(scope), remove: true }]);
      assert.deepEqual(setting(removed, scope), { basic: true, present: false });
    }
    assert.equal(patchOperatorConfig(original, [{ path: path(scope), remove: true }]), original);
  }
  assert.equal(patchOperatorConfig(original, []), original);
});

test("interactive edits touch only the enabled leaf and retain siblings, comments, channels and references", () => {
  const initial = original.replace("  preferences:", "  interactiveComponents:\n    enabled: true # keep leaf comment\n    futureOption: \u0024{FUTURE_OPTION} # keep sibling\n  preferences:");
  const changed = patchOperatorConfig(initial, [{ path: path(scopes[0]!), value: false }]);
  assert.equal(changed, initial.replace("enabled: true", "enabled: false"));
  const removed = patchOperatorConfig(changed, [{ path: path(scopes[0]!), remove: true }]);
  assert.equal(removed, initial.replace("    enabled: true # keep leaf comment\n", ""));
  assert.equal(patchOperatorConfig(removed, [{ path: path(scopes[0]!), remove: true }]), removed);
  const channel = patchOperatorConfig(changed, [{ path: path(scopes[1]!), value: true }]);
  const expected = parse(changed);
  expected.channels.general.interactiveComponents = { enabled: true };
  assert.deepEqual(parse(channel), expected);
  assert.match(channel, /futureOption: \$\{FUTURE_OPTION\} # keep sibling/);
  for (const text of ["defaults:\n", "defaults:\n  interactiveComponents: # empty parent\n", ""]) {
    const added = patchOperatorConfig(text, [{ path: path(scopes[0]!), value: false }]);
    assert.deepEqual(setting(added, scopes[0]!), { basic: true, present: true, enabled: false });
  }
});

test("interactive rejects nonbooleans and out-of-scope patches rather than coercing values", () => {
  for (const scope of scopes) for (const value of ["true", "false", "", 0, 1, null, undefined, [], {}, NaN]) {
    assert.throws(() => patchOperatorConfig(original, [{ path: path(scope), value }]), /requires a boolean/);
  }
  for (const p of [["defaults", "interactiveComponents"], ["defaults", "interactiveComponents", "other"], ["defaults", "interactiveComponents", "enabled", "nested"], ["channels", "new", "interactiveComponents", "enabled"], ["channels", "general", "admin"], ["interactiveComponents", "enabled"]]) {
    for (const edit of [{ path: p, value: true }, { path: p, remove: true }]) assert.throws(() => patchOperatorConfig(original, [edit]), /raw YAML/);
  }
  // A batch failure returns no partially edited draft.
  assert.throws(() => patchOperatorConfig(original, [{ path: path(scopes[0]!), value: true }, { path: path(scopes[1]!), value: "false" }]), /boolean/);
  assert.equal(setting(original, scopes[0]!).present, false);
});

test("interactive aliases, references, tags, flow maps and unsupported ancestors remain unchanged", () => {
  const cases = [
    "defaults: '\u0024{DEFAULTS}'\n", "defaults: []\n", "defaults: null\n",
    "defaults: {interactiveComponents: {enabled: true}}\n", "{defaults: {}}\n",
    "defaults:\n  interactiveComponents: '\u0024{COMPONENTS}'\n",
    "defaults:\n  interactiveComponents: null\n", "defaults:\n  interactiveComponents: []\n",
    "defaults:\n  interactiveComponents: &buttons\n    enabled: true\nchannels:\n  general:\n    interactiveComponents: *buttons\n",
    "defaults: &defaults\n  interactiveComponents:\n    enabled: true\nchannels:\n  general: *defaults\n",
    "defaults:\n  interactiveComponents:\n    enabled: &enabled true\nchannels:\n  general:\n    interactiveComponents:\n      enabled: *enabled\n",
    "defaults:\n  interactiveComponents:\n    enabled: '\u0024{ENABLED}' # retained\n",
    "defaults:\n  interactiveComponents:\n    enabled: 'false'\n",
    "defaults:\n  interactiveComponents:\n    enabled: null\n",
    "defaults:\n  interactiveComponents:\n    enabled: [true]\n",
    "defaults:\n  interactiveComponents:\n    enabled: !!bool true\n",
    "defaults:\n  <<: {interactiveComponents: {enabled: true}}\n",
  ];
  for (const text of cases) {
    assert.equal(setting(text, scopes[0]!).basic, false, text);
    assert.equal(setting(text, scopes[0]!).enabled, undefined, text);
    for (const edit of [{ path: path(scopes[0]!), value: false }, { path: path(scopes[0]!), remove: true }]) {
      assert.throws(() => patchOperatorConfig(text, [edit]), /Raw YAML/, text);
    }
    assert.equal(patchOperatorConfig(text, []), text);
  }
  const channelAlias = "defaults:\n  interactiveComponents: &buttons\n    enabled: true\nchannels:\n  general:\n    interactiveComponents: *buttons\n";
  assert.equal(setting(channelAlias, scopes[1]!).basic, false);
  assert.throws(() => patchOperatorConfig(channelAlias, [{ path: path(scopes[1]!), value: false }]), /Raw YAML/);
  const unsupportedChannel = original.replace("    description: Example channel # keep channel comment", "    interactiveComponents: '\u0024{BUTTONS}'\n    description: Example channel # keep channel comment");
  assert.equal(patchOperatorConfig(unsupportedChannel, [{ path: ["channels", "general", "description"], value: "Changed" }]), unsupportedChannel.replace("description: Example channel # keep channel comment", "description: Changed # keep channel comment"));
});

test("interactive saves and reopens with runtime inheritance, backups, reload and stale-revision protection", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "operator-interactive-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const previous = process.env.EXAMPLE_PREFERENCES;
  process.env.EXAMPLE_PREFERENCES = "Synthetic guidance";
  t.after(() => { if (previous === undefined) delete process.env.EXAMPLE_PREFERENCES; else process.env.EXAMPLE_PREFERENCES = previous; });
  let reloads = 0;
  const service: OperatorConfig = { configPath: join(root, "config.yaml"), dataDir: root, reload: async () => { reloads++; return { applied: true, warnings: [] }; } };
  writeFileSync(service.configPath, original);
  const registry = new ChannelRegistry(root);
  const check = (global: boolean, general: boolean) => {
    const config = parseConfigText(readOperatorConfig(service).text);
    assert.equal(config.defaults.interactiveComponents.enabled, global);
    for (const name of ["general", "project"]) {
      const resolved = resolveChannel(config, root, { id: name, name, isDm: false }, registry).channel!;
      assert.equal(resolved.interactiveComponents.enabled, name === "general" ? general : global);
    }
  };
  check(false, false);
  for (const global of [true, false]) for (const channel of [undefined, true, false]) {
    const before = readOperatorConfig(service);
    const draft = patchOperatorConfig(before.text, [{ path: path(scopes[0]!), value: global }, { path: path(scopes[1]!), ...(channel === undefined ? { remove: true } : { value: channel }) }]);
    const saved = await saveOperatorConfig(service, draft, before.revision, "test");
    assert.equal(saved.applied, true);
    assert.equal(readFileSync(saved.backup, "utf8"), before.text);
    assert.equal(readOperatorConfig(service).text, draft);
    assert.equal(readOperatorConfig(service).revision, saved.revision);
    assert.match(draft, /preferences: \$\{EXAMPLE_PREFERENCES\}/);
    check(global, channel ?? global);
  }
  assert.equal(reloads, 6);
  const before = readOperatorConfig(service);
  await saveOperatorConfig(service, patchOperatorConfig(before.text, scopes.map((scope) => ({ path: path(scope), remove: true }))), before.revision, "test");
  check(false, false);
  const stable = readOperatorConfig(service);
  const backups = readdirSync(join(root, "config-backups")).length;
  await assert.rejects(saveOperatorConfig(service, original, before.revision, "test"), /changed since/);
  const invalid = patchOperatorConfig(stable.text, [{ path: path(scopes[0]!), value: true }]).replace("enabled: true", "enabled: 'false'");
  await assert.rejects(saveOperatorConfig(service, invalid, stable.revision, "test"), /interactiveComponents/);
  assert.deepEqual(readOperatorConfig(service), stable);
  assert.equal(readdirSync(join(root, "config-backups")).length, backups);
});
