import assert from "node:assert/strict";
import { test } from "node:test";
import { parse } from "yaml";
import { inspectOperatorConfig, patchOperatorConfig, validateOperatorConfig } from "./operator.ts";
import { parseConfigText } from "./load.ts";

const path = ["defaults", "compaction", "backgroundFraction"];
const original = `# Synthetic public fixture
name: Example
defaults:
  model: example/model # sibling
  compaction:
    backgroundFraction: 0.4 # target
  preferences: \u0024{EXAMPLE_PREFERENCES} # unexpanded
channels:
  example:
    description: Example channel
`;

test("compaction inspection separates explicit, unset, default and unsupported values without environment expansion", () => {
  assert.deepEqual(inspectOperatorConfig(original).defaults.compaction, { basic: true, present: true, value: 0.4, defaultFraction: 0.5 });
  assert.deepEqual(inspectOperatorConfig("name: Example\n").defaults.compaction, { basic: true, present: false, defaultFraction: 0.5 });
  assert.equal("compaction" in inspectOperatorConfig(original).channels[0]!, false);
  for (const value of ["0", "1", "-1", "2"]) {
    const data = inspectOperatorConfig(`defaults:\n  compaction:\n    backgroundFraction: ${value}\n`).defaults.compaction;
    assert.equal(data.basic, true, "numeric drafts can be repaired");
    assert.equal(data.value, Number(value));
  }
});

test("numeric leaf patches and removal preserve unrelated bytes, comments and references", () => {
  for (const value of [0.1, 0.5, 0.999, 1e-7]) {
    const changed = patchOperatorConfig(original, [{ path, value }]);
    assert.equal(changed, original.replace("backgroundFraction: 0.4", `backgroundFraction: ${value}`));
    assert.equal(parse(changed).defaults.compaction.backgroundFraction, value);
  }
  const removed = patchOperatorConfig(original, [{ path, remove: true }]);
  assert.equal(removed, original.replace("    backgroundFraction: 0.4 # target\n", ""));
  assert.equal(inspectOperatorConfig(removed).defaults.compaction.present, false);
  assert.equal(parseConfigText(removed.replace("\u0024{EXAMPLE_PREFERENCES}", "Example guidance")).defaults.compaction.backgroundFraction, 0.5);
  assert.equal(patchOperatorConfig(removed, [{ path, value: 0.5 }]), original.replace("backgroundFraction: 0.4 # target", "backgroundFraction: 0.5"));
});

test("missing or empty block parents support add/remove without inventing mappings on absent removal", () => {
  for (const text of ["# Empty fixture\n", "name: Example\n", "defaults: # empty block\n", "defaults:\n  compaction: # empty block\n", "defaults:\n  model: example/model\n"]) {
    assert.equal(patchOperatorConfig(text, [{ path, remove: true }]), text);
    const changed = patchOperatorConfig(text, [{ path, value: 0.6 }]);
    assert.equal(inspectOperatorConfig(changed).defaults.compaction.value, 0.6);
    const removed = patchOperatorConfig(changed, [{ path, remove: true }]);
    assert.equal(parseConfigText(removed).defaults.compaction.backgroundFraction, 0.5);
    assert.equal(patchOperatorConfig(removed, [{ path, remove: true }]), removed);
  }
});

test("patch validates numeric JSON strictly and allowlists only the exact global leaf", () => {
  for (const value of [0, 1, -0.1, 1.1, NaN, Infinity, -Infinity, "0.5", "", " ", "no", true, false, null, [], {}, undefined]) {
    assert.throws(() => patchOperatorConfig(original, [{ path, value }]), /finite numeric fraction strictly between 0 and 1/);
  }
  for (const value of ["0", "1", "-0.1", "1.1", ".nan", ".inf", "'0.5'", "false", "[]", "{}"]) {
    assert.throws(() => validateOperatorConfig(`defaults:\n  compaction:\n    backgroundFraction: ${value}\n`), /compaction/);
  }
  for (const other of [["defaults", "compaction"], [...path, "other"], ["defaults", "compaction", "other"], ["channels", "example", "compaction", "backgroundFraction"]]) {
    for (const edit of [{ value: 0.5 }, { remove: true }]) assert.throws(() => patchOperatorConfig(original, [{ path: other, ...edit }]), /raw YAML/);
  }
});

test("unsafe YAML requires explicit Raw YAML fallback, never collateral rewriting", () => {
  const cases = [
    "defaults: '${EXAMPLE_DEFAULTS}'\n", "defaults: []\n", "defaults: null\n",
    "defaults:\n  compaction: '${EXAMPLE_COMPACTION}'\n", "defaults:\n  compaction: []\n", "defaults:\n  compaction: null\n",
    ...["'${EXAMPLE_FRACTION}'", "'0.5'", "false", "null", "[]", "{}", "&fraction 0.5", "!!str 0.5"].map((value) => `defaults:\n  compaction:\n    backgroundFraction: ${value}\n`),
    "shared: &fraction 0.5\ndefaults:\n  compaction:\n    backgroundFraction: *fraction\n",
    "shared: &compaction {backgroundFraction: 0.5}\ndefaults:\n  compaction: *compaction\n",
    "defaults: &defaults\n  compaction:\n    backgroundFraction: 0.5\nother: *defaults\n",
    "defaults:\n  compaction: &compaction\n    backgroundFraction: 0.5\nother: *compaction\n",
    "defaults: {compaction: {backgroundFraction: 0.5}, preferences: '${EXAMPLE_PREFERENCES}'}\n",
    "defaults:\n  compaction: {backgroundFraction: 0.5} # flow\n", "{defaults: {compaction: {backgroundFraction: 0.5}}}\n",
  ];
  for (const text of cases) {
    const data = inspectOperatorConfig(text).defaults.compaction;
    assert.equal(data.basic, false, text);
    assert.throws(() => patchOperatorConfig(text, [{ path, value: 0.6 }]), /Raw YAML/, text);
    if (data.present) assert.throws(() => patchOperatorConfig(text, [{ path, remove: true }]), /Raw YAML/, text);
    else assert.equal(patchOperatorConfig(text, [{ path, remove: true }]), text);
  }
  const reference = original.replace("backgroundFraction: 0.4", "backgroundFraction: '${EXAMPLE_FRACTION}'");
  assert.equal(inspectOperatorConfig(reference).defaults.compaction.value, "${EXAMPLE_FRACTION}");
  assert.equal(patchOperatorConfig(reference, [{ path: ["channels", "example", "description"], value: "Updated" }]), reference.replace("description: Example channel", "description: Updated"));
});
