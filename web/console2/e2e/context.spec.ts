import { test, expect, type Page } from "@playwright/test";
import { parse } from "yaml";
import { ADMIN_CONFIG } from "../mock/admin";
import { rawEditor, rawText } from "./yaml-editor-helper";

const basic = (page: Page) => page.getByRole("button", { name: "Basic settings", exact: true }).click();
const raw = (page: Page) => page.getByRole("button", { name: "Raw YAML", exact: true }).click();
const field = (page: Page, name: string) => page.getByLabel(name, { exact: true });
const override = (page: Page, name: string) => field(page, name + " explicit override");
const region = (page: Page, scope: string) => page.getByRole("region", { name: scope + " history backfill", exact: true });
const names = ["thread backfill", "channel backfill", "DM backfill"];
const keys = ["threadBackfill", "channelBackfill", "dmBackfill"];
async function save(page: Page) {
  await page.getByRole("button", { name: "Validate and save", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Saved. Reload completed" })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "restart to rebind" })).toBeVisible();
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

test("viewing, validating and saving never materialises context defaults or enables channel history", async ({ page }) => {
  await basic(page);
  await expect(region(page, "Default")).toContainText("initial history backfill, not recent-conversation summaries");
  for (const scope of ["Default", "Channel"]) for (const [i, name] of names.entries()) {
    await expect(override(page, scope + " " + name)).not.toBeChecked();
    await expect(field(page, scope + " " + name)).toBeDisabled();
    await expect(field(page, scope + " " + name)).toHaveAttribute("placeholder", ["50", "0", "20"][i]!);
  }
  await page.getByRole("button", { name: "Validate", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Nothing saved or applied" })).toBeVisible();
  await save(page);
  await raw(page);
  expect(await rawText(page)).toBe(ADMIN_CONFIG);
  await reopen(page, ADMIN_CONFIG);
  await expect(override(page, "Default channel backfill")).not.toBeChecked();
});

test("global fields round-trip all values, explicit zero, removal and built-ins across modes and save/reopen", async ({ page }) => {
  await basic(page);
  for (const [i, name] of names.entries()) {
    await override(page, "Default " + name).check();
    await field(page, "Default " + name).fill(["75", "0", "9"][i]!);
  }
  await expect(region(page, "Channel")).toContainText("Inherited global default: 0");
  await expect(region(page, "Channel")).toContainText("Effective: 75");
  await raw(page);
  const patched = await rawText(page);
  const expected = parse(ADMIN_CONFIG);
  expected.defaults.context = { threadBackfill: 75, channelBackfill: 0, dmBackfill: 9 };
  expect(parse(patched)).toEqual(expected);
  expect(patched.slice(patched.indexOf("channels:"))).toBe(ADMIN_CONFIG.slice(ADMIN_CONFIG.indexOf("channels:")));
  await basic(page);
  await save(page);
  await reopen(page, patched);
  for (const [i, name] of names.entries()) {
    await expect(override(page, "Default " + name)).toBeChecked();
    await expect(field(page, "Default " + name)).toHaveValue(["75", "0", "9"][i]!);
    // Clearing a field means removal, not accidental zero.
    await field(page, "Default " + name).fill("");
    await expect(override(page, "Default " + name)).not.toBeChecked();
  }
  await save(page);
  await raw(page);
  const removed = await rawText(page);
  expect(parse(removed).defaults.context).toBeNull();
  await reopen(page, removed);
  await expect(region(page, "Default")).toContainText("Inherited built-in default: 50");
  await expect(region(page, "Default")).toContainText("Inherited built-in default: 0");
});

test("all channel fields edit, survive channel switches and restore global inheritance individually", async ({ page }) => {
  const initial = ADMIN_CONFIG.replace("  preferences: Be concise.\n", "  preferences: Be concise.\n  context: {threadBackfill: 80, channelBackfill: 0, dmBackfill: 40}\n");
  await rawEditor(page).fill(initial);
  await basic(page);
  for (const [i, name] of names.entries()) {
    await override(page, "Channel " + name).check();
    await field(page, "Channel " + name).fill(["0", "3", "0"][i]!);
  }
  await field(page, "Channel").selectOption("project-x");
  await expect(override(page, "Channel thread backfill")).not.toBeChecked();
  await expect(field(page, "Channel thread backfill")).toHaveAttribute("placeholder", "80");
  await field(page, "Channel").selectOption("general");
  await save(page);
  await raw(page);
  const patched = await rawText(page);
  const expected = parse(initial);
  expected.channels.general.context = { threadBackfill: 0, channelBackfill: 3, dmBackfill: 0 };
  expect(parse(patched)).toEqual(expected);
  await reopen(page, patched);
  for (const [i, name] of names.entries()) {
    await expect(field(page, "Channel " + name)).toHaveValue(["0", "3", "0"][i]!);
    await override(page, "Channel " + name).uncheck();
    await raw(page);
    const removed = await rawText(page);
    delete expected.channels.general.context[keys[i]!];
    // Empty block mappings parse as null; no other fields may change.
    if (i === 2) expected.channels.general.context = null;
    expect(parse(removed)).toEqual(expected);
    await basic(page);
  }
  await save(page);
  await raw(page);
  const removed = await rawText(page);
  await reopen(page, removed);
  await expect(region(page, "Channel")).toContainText("Effective: 80");
  await expect(region(page, "Channel")).toContainText("Inherited global default: 0");
  // Raw edits return to Basic without stomping siblings.
  await raw(page);
  await rawEditor(page).fill(removed.replace("threadBackfill: 80", "threadBackfill: 60"));
  await basic(page);
  await expect(field(page, "Default thread backfill")).toHaveValue("60");
});

test("invalid numeric drafts cannot switch mode or save and are never coerced or discarded", async ({ page }) => {
  await basic(page);
  for (const scope of ["Default", "Channel"]) {
    const name = scope + " channel backfill";
    await override(page, name).check();
    for (const value of ["-1", "1.5", "Infinity", "NaN", "wrong", "1e2", "9007199254740992", " "]) {
      await field(page, name).fill(value);
      await expect(field(page, name)).toHaveAttribute("aria-invalid", "true");
      await page.getByRole("button", { name: "Validate and save", exact: true }).click();
      await expect(page.getByRole("alert")).toContainText("must be a nonnegative integer");
      await raw(page);
      await expect(field(page, name)).toHaveValue(value);
      expect((await (await page.request.get("api/v1/config")).json()).text).toBe(ADMIN_CONFIG);
    }
    await field(page, name).fill("0");
  }
  await save(page);
  await raw(page);
  expect(parse(await rawText(page)).defaults.context.channelBackfill).toBe(0);
  expect(parse(await rawText(page)).channels.general.context.channelBackfill).toBe(0);
});

test("unsupported references and aliases show Raw guidance and survive sibling or unrelated edits", async ({ page }) => {
  const initial = ADMIN_CONFIG.replace("  preferences: Be concise.\n", "  preferences: Be concise.\n  context:\n    threadBackfill: \u0024{THREAD_COUNT} # keep reference\n    dmBackfill: 20\n")
    .replace("    description: Software factory", "    context: &ctx {threadBackfill: 30}\n    description: Software factory");
  await rawEditor(page).fill(initial);
  await basic(page);
  await expect(field(page, "Default thread backfill")).toHaveValue("\u0024{THREAD_COUNT}");
  await expect(field(page, "Default thread backfill")).toBeDisabled();
  await expect(override(page, "Default thread backfill")).toBeDisabled();
  await expect(region(page, "Default")).toContainText("Edit it explicitly in Raw YAML");
  await expect(region(page, "Channel")).toContainText("Unresolved / unsupported global value");
  await override(page, "Channel thread backfill").check();
  await expect(field(page, "Channel thread backfill")).toHaveValue("50");
  await override(page, "Default DM backfill").check(); // already checked; idempotent
  await field(page, "Default DM backfill").fill("0");
  await field(page, "Channel").selectOption("project-x");
  await expect(region(page, "Channel")).toContainText("Use Raw YAML");
  await raw(page);
  const patched = await rawText(page);
  expect(patched).toContain("threadBackfill: \u0024{THREAD_COUNT} # keep reference");
  expect(patched).toContain("context: &ctx {threadBackfill: 30}");
  expect(parse(patched).channels.general.context.threadBackfill).toBe(50);
  expect(parse(patched).defaults.context.dmBackfill).toBe(0);
});

for (const mapping of ["'\u0024{CONTEXT_MAPPING}'", "[unsupported]"]) {
  test(`unsupported global mapping ${mapping} stays unchanged and never seeds warning text`, async ({ page }) => {
    const initial = ADMIN_CONFIG.replace("  preferences: Be concise.\n", `  preferences: Be concise.\n  context: ${mapping}\n`);
    await rawEditor(page).fill(initial);
    await basic(page);
    await expect(region(page, "Default")).toContainText("Use Raw YAML");
    await expect(region(page, "Channel")).toContainText("Unresolved / unsupported global value");
    await override(page, "Channel channel backfill").check();
    await expect(field(page, "Channel channel backfill")).toHaveValue("0");
    await raw(page);
    const draft = await rawText(page);
    expect(parse(draft).defaults.context).toEqual(parse(initial).defaults.context);
    expect(parse(draft).channels.general.context).toEqual({ channelBackfill: 0 });
    expect(draft).not.toContain("Unresolved / unsupported");
  });
}
