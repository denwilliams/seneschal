import { test, expect, type Page } from "@playwright/test";
import { parse } from "yaml";
import { ADMIN_CONFIG } from "../mock/admin";
import { rawText } from "./yaml-editor-helper";

const max = "Maximum schedules per channel";
const min = "Minimum interval (minutes)";
const editor = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const input = (page: Page, label: string) => page.getByLabel(label, { exact: true });
const toggle = (page: Page, label: string) => input(page, label + " explicit override");
const persisted = async (page: Page) => (await (await page.request.get("api/v1/config")).json()).text as string;
async function save(page: Page) {
  await editor(page, "Validate and save").click();
  await expect(page.getByRole("status").filter({ hasText: "Saved. Reload completed" })).toBeVisible();
}
async function reopen(page: Page, text: string) {
  await editor(page, "Reload persisted config").click();
  await expect.poll(() => rawText(page)).toBe(text);
  await editor(page, "Basic settings").click();
}

test.beforeEach(async ({ page }) => {
  await page.request.post("__mock", { data: { reset: true } });
  await page.goto("./#/admin");
  await expect.poll(() => rawText(page)).toBe(ADMIN_CONFIG);
});

test("shows unset and explicit defaults independently through Validate, save and reopen", async ({ page }) => {
  await editor(page, "Basic settings").click();
  await expect(page.getByRole("region", { name: "Scheduling defaults" })).toContainText("Restart the harness after changing either scheduling limit");
  for (const [label, fallback] of [[max, "20"], [min, "5"]] as const) {
    await expect(toggle(page, label)).not.toBeChecked();
    await expect(input(page, label)).toBeDisabled();
    await expect(input(page, label)).toHaveAttribute("placeholder", fallback);
    await toggle(page, label).check();
    await expect(input(page, label)).toHaveValue(fallback);
  }
  await input(page, min).fill("9");
  await editor(page, "Raw YAML").click();
  const added = await rawText(page);
  expect(parse(added).schedules).toEqual({ maxPerChannel: 20, minIntervalMinutes: 9 });
  expect(added).toContain(ADMIN_CONFIG.trimEnd());
  await editor(page, "Basic settings").click();
  await expect(input(page, max)).toHaveValue("20");
  await expect(input(page, min)).toHaveValue("9");
  await editor(page, "Validate").click();
  await expect(page.getByRole("status").filter({ hasText: "Nothing saved or applied" })).toBeVisible();
  expect(await persisted(page)).toBe(ADMIN_CONFIG);
  await save(page);
  await reopen(page, added);
  await expect(toggle(page, max)).toBeChecked();
  await expect(input(page, max)).toHaveValue("20");
  await toggle(page, max).uncheck();
  await input(page, min).fill("5");
  await save(page);
  const changed = await persisted(page);
  expect(parse(changed).schedules).toEqual({ minIntervalMinutes: 5 });
  await reopen(page, changed);
  await expect(toggle(page, max)).not.toBeChecked();
  await expect(input(page, max)).toBeDisabled();
  await expect(toggle(page, min)).toBeChecked();
  await expect(input(page, min)).toHaveValue("5");
});

test("invalid drafts give field-specific feedback and remain editable without a save", async ({ page }) => {
  await editor(page, "Basic settings").click();
  await toggle(page, max).check();
  await toggle(page, min).check();
  for (const [label, value] of [[max, "0"], [min, "-1"], [max, "1.25"], [min, "9007199254740992"], [max, "wrong"], [min, ""]] as const) {
    await input(page, label).fill(value);
    await editor(page, "Validate and save").click();
    await expect(page.getByRole("alert")).toContainText(label + " must be a positive safe integer");
    await expect(input(page, label)).toHaveValue(value);
    expect(await persisted(page)).toBe(ADMIN_CONFIG);
    await input(page, label).fill(label === max ? "21" : "6");
  }
  await input(page, min).fill("1.5");
  await editor(page, "Raw YAML").click();
  await expect(page.getByRole("alert")).toContainText(min + " must be a positive safe integer");
  await expect(input(page, min)).toHaveValue("1.5");
  await input(page, min).fill("6");
  await editor(page, "Raw YAML").click();
  expect(parse(await rawText(page)).schedules).toEqual({ maxPerChannel: 21, minIntervalMinutes: 6 });
});

test("an unsupported limit points to Raw YAML but does not block editing its literal sibling", async ({ page }) => {
  const text = ADMIN_CONFIG + "schedules:\n  maxPerChannel: '${EXAMPLE_LIMIT}' # keep the reference\n  minIntervalMinutes: 9 # keep the comment\n";
  await page.getByLabel("Raw configuration YAML").fill(text);
  await editor(page, "Basic settings").click();
  await expect(page.getByRole("region", { name: "Scheduling defaults" })).toContainText(`${max}: Use Raw YAML`);
  await expect(input(page, max)).toHaveCount(0);
  await expect(input(page, min)).toHaveValue("9");
  await input(page, min).fill("8");
  await editor(page, "Raw YAML").click();
  expect(await rawText(page)).toBe(text.replace("Minutes: 9", "Minutes: 8"));
  expect(await persisted(page)).toBe(ADMIN_CONFIG);
});
