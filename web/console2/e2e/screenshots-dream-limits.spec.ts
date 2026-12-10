import { expect, test } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

// Opt in against the synthetic mock: SCREENSHOTS=1 npm run e2e -- screenshots-dream-limits
test.skip(!process.env.SCREENSHOTS, "Opt-in nightly memory review screenshots");
const out = resolve(process.cwd(), "../../docs/screenshots/nightly-memory-review");
for (const theme of ["light", "dark"] as const) {
  for (const [size, width, height] of [["desktop", 1180, 950], ["mobile", 390, 844]] as const) {
    test(`${theme} ${size} nightly memory review limits`, async ({ page }) => {
      mkdirSync(out, { recursive: true });
      await page.request.post("__mock", { data: { reset: true } });
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width, height });
      await page.goto("./#/admin");
      await page.getByRole("button", { name: "Basic settings", exact: true }).click();
      const section = page.getByRole("region", { name: "Nightly memory review", exact: true });
      const transcripts = "Debug transcripts kept per channel";
      if (theme === "dark") {
        await section.getByLabel(transcripts + " explicit override", { exact: true }).check();
        await section.getByLabel(transcripts, { exact: true }).fill("0");
      }
      await section.getByRole("heading").click();
      await section.evaluate(el => el.scrollIntoView({ block: "start" }));
      await expect(section).toBeInViewport({ ratio: 1 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(await page.getByRole("region", { name: "Configuration administration" }).evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      await page.mouse.move(0, 0);
      await section.screenshot({ path: resolve(out, `${theme}-${size}.png`), scale: "css" });
    });
  }
}
