import { expect, test, type Page } from "@playwright/test";
import { parse } from "yaml";
import { ADMIN_CONFIG } from "../mock/admin";
import { rawEditor, rawText } from "./yaml-editor-helper";

const basic = (page: Page) => page.getByRole("button", { name: "Basic settings", exact: true }).click();
const raw = (page: Page) => page.getByRole("button", { name: "Raw YAML", exact: true }).click();
const control = (page: Page, scope: string) => page.getByLabel(scope + " canned-response buttons enabled", { exact: true });
const region = (page: Page, scope: string) => page.getByRole("region", { name: scope + " canned-response buttons", exact: true });
async function save(page: Page) {
  await page.getByRole("button", { name: "Validate and save", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Saved. Reload completed" })).toBeVisible();
}
async function reopen(page: Page) {
  await page.getByRole("button", { name: "Reload persisted config", exact: true }).click();
  await expect(rawEditor(page)).toBeVisible();
  await basic(page);
}
test.beforeEach(async ({ page }) => {
  await page.request.post("__mock", { data: { reset: true } });
  await page.goto("./#/admin");
  await expect.poll(() => rawText(page)).toBe(ADMIN_CONFIG);
});

test("unset controls remain disabled by default across validation, unrelated edits and save/reopen", async ({ page }) => {
  await basic(page);
  for (const scope of ["Default", "Channel"]) {
    await expect(control(page, scope)).toHaveValue("unset");
    await expect(region(page, scope)).toContainText("Effective: disabled (false) — built-in default");
  }
  await expect(region(page, "Default")).toContainText("fixed responses: yes, no, continue, stop and cancel");
  await page.getByRole("button", { name: "Validate", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Nothing saved or applied" })).toBeVisible();
  await save(page);
  await raw(page);
  expect(await rawText(page)).toBe(ADMIN_CONFIG);
  await basic(page);
  await page.getByLabel("Default preferences", { exact: true }).fill("Synthetic guidance.");
  await save(page);
  await reopen(page);
  await expect(control(page, "Default")).toHaveValue("unset");
  await expect(control(page, "Channel")).toHaveValue("unset");
  await raw(page);
  expect(await rawText(page)).toBe(ADMIN_CONFIG.replace("Be concise.", "Synthetic guidance."));
});

test("boolean overrides, effective sources and channel inheritance round-trip through the shared draft", async ({ page }) => {
  await basic(page);
  await control(page, "Default").selectOption("true");
  await expect(region(page, "Default")).toContainText("enabled (true) — explicit global default");
  await expect(region(page, "Channel")).toContainText("enabled (true) — inherited global default");
  await control(page, "Channel").selectOption("false");
  await expect(region(page, "Channel")).toContainText("disabled (false) — explicit channel override");
  await page.getByLabel("Channel", { exact: true }).selectOption("project-x");
  await expect(control(page, "Channel")).toHaveValue("unset");
  await expect(region(page, "Channel")).toContainText("enabled (true) — inherited global default");
  await control(page, "Channel").selectOption("true");
  await page.getByLabel("Channel", { exact: true }).selectOption("general");
  await expect(control(page, "Channel")).toHaveValue("false");
  await raw(page);
  const draft = await rawText(page);
  const expected = parse(ADMIN_CONFIG);
  expected.defaults.interactiveComponents = { enabled: true };
  expected.channels.general.interactiveComponents = { enabled: false };
  expected.channels["project-x"].interactiveComponents = { enabled: true };
  expect(parse(draft)).toEqual(expected);
  expect(draft.slice(draft.indexOf("webConsole:"))).toBe(ADMIN_CONFIG.slice(ADMIN_CONFIG.indexOf("webConsole:")));
  await basic(page);
  await page.getByRole("button", { name: "Validate", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Nothing saved or applied" })).toBeVisible();
  await save(page);
  await reopen(page);
  await expect(control(page, "Default")).toHaveValue("true");
  await expect(control(page, "Channel")).toHaveValue("false");
  await control(page, "Channel").selectOption("unset");
  await expect(region(page, "Channel")).toContainText("enabled (true) — inherited global default");
  await control(page, "Default").selectOption("false");
  await expect(region(page, "Channel")).toContainText("disabled (false) — inherited global default");
  await save(page);
  await reopen(page);
  await expect(control(page, "Default")).toHaveValue("false");
  await expect(control(page, "Channel")).toHaveValue("unset");
  await control(page, "Default").selectOption("unset");
  await save(page);
  await reopen(page);
  await expect(region(page, "Default")).toContainText("disabled (false) — built-in default");
  await raw(page);
  const removed = parse(await rawText(page));
  expect(removed.defaults.interactiveComponents).toBeNull();
  expect(removed.channels.general.interactiveComponents).toBeNull();
  expect(removed.channels["project-x"].interactiveComponents.enabled).toBe(true);
});

for (const mapping of ["'${BUTTONS}'", "&buttons\n    enabled: true", "{enabled: true}", "\n    enabled: 'false'", "[true]"]) {
  test(`unsupported mapping ${mapping} stays unchanged with honest effective state`, async ({ page }) => {
    const initial = ADMIN_CONFIG.replace("  preferences: Be concise.\n", "  preferences: Be concise.\n  interactiveComponents: " + mapping + "\n");
    await rawEditor(page).fill(initial);
    await basic(page);
    await expect(control(page, "Default")).toHaveCount(0);
    await expect(region(page, "Default")).toContainText("Use Raw YAML; it is retained unchanged");
    await expect(region(page, "Channel")).toContainText("Effective: unresolved / unsupported");
    await control(page, "Channel").selectOption("false");
    await expect(region(page, "Channel")).toContainText("disabled (false) — explicit channel override");
    await raw(page);
    const draft = await rawText(page);
    expect(draft.slice(0, draft.indexOf("channels:"))).toBe(initial.slice(0, initial.indexOf("channels:")));
    expect(parse(draft).channels.general.interactiveComponents).toEqual({ enabled: false });
  });
}

test("channel aliases use Raw fallback and leaf siblings and references survive unsetting", async ({ page }) => {
  const initial = ADMIN_CONFIG.replace("  preferences: Be concise.\n", "  preferences: Be concise.\n  interactiveComponents: &buttons\n    enabled: true\n")
    .replace("    description: Software factory", "    interactiveComponents: *buttons\n    description: Software factory");
  await rawEditor(page).fill(initial);
  await basic(page);
  await page.getByLabel("Channel", { exact: true }).selectOption("project-x");
  await expect(control(page, "Channel")).toHaveCount(0);
  await expect(region(page, "Channel")).toContainText("Use Raw YAML");
  await raw(page);
  expect(await rawText(page)).toBe(initial);
  const siblings = ADMIN_CONFIG.replace("  preferences: Be concise.\n", "  preferences: Be concise.\n  interactiveComponents:\n    enabled: true # leaf\n    futureOption: ${EXAMPLE} # keep sibling\n");
  await rawEditor(page).fill(siblings);
  await basic(page);
  await control(page, "Default").selectOption("unset");
  await raw(page);
  expect(await rawText(page)).toBe(siblings.replace("    enabled: true # leaf\n", ""));
});

test("server rejects malformed or out-of-scope patches without changing persistence and stale saves retain the draft", async ({ page }) => {
  const api = "api/v1/config";
  for (const value of ["false", "true", 0, 1, null, [], {}]) {
    const response = await page.request.post(api, { headers: { "x-console-admin": "1" }, data: { operation: "patch", text: ADMIN_CONFIG, edits: [{ path: ["defaults", "interactiveComponents", "enabled"], value }] } });
    expect(response.status()).toBe(422);
  }
  for (const path of [["defaults", "interactiveComponents"], ["defaults", "interactiveComponents", "callback"], ["channels", "new", "interactiveComponents", "enabled"]]) {
    const response = await page.request.post(api, { headers: { "x-console-admin": "1" }, data: { operation: "patch", text: ADMIN_CONFIG, edits: [{ path, value: true }] } });
    // The mock maps all patch errors to 422; real HTTP status coverage lives in admin-interactive.test.ts.
    expect(response.status()).toBe(422);
  }
  expect((await (await page.request.get(api)).json()).text).toBe(ADMIN_CONFIG);
  await basic(page);
  await control(page, "Default").selectOption("true");
  const before = await (await page.request.get(api)).json();
  const external = ADMIN_CONFIG.replace("Be concise.", "Synthetic host edit.");
  const hostSave = await page.request.post(api, { headers: { "x-console-admin": "1" }, data: { operation: "save", text: external, revision: before.revision } });
  expect(hostSave.ok()).toBe(true);
  await page.getByRole("button", { name: "Validate and save", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("changed since you loaded");
  await expect(control(page, "Default")).toHaveValue("true");
  expect((await (await page.request.get(api)).json()).text).toBe(external);
  await raw(page);
  expect(parse(await rawText(page)).defaults.interactiveComponents.enabled).toBe(true);
});
