import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfigText } from "./load.ts";
import { inspectOperatorConfig, patchOperatorConfig } from "./operator.ts";

const max = ["dreams", "maxConversations"];
const days = ["dreams", "forgetAfterDays"];
const transcripts = ["dreams", "keepTranscripts"];
const inspect = (text: string) => inspectOperatorConfig(text).dreams;
const unset = (defaultValue: number) => ({ basic: true, present: false, defaultValue });

test("nightly review limits can be added without a parent and reset back to the schema defaults", () => {
  for (const original of ["# Example config\n", "name: Example\n", "name: Example\ndreams: # no overrides\n"]) {
    assert.deepEqual(inspect(original), { maxConversations: unset(8), forgetAfterDays: unset(90), keepTranscripts: unset(14) });
    assert.equal(patchOperatorConfig(original, [{ path: days, remove: true }, { path: transcripts, remove: true }]), original);
    const explicit = patchOperatorConfig(original, [{ path: max, value: 8 }, { path: days, value: 90 }, { path: transcripts, value: 14 }]);
    assert.deepEqual(inspect(explicit), {
      maxConversations: { ...unset(8), present: true, value: 8 },
      forgetAfterDays: { ...unset(90), present: true, value: 90 },
      keepTranscripts: { ...unset(14), present: true, value: 14 },
    });
    const zero = patchOperatorConfig(explicit, [{ path: transcripts, value: 0 }]);
    assert.deepEqual(inspect(zero).keepTranscripts, { ...unset(14), present: true, value: 0 });
    assert.equal(parseConfigText(zero).dreams.keepTranscripts, 0);
    const reset = patchOperatorConfig(zero, [{ path: max, remove: true }, { path: days, remove: true }, { path: transcripts, remove: true }]);
    assert.deepEqual(inspect(reset), inspect(original));
    assert.equal(parseConfigText(reset).dreams.maxConversations, 8);
    assert.equal(parseConfigText(reset).dreams.forgetAfterDays, 90);
    assert.equal(parseConfigText(reset).dreams.keepTranscripts, 14);
  }
});

test("each limit can be changed or reset independently without rewriting siblings or comments", () => {
  const source = [
    "# Example", "dreams: # review options", "  enabled: false", "  cron: '0 3 * * *'", "  announce: true", "  keepTranscripts: 2 # transcript retention",
    "  timezone: '${EXAMPLE_ZONE}' # unexpanded", "  'maxConversations':  8 # conversation cap", "  forgetAfterDays: 90 # age threshold",
    "defaults:", "  preferences: '${EXAMPLE_GUIDANCE}'", "",
  ].join("\r\n");
  for (const [path, literal] of [[max, "'maxConversations':  8"], [days, "forgetAfterDays: 90"], [transcripts, "keepTranscripts: 2"]] as const) {
    const newValue = literal.replace(/\d+$/, String(Number.MAX_SAFE_INTEGER));
    assert.equal(patchOperatorConfig(source, [{ path, value: Number.MAX_SAFE_INTEGER }]), source.replace(literal, newValue));
    assert.equal(patchOperatorConfig(source, [{ path, remove: true }]), source.replace(literal + " ", ""));
  }
});

test("unsupported nightly review YAML is never rewritten or expanded", () => {
  for (const token of ["'${EXAMPLE_LIMIT}'", "'8'", "null", "[8]", "{value: 8}", "&limit 8", "*shared", "!!int 8"]) {
    for (const [path, key, defaultValue] of [[max, "maxConversations", 8], [transcripts, "keepTranscripts", 14]] as const) {
      const source = `shared: &shared 8\ndreams:\n  ${key}: ${token} # keep\n`;
      assert.deepEqual(inspect(source)[key], { basic: false, present: true, defaultValue });
      const error = new RegExp(`dreams\\.${key}.*Raw YAML`);
      assert.throws(() => patchOperatorConfig(source, [{ path, value: 10 }]), error);
      assert.throws(() => patchOperatorConfig(source, [{ path, remove: true }]), error);
      assert.equal(patchOperatorConfig(source, [{ path: days, value: 120 }]), source + "  forgetAfterDays: 120\n");
    }
  }
  for (const source of [
    "dreams: {maxConversations: 8}\n", "dreams: '${EXAMPLE_DREAMS}'\n", "dreams: []\n", "dreams: !!map\n  maxConversations: 8\n",
    "source: &shared {maxConversations: 8}\ndreams: *shared\n", "dreams: &shared\n  maxConversations: 8\nsource: *shared\n",
    "&root\ndreams:\n  maxConversations: 8\n", "{dreams: {}}\n", "%YAML 1.1\n---\ndreams:\n  <<: {maxConversations: 8}\n",
  ]) {
    const fields = inspect(source);
    assert.equal(fields.maxConversations.basic, false, source);
    assert.equal(fields.forgetAfterDays.basic, false, source);
    assert.equal(fields.keepTranscripts.basic, false, source);
    assert.throws(() => patchOperatorConfig(source, [{ path: transcripts, value: 0 }]), /dreams\.keepTranscripts.*Raw YAML/, source);
    assert.throws(() => patchOperatorConfig(source, [{ path: transcripts, remove: true }]), /dreams\.keepTranscripts.*Raw YAML/, source);
    assert.throws(() => patchOperatorConfig(source, [{ path: days, remove: true }]), /dreams\.forgetAfterDays.*Raw YAML/, source);
  }
});
