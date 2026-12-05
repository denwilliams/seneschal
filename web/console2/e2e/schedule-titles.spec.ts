import { expect, test } from "@playwright/test";

// Titles are plain React text; instructions remain inspectable, not the display heading.
test("schedule titles and execution prompts stay separate and HTML is inert", async ({ page }) => {
  await page.goto("./#/c/C0GENERAL?tab=tasks");
  const title = page.getByText("Daily digest <preview> & review", { exact: true });
  await expect(title).toBeVisible();
  const row = title.locator("xpath=ancestor::li[1]");
  await expect(row.locator("preview")).toHaveCount(0);
  await expect(row.getByText("Post the daily digest", { exact: true })).toBeHidden();
  await row.getByText("Execution prompt", { exact: true }).click();
  await expect(row.getByText("Post the daily digest", { exact: true })).toBeVisible();
});

test("direct-message schedule titles and prompts remain hidden", async ({ page }) => {
  await page.goto("./#/c/D0PRIVATE?tab=tasks");
  await expect(page.getByText("content hidden", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("Daily digest <preview> & review", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Execution prompt", { exact: true })).toHaveCount(0);
});
