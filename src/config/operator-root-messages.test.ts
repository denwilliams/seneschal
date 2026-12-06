import assert from "node:assert/strict";
import { test } from "node:test";
import { parse, stringify } from "yaml";
import { inspectOperatorConfig, patchOperatorConfig, validateOperatorConfig } from "./operator.ts";
import { ChannelSchema } from "./schema.ts";

const original = `# Synthetic fixture
name: Example
defaults:
  preferences: \u0024{EXAMPLE_PREFERENCES} # keep reference
channels:
  general:
    description: Team assistant # keep comment
  disabled:
    respondToRootMessages: false # explicit off
  enabled:
    respondToRootMessages: true
`;
const path = ["channels", "general", "respondToRootMessages"];

test("root-message inspection distinguishes absent, false and true without a global default", () => {
  const form = inspectOperatorConfig(original);
  assert.deepEqual(form.channels.map((c) => c.respondToRootMessages), [{ basic: true }, { basic: true, value: false }, { basic: true, value: true }]);
  assert.equal(Object.hasOwn(form.defaults, "respondToRootMessages"), false);
  assert.equal(ChannelSchema.parse({}).respondToRootMessages, false);
  for (const value of [false, true]) assert.equal(ChannelSchema.parse({ respondToRootMessages: value }).respondToRootMessages, value);
  const reference = inspectOperatorConfig("channels: {general: {respondToRootMessages: '\u0024{ROOT_REPLY}'}}");
  assert.deepEqual(reference.channels[0]!.respondToRootMessages, { basic: false, value: "\u0024{ROOT_REPLY}" });
});

test("root-message boolean add, change and removal preserve unrelated YAML exactly", () => {
  assert.equal(patchOperatorConfig(original, [{ path, remove: true }]), original);
  let text = original;
  for (const value of [false, true, false]) {
    text = patchOperatorConfig(text, [{ path, value }]);
    const expected = parse(original);
    expected.channels.general.respondToRootMessages = value;
    assert.deepEqual(parse(text), expected);
    assert.match(text, /preferences: \$\{EXAMPLE_PREFERENCES\} # keep reference/);
    assert.match(text, /description: Team assistant # keep comment/);
    assert.match(text, /respondToRootMessages: false # explicit off/);
    assert.deepEqual(inspectOperatorConfig(text).channels[0]!.respondToRootMessages, { basic: true, value });
  }
  assert.equal(patchOperatorConfig(text, [{ path, remove: true }]), original);
  for (const channel of ["disabled", "enabled"]) {
    const removed = patchOperatorConfig(original, [{ path: ["channels", channel, "respondToRootMessages"], remove: true }]);
    assert.deepEqual(inspectOperatorConfig(removed).channels.find((c) => c.key === channel)!.respondToRootMessages, { basic: true });
  }
  for (const text of ["channels: {general: {}}\n", "channels:\n  general: # configured\n"]) {
    assert.equal(patchOperatorConfig(text, [{ path, remove: true }]), text);
    assert.equal(inspectOperatorConfig(patchOperatorConfig(text, [{ path, value: true }])).channels[0]!.respondToRootMessages.value, true);
  }
});

test("root-message and scheduling timezone edits coexist in the shared patch allowlist", () => {
  const changed = patchOperatorConfig(original, [
    { path, value: true },
    { path: ["schedules", "timezone"], value: "Europe/London" },
  ]);
  const form = inspectOperatorConfig(changed);
  assert.deepEqual(form.channels[0]!.respondToRootMessages, { basic: true, value: true });
  assert.equal(form.schedules.timezone, "Europe/London");
  assert.match(changed, /preferences: \$\{EXAMPLE_PREFERENCES\} # keep reference/);
  const removed = inspectOperatorConfig(patchOperatorConfig(changed, [
    { path: ["schedules", "timezone"], remove: true },
    { path, remove: true },
  ]));
  assert.deepEqual(removed.channels[0]!.respondToRootMessages, { basic: true });
  assert.equal(removed.schedules.present, false);
});

test("root-message patches and schema reject coercion and unsupported paths", () => {
  for (const value of ["false", "true", 0, 1, null, [], {}, undefined]) {
    assert.throws(() => patchOperatorConfig(original, [{ path, value }]), /requires a boolean/);
    if (value !== undefined) {
      assert.equal(ChannelSchema.safeParse({ respondToRootMessages: value }).success, false);
      // The loader normalises YAML null to unset; the form API must still reject JSON null.
      if (value !== null) assert.throws(() => validateOperatorConfig(stringify({ channels: { general: { respondToRootMessages: value } } })), /respondToRootMessages/);
    }
  }
  for (const path of [["defaults", "respondToRootMessages"], ["channels", "new", "respondToRootMessages"], ["channels", "general", "respondToRootMessages", "nested"], ["channels", "general", "respondToRootMessage"]]) {
    for (const edit of [{ path, value: true }, { path, remove: true }]) assert.throws(() => patchOperatorConfig(original, [edit]), /raw YAML/);
  }
});

test("root-message unsafe representations and aliases require explicit Raw YAML edits", () => {
  const cases = [
    "channels: {general: {respondToRootMessages: 'false'}}\n",
    "channels: {general: {respondToRootMessages: null}}\n",
    "channels: {general: {respondToRootMessages: []}}\n",
    "channels: {general: {respondToRootMessages: {nested: true}}}\n",
    "channels: {general: {respondToRootMessages: '\u0024{ROOT_REPLY}'}}\n",
    "channels: {general: '\u0024{CHANNEL}'}\n",
    "channels: {general: []}\n",
    "channels:\n  general: &channel {respondToRootMessages: false}\n  other: *channel\n",
    "channels:\n  general: &channel {description: Shared}\n  other: *channel\n",
    "channels:\n  source: &channel {respondToRootMessages: false}\n  general: *channel\n",
    "channels:\n  general:\n    respondToRootMessages: &flag false\n  other:\n    respondToRootMessages: *flag\n",
    "channels: {general: {respondToRootMessages: false, # inner comment\n description: Keep}}\n",
    "{channels: {general: {respondToRootMessages: false}}}\n",
  ];
  for (const text of cases) {
    assert.equal(inspectOperatorConfig(text).channels.find((c) => c.key === "general")!.respondToRootMessages.basic, false, text);
    for (const edit of [{ path, value: true }, { path, remove: true }]) assert.throws(() => patchOperatorConfig(text, [edit]), /Raw YAML/, text);
  }
  for (const value of ["'\u0024{ROOT_REPLY}'", "'false'", "[false]", "{nested: true}"]) {
    const text = `channels:\n  general:\n    respondToRootMessages: ${value} # retained\n    description: Old\n`;
    assert.equal(patchOperatorConfig(text, [{ path: ["channels", "general", "description"], value: "New" }]), text.replace("description: Old", "description: New"));
  }
  const unrelated = "name: &name Example\nchannels:\n  general:\n    description: *name\n";
  assert.match(patchOperatorConfig(unrelated, [{ path, value: true }]), /description: \*name/);
});
