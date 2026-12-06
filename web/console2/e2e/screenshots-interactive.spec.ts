import { expect, test } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { ADMIN_CONFIG } from "../mock/admin";
import { rawEditor } from "./yaml-editor-helper";

// Opt-in synthetic fixtures: SCREENSHOTS=1 npm run e2e -- e2e/screenshots-interactive.spec.ts
const OUT = resolve(process.cwd(), "../../docs/screenshots/canned-response-settings");
test.skip(!process.env.SCREENSHOTS, "set SCREENSHOTS=1 to regenerate review evidence");
for (const theme of ["light", "dark"] as const) for (const width of [1180, 390]) {
  test(`${theme} ${width}px: global enablement and channel explicit false`, async ({ page }) => {
    mkdirSync(OUT, { recursive: true });
    await page.request.post("__mock", { data: { reset: true } });
    await page.setViewportSize({ width, height: 1300 });
    await page.emulateMedia({ colorScheme: theme });
    await page.goto("./#/admin");
    await rawEditor(page).fill(ADMIN_CONFIG.replace("  preferences: Be concise.\n", "  preferences: Be concise.\n  interactiveComponents:\n    enabled: true\n"));
    await page.getByRole("button", { name: "Basic settings", exact: true }).click();
    await expect(page.getByRole("region", { name: "Channel canned-response buttons", exact: true })).toContainText("enabled (true) — inherited global default");
    await page.getByLabel("Channel canned-response buttons enabled", { exact: true }).selectOption("false");
    for (const scope of ["Default", "Channel"]) {
      const target = page.getByRole("region", { name: scope + " canned-response buttons", exact: true });
      await expect(target).toContainText(scope === "Default" ? "enabled (true) — explicit global default" : "disabled (false) — explicit channel override");
      expect(await target.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await target.screenshot({ path: `${OUT}/${scope.toLowerCase()}-${theme}-${width === 390 ? "mobile" : "desktop"}.png`, scale: "css" });
    }
  });
}
