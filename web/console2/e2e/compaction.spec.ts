import { test, expect, type Page } from "@playwright/test";
import { parse } from "yaml";
import { ADMIN_CONFIG } from "../mock/admin";
import { rawEditor, rawText } from "./yaml-editor-helper";

const basic = (page: Page) => page.getByRole("button", { name: "Basic settings", exact: true }).click();
const raw = (page: Page) => page.getByRole("button", { name: "Raw YAML", exact: true }).click();
const fraction = (page: Page) => page.getByLabel("Compaction background fraction", { exact: true });
const override = (page: Page) => page.getByLabel("Compaction background fraction explicit override", { exact: true });
const region = (page: Page) => page.getByRole("region", { name: "Global compaction settings", exact: true });
async function save(page: Page) {
  await page.getByRole("button", { name: "Validate and save", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Saved. Reload completed" })).toBeVisible();
}
async function reopen(page: Page, text: string) {
  await page.getByRole("button", { name: "Reload persisted config", exact: true }).click();
  await expect.poll(() => rawText(page)).toBe(text);
  await basic(page);
}
test.beforeEach(async ({ page }) => {
  await page.request.post("__mock", { data: { reset: true } });
  await page.goto("./#/admin");
  await expect.poll(() => rawText(page)).toBe(ADMIN_CONFIG);
});

test("global fraction distinguishes unset/explicit, saves a YAML number, switches modes and reloads persisted state", async ({ page }) => {
  await basic(page);
  await expect(fraction(page)).toBeDisabled();
  await expect(fraction(page)).toHaveAttribute("placeholder", "0.5");
  await expect(override(page)).not.toBeChecked();
  await expect(region(page)).toContainText("hard-limit safety are unchanged");
  await expect(region(page)).toContainText("Already-running conversations may retain");
  await save(page);
  await raw(page);
  expect(await rawText(page)).toBe(ADMIN_CONFIG);
  await basic(page);
  for (const value of ["0.65", "0.5"]) {
    await override(page).check();
    await fraction(page).fill(value);
    await page.getByLabel("Default channel backfill explicit override", { exact: true }).check();
    await page.getByLabel("Default channel backfill", { exact: true }).fill("12");
    await raw(page);
    const changed = await rawText(page);
    expect(parse(changed).defaults.compaction.backgroundFraction).toBe(Number(value));
    expect(parse(changed).defaults.context.channelBackfill).toBe(12);
    expect(changed.slice(changed.indexOf("channels:"))).toBe(ADMIN_CONFIG.slice(ADMIN_CONFIG.indexOf("channels:")));
    await basic(page);
    await expect(fraction(page)).toHaveValue(value);
    await save(page);
    await reopen(page, changed);
    await expect(override(page)).toBeChecked();
    await expect(fraction(page)).toHaveValue(value);
  }
  await override(page).uncheck();
  await save(page);
  await raw(page);
  const removed = await rawText(page);
  expect(parse(removed).defaults.compaction?.backgroundFraction).toBeUndefined();
  await reopen(page, removed);
  await expect(override(page)).not.toBeChecked();
  await expect(fraction(page)).toBeDisabled();
  await override(page).check();
  await expect(fraction(page)).toHaveValue("0.5");
  await save(page);
});

test("invalid and blank drafts block save and mode switching without loss or numeric coercion", async ({ page }) => {
  await basic(page);
  await override(page).check();
  for (const value of ["", " ", "0", "1", "-0.1", "1.1", "0.5x", "NaN", "Infinity", "false", "1/2"]) {
    await fraction(page).fill(value);
    await expect(fraction(page)).toHaveAttribute("aria-invalid", "true");
    await page.getByRole("button", { name: "Validate and save", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("finite number strictly between 0 and 1");
    await expect(fraction(page)).toHaveValue(value);
  }
  await raw(page);
  await expect(fraction(page)).toHaveValue("1/2");
  expect((await (await page.request.get("api/v1/config")).json()).text).toBe(ADMIN_CONFIG);
  await fraction(page).fill("5e-1");
  await raw(page);
  expect(parse(await rawText(page)).defaults.compaction.backgroundFraction).toBe(0.5);
  await basic(page);
  await fraction(page).fill("");
  await override(page).uncheck();
  await save(page);
});

for (const value of ["'${EXAMPLE_FRACTION}'", "'0.5'", "[0.5]", "&fraction 0.5"]) {
  test(`unsafe ${value} requires Raw YAML and preserves unrelated edits`, async ({ page }) => {
    const text = ADMIN_CONFIG.replace("  thinkingLevel: medium", `  compaction:\n    backgroundFraction: ${value} # retained\n  thinkingLevel: medium`);
    await rawEditor(page).fill(text);
    await basic(page);
    await expect(region(page)).toContainText("Edit it explicitly in Raw YAML");
    await expect(fraction(page)).toHaveCount(0);
    await page.getByLabel("Default preferences", { exact: true }).fill("New guidance");
    await raw(page);
    expect(await rawText(page)).toBe(text.replace("Be concise.", "New guidance"));
    await rawEditor(page).fill(ADMIN_CONFIG.replace("  thinkingLevel: medium", "  compaction:\n    backgroundFraction: 0.7\n  thinkingLevel: medium"));
    await basic(page);
    await expect(fraction(page)).toHaveValue("0.7");
  });
}

for (const failure of ["validation", "conflict"]) {
  test(`${failure} retains compaction draft and persisted config`, async ({ page }) => {
    if (failure === "validation") await rawEditor(page).fill(ADMIN_CONFIG.replace("thinkingLevel: medium", "thinkingLevel: invalid"));
    await basic(page);
    await override(page).check();
    await fraction(page).fill("0.7");
    if (failure === "conflict") {
      const loaded = await (await page.request.get("api/v1/config")).json();
      const response = await page.request.post("api/v1/config", { headers: { "x-console-admin": "1" }, data: { operation: "save", text: ADMIN_CONFIG + "\n# external change\n", revision: loaded.revision } });
      expect(response.ok()).toBe(true);
    }
    await page.getByRole("button", { name: "Validate and save", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText(failure === "validation" ? "thinkingLevel" : "changed since");
    await expect(fraction(page)).toHaveValue("0.7");
    await raw(page);
    expect(parse(await rawText(page)).defaults.compaction.backgroundFraction).toBe(0.7);
    expect((await (await page.request.get("api/v1/config")).json()).text).toBe(ADMIN_CONFIG + (failure === "conflict" ? "\n# external change\n" : ""));
  });
}
