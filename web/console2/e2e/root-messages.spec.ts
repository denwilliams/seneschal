import { test, expect, type Page } from "@playwright/test";
import { parse } from "yaml";
import { ADMIN_CONFIG } from "../mock/admin";
import { rawEditor, rawText } from "./yaml-editor-helper";

const basic = (page: Page) => page.getByRole("button", { name: "Basic settings", exact: true }).click();
const raw = (page: Page) => page.getByRole("button", { name: "Raw YAML", exact: true }).click();
const control = (page: Page) => page.getByLabel("Channel root-message replies", { exact: true });
const region = (page: Page) => page.getByRole("region", { name: "Root-message reply settings", exact: true });
async function save(page: Page) {
  await page.getByRole("button", { name: "Validate and save", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Saved. Reload completed" })).toContainText("restart to rebind");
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

test("unset and explicit false stay distinct; viewing and unrelated edits never persist defaults", async ({ page }) => {
  await basic(page);
  await expect(control(page)).toHaveValue("default");
  await expect(region(page)).toContainText("Unset — built-in false");
  await expect(region(page)).toContainText("without a mention");
  await expect(region(page)).toContainText("inactive threads");
  await control(page).selectOption("default"); // removing an absent override is a no-op
  await page.getByRole("button", { name: "Validate", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Nothing saved or applied" })).toBeVisible();
  await save(page);
  await raw(page);
  expect(await rawText(page)).toBe(ADMIN_CONFIG);
  await basic(page);
  await page.getByLabel("Description", { exact: true }).fill("Edited description");
  await page.getByLabel("Channel", { exact: true }).selectOption("project-x");
  await expect(control(page)).toHaveValue("false");
  await expect(region(page)).toContainText("Explicit false");
  await raw(page);
  expect(await rawText(page)).toBe(ADMIN_CONFIG.replace("description: Team assistant", "description: Edited description"));
});

test("true, false and removal survive channel switches, Basic/Raw changes and save/reopen", async ({ page }) => {
  await basic(page);
  for (const value of ["true", "false", "default"]) {
    await page.getByLabel("Channel", { exact: true }).selectOption("general");
    await control(page).selectOption(value);
    await page.getByLabel("Channel", { exact: true }).selectOption("project-x");
    await expect(control(page)).toHaveValue("false");
    await page.getByLabel("Channel", { exact: true }).selectOption("general");
    await expect(control(page)).toHaveValue(value);
    await raw(page);
    const text = await rawText(page);
    const expected = parse(ADMIN_CONFIG);
    if (value !== "default") expected.channels.general.respondToRootMessages = value === "true";
    expect(parse(text)).toEqual(expected);
    expect(text.slice(text.indexOf("webConsole:"))).toBe(ADMIN_CONFIG.slice(ADMIN_CONFIG.indexOf("webConsole:")));
    await basic(page);
    await save(page);
    await reopen(page, text);
    await expect(control(page)).toHaveValue(value);
  }
  await raw(page);
  await rawEditor(page).fill(ADMIN_CONFIG.replace("respondToRootMessages: false", "respondToRootMessages: true"));
  await basic(page);
  await page.getByLabel("Channel", { exact: true }).selectOption("project-x");
  await expect(control(page)).toHaveValue("true");
  await control(page).selectOption("default");
  await raw(page);
  expect(parse(await rawText(page)).channels["project-x"].respondToRootMessages).toBeUndefined();
  await basic(page);
  await save(page);
});

test("root-message and scheduling timezone edits share the draft and save/reopen", async ({ page }) => {
  await basic(page);
  const timezone = page.getByLabel("Default scheduling timezone", { exact: true });
  const timezoneOverride = page.getByLabel("Default scheduling timezone explicit override", { exact: true });
  await control(page).selectOption("true");
  await timezoneOverride.check();
  await timezone.fill("Europe/London");
  await raw(page);
  const changed = await rawText(page);
  expect(parse(changed).channels.general.respondToRootMessages).toBe(true);
  expect(parse(changed).schedules.timezone).toBe("Europe/London");
  await basic(page);
  await save(page);
  await reopen(page, changed);
  await expect(control(page)).toHaveValue("true");
  await expect(timezone).toHaveValue("Europe/London");
  await timezoneOverride.uncheck();
  await control(page).selectOption("default");
  await save(page);
  await raw(page);
  const removed = await rawText(page);
  expect(parse(removed).channels.general.respondToRootMessages).toBeUndefined();
  expect(parse(removed).schedules?.timezone).toBeUndefined();
  await reopen(page, removed);
  await expect(control(page)).toHaveValue("default");
  await expect(timezoneOverride).not.toBeChecked();
});

for (const value of ["'\u0024{ROOT_REPLY}'", "'false'", "[false]", "&flag true"]) {
  test(`unsupported ${value} requires Raw YAML and survives unrelated edits`, async ({ page }) => {
    const text = ADMIN_CONFIG.replace("    description: Team assistant", `    respondToRootMessages: ${value} # retained\n    description: Team assistant`);
    await rawEditor(page).fill(text);
    await basic(page);
    await expect(control(page)).toBeDisabled();
    await expect(region(page)).toContainText("Edit it explicitly in Raw YAML");
    await page.getByLabel("Description", { exact: true }).fill("New description");
    await raw(page);
    expect(await rawText(page)).toBe(text.replace("description: Team assistant", "description: New description"));
  });
}

for (const failure of ["validation", "conflict"]) {
  test(`${failure} keeps the root-message draft and never overwrites persisted config`, async ({ page }) => {
    if (failure === "validation") await rawEditor(page).fill(ADMIN_CONFIG.replace("thinkingLevel: medium", "thinkingLevel: invalid"));
    await basic(page);
    await control(page).selectOption("true");
    if (failure === "conflict") {
      const loaded = await (await page.request.get("api/v1/config")).json();
      const response = await page.request.post("api/v1/config", { headers: { "x-console-admin": "1" }, data: { operation: "save", text: ADMIN_CONFIG + "\n# external change\n", revision: loaded.revision } });
      expect(response.ok()).toBe(true);
    }
    await page.getByRole("button", { name: "Validate and save", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText(failure === "validation" ? "thinkingLevel" : "changed since");
    await expect(control(page)).toHaveValue("true");
    await raw(page);
    const text = await rawText(page);
    expect(parse(text).channels.general.respondToRootMessages).toBe(true);
    expect((await (await page.request.get("api/v1/config")).json()).text).toBe(ADMIN_CONFIG + (failure === "conflict" ? "\n# external change\n" : ""));
    await basic(page);
    await expect(control(page)).toHaveValue("true");
  });
}
