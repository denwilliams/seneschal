import { expect, test } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { rawEditor } from "./yaml-editor-helper";

// SCREENSHOTS=1 npm run e2e -- e2e/screenshots-compaction.spec.ts
const OUT = resolve(process.cwd(), "../../docs/screenshots/compaction-settings");
test.skip(!process.env.SCREENSHOTS, "opt-in synthetic mock review evidence");
for (const theme of ["light", "dark"] as const) for (const width of [1180, 390]) {
  test(`${theme} ${width}px: global compaction fraction`, async ({ page }) => {
    mkdirSync(OUT, { recursive: true });
    await page.request.post("__mock", { data: { reset: true } });
    await page.setViewportSize({ width, height: 1000 });
    await page.emulateMedia({ colorScheme: theme });
    await page.goto("./#/admin");
    await expect(rawEditor(page)).toBeVisible();
    await page.getByRole("button", { name: "Basic settings", exact: true }).click();
    if (width !== 390) {
      await page.getByLabel("Compaction background fraction explicit override", { exact: true }).check();
      await page.getByLabel("Compaction background fraction", { exact: true }).fill("0.65");
    }
    const target = page.getByRole("region", { name: "Global compaction settings", exact: true });
    await expect(target).toContainText(width === 390 ? "Unset — built-in default" : "Explicit override: 0.65");
    expect(await target.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await target.screenshot({ path: `${OUT}/${theme}-${width === 390 ? "mobile" : "desktop"}.png`, scale: "css" });
  });
}
