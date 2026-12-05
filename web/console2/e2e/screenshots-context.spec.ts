import { expect, test } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { ADMIN_CONFIG } from "../mock/admin";
import { rawEditor } from "./yaml-editor-helper";

// Opt-in synthetic mock evidence: SCREENSHOTS=1 npm run e2e -- e2e/screenshots-context.spec.ts
const OUT = resolve(process.cwd(), "../../docs/screenshots/history-backfill");
test.skip(!process.env.SCREENSHOTS, "set SCREENSHOTS=1 to regenerate review evidence");
for (const theme of ["light", "dark"] as const) for (const width of [1180, 390]) {
  test(`${theme} ${width}px: inherited history counts and explicit zero`, async ({ page }) => {
    mkdirSync(OUT, { recursive: true });
    await page.request.post("__mock", { data: { reset: true } });
    await page.setViewportSize({ width, height: 1300 });
    await page.emulateMedia({ colorScheme: theme });
    await page.goto("./#/admin");
    await rawEditor(page).fill(ADMIN_CONFIG.replace("  preferences: Be concise.\n", "  preferences: Be concise.\n  context: {threadBackfill: 75, dmBackfill: 20}\n")
      .replace("    preferences: Summarise decisions.\n", "    preferences: Summarise decisions.\n    context: {threadBackfill: 0}\n"));
    await page.getByRole("button", { name: "Basic settings", exact: true }).click();
    const target = page.getByRole("region", { name: "Channel history backfill", exact: true });
    await expect(target).toContainText("Inherited global default: 75");
    await expect(target).toContainText("Effective: 0");
    expect(await target.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await target.screenshot({ path: `${OUT}/${theme}-${width === 390 ? "mobile" : "desktop"}.png`, scale: "css" });
  });
}
