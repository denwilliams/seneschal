import assert from "node:assert/strict";
import { test } from "node:test";
import { parse } from "yaml";
import { parseConfigText } from "./load.ts";
import { inspectOperatorConfig, patchOperatorConfig, OperatorConfigError } from "./operator.ts";

const fields = [["maxPerChannel", 20], ["minIntervalMinutes", 5]] as const;
const limits = (text: string) => inspectOperatorConfig(text).schedules.limits;

test("each scheduling limit supports absent add, explicit default, change and remove", () => {
  for (const [key, defaultValue] of fields) {
    const path = ["schedules", key];
    for (const original of ["# Empty synthetic config\n", "name: Example\n", "name: Example\nschedules: # empty block\n", "---\n"]) {
      assert.deepEqual(limits(original)[key], { basic: true, present: false, defaultValue });
      assert.equal(patchOperatorConfig(original, [{ path, remove: true }]), original);
      const explicit = patchOperatorConfig(original, [{ path, value: defaultValue }]);
      assert.deepEqual(limits(explicit)[key], { basic: true, present: true, defaultValue, value: defaultValue });
      assert.equal(parse(explicit).schedules[key], defaultValue);
      const changed = patchOperatorConfig(explicit, [{ path, value: Number.MAX_SAFE_INTEGER }]);
      assert.equal(parseConfigText(changed).schedules[key], Number.MAX_SAFE_INTEGER);
      const removed = patchOperatorConfig(changed, [{ path, remove: true }]);
      assert.deepEqual(limits(removed)[key], limits(original)[key]);
      assert.equal(parseConfigText(removed).schedules[key], defaultValue);
      assert.equal(patchOperatorConfig(removed, [{ path, remove: true }]), removed);
    }
  }
});

test("limit changes and removal preserve sibling values, newline style, comments and references", () => {
  const original = [
    "# Example config", "schedules: # scheduling", "  enabled: false # leave disabled", "  timezone: '${EXAMPLE_ZONE}' # not expanded",
    "  'maxPerChannel':   7  # keep this comment", "  minIntervalMinutes: 9 # keep this override", "defaults:", "  preferences: '${EXAMPLE_GUIDANCE}'", "",
  ].join("\r\n");
  const path = ["schedules", "maxPerChannel"];
  const changed = patchOperatorConfig(original, [{ path, value: 11 }]);
  assert.equal(changed, original.replace("7  # keep", "11  # keep"));
  const removed = patchOperatorConfig(changed, [{ path, remove: true }]);
  assert.equal(removed, original.replace("'maxPerChannel':   7  ", ""));
  assert.deepEqual(limits(removed).minIntervalMinutes, { basic: true, present: true, value: 9, defaultValue: 5 });
  const final = patchOperatorConfig(removed, [{ path, value: 20 }, { path: ["schedules", "minIntervalMinutes"], remove: true }]);
  assert.deepEqual(parse(final).schedules, { enabled: false, timezone: "${EXAMPLE_ZONE}", maxPerChannel: 20 });
  assert.match(final, / {2}# keep this override\r\n/);
});

test("patch validates both numeric leaves and does not allow any additional scheduling paths", () => {
  const text = "schedules:\n  maxPerChannel: 12\n  minIntervalMinutes: 8\n";
  for (const [key] of fields) {
    for (const value of [0, -1, 1.25, Number.MAX_SAFE_INTEGER + 1, Infinity, NaN, "5", "", null, false, {}, [], undefined]) {
      assert.throws(() => patchOperatorConfig(text, [{ path: ["schedules", key], value }]), (error: unknown) =>
        error instanceof OperatorConfigError && error.status === 422 && error.message.includes(`schedules.${key} requires a numeric positive safe integer`));
    }
  }
  for (const path of [["schedules"], ["schedules", "enabled"], ["schedules", "other"], ["schedules", "minIntervalMinutes", "nested"], ["channels", "example", "schedules", "maxPerChannel"]]) {
    for (const edit of [{ value: 9 }, { remove: true }]) {
      assert.throws(() => patchOperatorConfig(text, [{ path, ...edit }]), /no form control; use raw YAML/);
    }
  }
});

test("unsafe YAML yields field-specific Raw YAML guidance without blocking edits to literal siblings", () => {
  const max = ["schedules", "maxPerChannel"];
  const min = ["schedules", "minIntervalMinutes"];
  for (const token of ["'${EXAMPLE_LIMIT}'", "'20'", "null", "[20]", "{value: 20}", "&limit 20", "*shared", "!!int 20", ".inf"]) {
    const text = `shared: &shared 20\nschedules:\n  enabled: false\n  maxPerChannel: ${token} # untouched\n`;
    assert.deepEqual(limits(text).maxPerChannel, { basic: false, present: true, defaultValue: 20 }, token);
    for (const edit of [{ value: 10 }, { remove: true }]) {
      assert.throws(() => patchOperatorConfig(text, [{ path: max, ...edit }]), /schedules\.maxPerChannel.*Raw YAML/, token);
    }
    const added = patchOperatorConfig(text, [{ path: min, value: 5 }]);
    assert.equal(added, text + "  minIntervalMinutes: 5\n");
    assert.equal(patchOperatorConfig(added, [{ path: min, value: 9 }]), text + "  minIntervalMinutes: 9\n");
    assert.equal(patchOperatorConfig(added, [{ path: min, remove: true }]), text);
  }
  const text = "schedules:\n  timezone: &zone UTC # keep the anchor\n  minIntervalMinutes: '${EXAMPLE_INTERVAL}' # keep the reference\n  maxPerChannel: 10\nother: *zone\n";
  assert.equal(patchOperatorConfig(text, [{ path: max, value: 11 }]), text.replace("maxPerChannel: 10", "maxPerChannel: 11"));
});

test("addition beside explicit or tagged keys uses the block's indentation, without copying YAML syntax", () => {
  const path = ["schedules", "minIntervalMinutes"];
  for (const header of ["  ? maxPerChannel\n  : 9 # keep\n", "  !!str maxPerChannel: 9 # keep\n", "  &key maxPerChannel: 9 # keep\n"]) {
    const text = `schedules:\n${header}name: Example\n`;
    assert.equal(patchOperatorConfig(text, [{ path, value: 8 }]), `schedules:\n${header}  minIntervalMinutes: 8\nname: Example\n`);
  }
  const text = "? name\n: Example # keep\n...\n";
  assert.equal(patchOperatorConfig(text, [{ path, value: 8 }]), text.replace("...", "schedules:\n  minIntervalMinutes: 8\n..."));
});

test("unsafe parent mappings and non-simple keys cannot be patched", () => {
  const cases = [
    "schedules: '${EXAMPLE_SCHEDULES}'\n", "schedules: []\n", "schedules: null\n", "schedules: {maxPerChannel: 9} # keep\n",
    "{schedules: {maxPerChannel: 9}}\n", "sample: &sample {maxPerChannel: 9}\nschedules: *sample\n",
    "schedules: &sample\n  maxPerChannel: 9\nsample: *sample\n", "&root\nschedules:\n  maxPerChannel: 9\n",
    "schedules: !!map\n  maxPerChannel: 9\n", "? schedules\n:\n  maxPerChannel: 9\n", "schedules:\n  ? maxPerChannel\n  : 9\n",
    "schedules:\n  maxPerChannel:\n    # preserve comment\n    9\n", "%YAML 1.1\n---\nschedules:\n  <<: {maxPerChannel: 9}\n",
  ];
  const path = ["schedules", "maxPerChannel"];
  for (const text of cases) {
    const form = limits(text).maxPerChannel;
    assert.equal(form.basic, false, text);
    assert.throws(() => patchOperatorConfig(text, [{ path, value: 10 }]), /schedules\.maxPerChannel.*Raw YAML/, text);
    if (form.present) assert.throws(() => patchOperatorConfig(text, [{ path, remove: true }]), /Raw YAML/, text);
    else assert.equal(patchOperatorConfig(text, [{ path, remove: true }]), text);
  }
});
