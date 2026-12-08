import { expect, test } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

// Synthetic mock-backed evidence, not part of the normal browser suite.
test.skip(!process.env.SCREENSHOTS, "Opt-in scheduling limits screenshots");
const out = resolve(process.cwd(), "../../docs/screenshots/scheduling-limits");
for (const theme of ["light", "dark"] as const) {
  for (const [size, width, height] of [["desktop", 1180, 950], ["mobile", 390, 844]] as const) {
    test(`${theme} ${size} scheduling limits`, async ({ page }) => {
      mkdirSync(out, { recursive: true });
      await page.request.post("__mock", { data: { reset: true } });
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width, height });
      await page.goto("./#/admin");
      await page.getByRole("button", { name: "Basic settings", exact: true }).click();
      const limits = page.getByRole("region", { name: "Scheduling defaults", exact: true });
      await limits.getByLabel("Minimum interval (minutes) explicit override", { exact: true }).check();
      await limits.getByLabel("Minimum interval (minutes)", { exact: true }).fill("10");
      await limits.evaluate(el => el.scrollIntoView({ block: "start" }));
      await expect(limits).toBeInViewport({ ratio: 1 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(await page.getByRole("region", { name: "Configuration administration" }).evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      await expect(page.getByTestId("connection")).toContainText("Connected");
      await page.mouse.move(0, 0);
      await limits.screenshot({ path: resolve(out, `${theme}-${size}.png`), scale: "css" });
    });
  }
}
