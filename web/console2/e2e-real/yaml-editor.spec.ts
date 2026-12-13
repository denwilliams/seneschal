import { expect, test } from "@playwright/test";
import { ADMIN_CONFIG } from "../mock/admin";
import { rawEditor, rawText } from "../e2e/yaml-editor-helper";

// Keep the real HTML, assets and security policy; only the config API needs a
// mock because the real-server fixture intentionally has no admin config store.
test("the locally bundled YAML editor works under the real server's CSP", async ({ page }) => {
  const problems: string[] = [];
  page.on("console", (message) => { if (message.type() === "error" || /Content Security Policy|Refused to/i.test(message.text())) problems.push(message.text()); });
  page.on("pageerror", (error) => problems.push(String(error)));
  await page.route("**/api/v1/config", (route) => route.fulfill({ json: { text: ADMIN_CONFIG, revision: "fixture" } }));
  const response = await page.goto("/console2/#/admin");
  expect(response!.headers()["content-security-policy"]).toBeTruthy();
  await expect.poll(() => rawText(page)).toBe(ADMIN_CONFIG);
  await expect(page.locator(".yaml-key").filter({ hasText: /^defaults$/ })).toBeVisible();
  await expect(page.locator(".cm-editor")).toHaveCSS("display", "flex");
  await expect(page.locator(".cm-gutters")).toHaveCSS("display", "flex");
  await page.getByRole("button", { name: "Fold all", exact: true }).click();
  await page.getByRole("navigation", { name: "Top-level YAML sections" }).getByRole("button", { name: "connectors", exact: true }).click();
  await expect(page.locator(".cm-line").filter({ hasText: /Authorization: Bearer/ })).toBeVisible();
  await rawEditor(page).press("Control+End");
  await rawEditor(page).press("#");
  await expect.poll(() => rawText(page)).toBe(ADMIN_CONFIG + "#");
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Reload persisted config" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Persisted configuration loaded" })).toBeVisible();
  await expect.poll(() => rawText(page)).toBe(ADMIN_CONFIG);
  // An inspect response is all the basic-settings mode needs to unmount and
  // remount the raw editor; keep checking CSP when the stylesheet is reused.
  await page.route("**/api/v1/config", (route) => route.fulfill({ json: {
    defaults: { compaction: { basic: true, present: false, defaultFraction: 0.5 }, recentConversations: { basic: true, values: {}, unsupported: [] }, context: { basic: true, values: {}, unsupported: [] } }, channels: [{ key: "general", respondToRootMessages: { basic: true, value: true }, recentConversations: { basic: true, values: {}, unsupported: [] }, context: { basic: true, values: {}, unsupported: [] } }], connectors: [],
    schedules: { basic: true, present: false, defaultTimezone: "UTC", limits: {
      maxPerChannel: { basic: true, present: false, defaultValue: 20 },
      minIntervalMinutes: { basic: true, present: true, value: 9, defaultValue: 5 },
    } },
    dreams: {
      maxConversations: { basic: true, present: false, defaultValue: 8 },
      forgetAfterDays: { basic: true, present: true, value: 120, defaultValue: 90 },
      keepTranscripts: { basic: true, present: true, value: 0, defaultValue: 14 },
    },
    contextDefaults: { threadBackfill: 50, channelBackfill: 0, dmBackfill: 20 },
    recentConversationDefaults: { enabled: true, debounceSeconds: 60, maxThreads: 10, model: "deepseek-flash", maxTranscriptChars: 8000 },
  } }));
  await page.getByRole("button", { name: "Basic settings", exact: true }).click();
  await expect(rawEditor(page)).toHaveCount(0);
  await expect(page.getByLabel("Channel root-message replies", { exact: true })).toHaveValue("true");
  await expect(page.getByLabel("Compaction background fraction", { exact: true })).toBeDisabled();
  await expect(page.getByRole("region", { name: "Global compaction settings", exact: true })).toContainText("built-in default: 0.5");
  await expect(page.getByRole("region", { name: "Scheduling defaults", exact: true })).toContainText("built-in default: UTC");
  await expect(page.getByLabel("Default scheduling timezone", { exact: true })).toHaveAttribute("placeholder", "UTC");
  await expect(page.getByLabel("Maximum schedules per channel", { exact: true })).toHaveAttribute("placeholder", "20");
  await expect(page.getByLabel("Minimum interval (minutes)", { exact: true })).toHaveValue("9");
  await expect(page.getByLabel("Debug transcripts kept per channel", { exact: true })).toHaveValue("0");
  await expect(page.getByRole("region", { name: "Default history backfill", exact: true })).toContainText("Inherited built-in default: 0");
  await expect(page.getByLabel("Default channel backfill explicit override", { exact: true })).not.toBeChecked();
  await expect(page.getByRole("region", { name: "Default recent conversations", exact: true })).toContainText("Inherited built-in default: 60");
  await page.getByRole("button", { name: "Raw YAML", exact: true }).click();
  await expect.poll(() => rawText(page)).toBe(ADMIN_CONFIG);
  await expect(page.locator(".cm-editor")).toHaveCSS("display", "flex");
  expect(problems).toEqual([]);
});
