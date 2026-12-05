import { expect, test } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

test.skip(!process.env.SCREENSHOTS, "Opt-in schedule title screenshots (synthetic mock fixtures)");
const out = resolve(process.cwd(), "../../docs/screenshots/schedule-titles");
for (const [name, colorScheme, width] of [["light", "light", 1280], ["dark", "dark", 1280], ["mobile", "light", 390]] as const) {
  test(name, async ({ page }) => {
    mkdirSync(out, { recursive: true });
    await page.emulateMedia({ colorScheme });
    await page.setViewportSize({ width, height: 1000 });
    await page.goto("./#/c/C0GENERAL?tab=tasks");
    const open = page.getByRole("button", { name: "Open details panel" });
    if (await open.isVisible()) await open.click();
    const title = page.getByText("Daily digest <preview> & review", { exact: true });
    const row = title.locator("xpath=ancestor::li[1]");
    await row.getByText("Execution prompt", { exact: true }).click();
    await row.scrollIntoViewIfNeeded();
    await expect(title).toBeVisible();
    await page.waitForTimeout(200);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
    await page.screenshot({ path: `${out}/console-${name}.png`, scale: "css" });
  });
}
