import { expect, test } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

test.beforeEach(async ({ page }) => {
  // Synthetic events exercise invalidation/reconnect without a conversation node or Slack scrape.
  await page.addInitScript(() => {
    class Events {
      onopen?: () => void; onmessage?: (event: { data: string }) => void; onerror?: () => void;
      constructor(_url: string) { (window as any).__progressEvents = this; setTimeout(() => this.onopen?.(), 0); }
      close() {}
    }
    (window as any).EventSource = Events;
  });
});
const snapshot = (result = false) => ({ firstSequence: 8, lastSequence: result ? 10 : 9, truncated: true, deliveryUncertain: true,
  lastActivity: { stage: "implement", attempt: 2, at: new Date().toISOString() },
  entries: [
    { sequence: 8, stage: "implement", attempt: 2, agent: "coder", at: new Date().toISOString(), text: "Inspected workflow components and completed the durable progress journal.", important: false },
    { sequence: 9, stage: "implement", attempt: 2, agent: "coder", at: new Date().toISOString(), text: "Starting the focused test suite for restart reconciliation.", important: false },
    ...(result ? [{ sequence: 10, stage: "implement", attempt: 2, agent: "coder", at: new Date().toISOString(), text: "Tests passed; preparing the pull request for independent review.", important: true }] : []),
  ] });

test("live commentary arrives before completion; scoped events and reconnect replace retained snapshots", async ({ page }) => {
  let results = false, reads = 0;
  await page.route("**/api/v1/channels/C0PROJECT/workflows/wf_loop", async (route) => {
    const response = await route.fetch(); const body = await response.json(); reads++;
    body.run.progress = snapshot(results); await route.fulfill({ json: body });
  });
  await page.goto("./#/c/C0PROJECT?tab=tasks&run=wf_loop");
  const progress = page.getByTestId("workflow-progress");
  await expect(progress).toContainText("Starting the focused test suite");
  await expect(progress.locator("li")).toHaveCount(2);
  await expect(progress).toContainText("Earlier updates expired");
  await expect(progress).toContainText("Slack delivery is uncertain");
  const initialReads = reads;
  results = true;
  await page.evaluate(() => (window as any).__progressEvents.onmessage({ data: JSON.stringify({ type: "workflows", channelId: "OTHER", at: new Date().toISOString() }) }));
  await page.waitForTimeout(100); expect(reads).toBe(initialReads);
  await page.evaluate(() => (window as any).__progressEvents.onmessage({ data: JSON.stringify({ type: "workflows", channelId: "C0PROJECT", at: new Date().toISOString() }) }));
  await expect(progress).toContainText("Tests passed"); await expect(progress.locator("li")).toHaveCount(3);
  await page.evaluate(() => (window as any).__progressEvents.onerror());
  await expect.poll(() => reads).toBeGreaterThan(initialReads + 1);
  await expect(progress.locator("li")).toHaveCount(3);
  await expect(progress).toContainText("not a stage result or approval");
});

for (const [theme, width] of [["light", 1180], ["dark", 1180], ["light", 390]] as const) {
  test(`capture progress ${theme} ${width}`, async ({ page }) => {
    test.skip(!process.env.SCREENSHOTS, "opt-in synthetic rendered evidence");
    await page.setViewportSize({ width, height: 900 }); await page.emulateMedia({ colorScheme: theme });
    await page.route("**/api/v1/channels/C0PROJECT/workflows/wf_loop", async (route) => {
      const response = await route.fetch(); const body = await response.json(); body.run.progress = snapshot(true); await route.fulfill({ json: body });
    });
    await page.goto("./#/c/C0PROJECT?tab=tasks&run=wf_loop");
    if (width < 1024) await page.getByRole("button", { name: "Open details panel" }).click();
    await expect(page.getByTestId("workflow-progress")).toContainText("Tests passed");
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    const folder = resolve("../../docs/screenshots/workflow-progress"); mkdirSync(folder, { recursive: true });
    await page.screenshot({ path: `${folder}/${theme}-${width}.png`, scale: "css" });
  });
}
