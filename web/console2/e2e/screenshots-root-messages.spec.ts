import { expect, test } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { ADMIN_CONFIG } from "../mock/admin";
import { rawEditor } from "./yaml-editor-helper";

// SCREENSHOTS=1 npm run e2e -- e2e/screenshots-root-messages.spec.ts
const OUT = resolve(process.cwd(), "../../docs/screenshots/root-message-replies");
test.skip(!process.env.SCREENSHOTS, "set SCREENSHOTS=1 to regenerate synthetic review evidence");
for (const theme of ["light", "dark"] as const) for (const width of [1180, 390]) {
  test(`${theme} ${width}px: per-channel root-message reply states`, async ({ page }) => {
    mkdirSync(OUT, { recursive: true });
    await page.request.post("__mock", { data: { reset: true } });
    await page.setViewportSize({ width, height: 1000 });
    await page.emulateMedia({ colorScheme: theme });
    await page.goto("./#/admin");
    await rawEditor(page).fill(ADMIN_CONFIG);
    await page.getByRole("button", { name: "Basic settings", exact: true }).click();
    const target = page.getByRole("region", { name: "Root-message reply settings", exact: true });
    await page.getByLabel("Channel root-message replies", { exact: true }).selectOption(width === 390 ? "default" : "true");
    await expect(target).toContainText(width === 390 ? "Unset — built-in false" : "Explicit true");
    expect(await target.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await target.screenshot({ path: `${OUT}/${theme}-${width === 390 ? "mobile" : "desktop"}.png`, scale: "css" });
  });
}
