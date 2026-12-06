import { test } from "node:test";
import assert from "node:assert/strict";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { DefaultsSchema } from "../../config/schema.ts";
import { backgroundTokens, compactionSettings, RESERVE_TOKENS, BACKGROUND_TOKENS } from "./compaction-policy.ts";

test("relative background target keeps the hard-limit reserve and conservative small/unknown fallback", () => {
  assert.equal(1_000_000 - RESERVE_TOKENS - backgroundTokens(1_000_000), 500_000);
  assert.equal(128_000 - RESERVE_TOKENS - backgroundTokens(128_000), 64_000);
  for (const size of [32_000, 64_000, 0, -1, NaN, Infinity]) assert.equal(backgroundTokens(size), BACKGROUND_TOKENS);
  assert.equal(1_000_000 - RESERVE_TOKENS - backgroundTokens(1_000_000, 0.6), 600_000);
  assert.equal(backgroundTokens(128_000, 0.99), BACKGROUND_TOKENS, "never delay SDK background safety");
});

test("configuration defaults and validation reject invalid fractions", () => {
  assert.equal(DefaultsSchema.parse({}).compaction.backgroundFraction, 0.5);
  for (const fraction of [0, 1, -0.1, 2, NaN, Infinity]) {
    assert.throws(() => backgroundTokens(1_000_000, fraction));
    assert.equal(DefaultsSchema.safeParse({ compaction: { backgroundFraction: fraction } }).success, false);
  }
  assert.equal(DefaultsSchema.safeParse({ compaction: { backgroundFraction: "50%" } }).success, false);
});

test("settings follow actual selected model keys and refreshed catalog sizes", () => {
  const models = createModels();
  models.setProvider(fauxProvider({ provider: "fixture", models: [{ id: "large", contextWindow: 1_000_000 }, { id: "small", contextWindow: 128_000 }] }).provider);
  const refs = ["fixture/large", "fixture/small", "fixture/missing"];
  let settings = compactionSettings(models, refs, 0.5);
  assert.deepEqual(settings.modelOverrides?.["fixture/large"], { backgroundTokens: 483_616 });
  assert.deepEqual(settings.modelOverrides?.["fixture/small"], { backgroundTokens: 47_616 });
  assert.deepEqual(settings.modelOverrides?.["fixture/missing"], { backgroundTokens: BACKGROUND_TOKENS });
  assert.equal(settings.reserveTokens, undefined, "SDK blocking reserve unchanged");
  assert.equal(settings.keepRecentTokens, undefined, "SDK retained recent context unchanged");
  models.setProvider(fauxProvider({ provider: "fixture", models: [{ id: "large", contextWindow: 2_000_000 }] }).provider);
  settings = compactionSettings(models, refs, 0.5);
  assert.equal(settings.modelOverrides?.["fixture/large"]?.backgroundTokens, 983_616);
});


test("large allowlists read the model catalog once, not once per model", () => {
  const models = createModels();
  models.setProvider(fauxProvider({ provider: "fixture", models: [{ id: "model", contextWindow: 1_000_000 }] }).provider);
  let reads = 0;
  const catalog = new Proxy(models, { get(target, key) {
    if (key === "getModels") return () => { reads++; return target.getModels(); };
    if (key === "getModel") return () => { throw new Error("per-model catalog lookup must not occur"); };
    return Reflect.get(target, key);
  } });
  const refs = ["fixture/model", ...Array.from({ length: 10_000 }, (_, n) => `fixture/absent${n}`)];
  assert.equal(Object.keys(compactionSettings(catalog, refs, 0.5).modelOverrides!).length, refs.length);
  assert.equal(reads, 1);
});
