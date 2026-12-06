import { expect, test, type BrowserContext } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

const KEY = "1760000000.000100";
const PATH = `./#/c/C0GENERAL/t/${KEY}`;
async function titles(context: BrowserContext, writable = true, hidden = false) {
  const state = { text: "Repair the garden timer", source: "auto", revision: 1, calls: [] as unknown[] };
  await context.route("**/api/v1/tree", async route => {
    const response = await route.fetch(); const data = await response.json();
    const channel = data.channels.find((c: { id: string }) => c.id === "C0GENERAL");
    const node = channel.nodes.find((n: { id: string }) => n.id === KEY);
    node.title = { text: state.text, source: state.source, revision: state.revision }; node.label = state.text;
    if (writable) node.canRename = true;
    if (hidden) channel.nodes = channel.nodes.filter((n: { id: string }) => n.id !== KEY);
    await route.fulfill({ response, json: data });
  });
  await context.route(url => url.pathname.endsWith(`/api/v1/channels/C0GENERAL/threads/${KEY}`), async route => {
    const response = await route.fetch(); const data = await response.json();
    data.title = { text: state.text, source: state.source, revision: state.revision };
    if (writable) data.canRename = true;
    await route.fulfill({ response, json: data });
  });
  await context.route(`**/api/v1/channels/C0GENERAL/threads/${KEY}/title`, async route => {
    const body = route.request().postDataJSON(); state.calls.push(body);
    expect(route.request().headers()["x-console-action"]).toBe("1");
    if (body.revision !== state.revision) return route.fulfill({ status: 409, json: { error: "The title changed. Refresh before renaming it again." } });
    state.text = body.title; state.source = "manual"; state.revision++;
    await route.fulfill({ json: { title: { text: state.text, source: state.source, revision: state.revision } } });
  });
  return state;
}

test("canonical title appears in navigation and header; rename persists across refresh and clients", async ({ context, page }) => {
  const state = await titles(context);
  await page.goto(PATH);
  await expect(page.locator("header").first()).toContainText(state.text);
  await expect(page.getByRole("button", { name: /Repair the garden timer/ })).toBeVisible();
  await page.getByRole("button", { name: "Rename conversation", exact: true }).click();
  await page.getByRole("textbox", { name: "Conversation name" }).fill("Garden timer — Monday schedule");
  await page.getByRole("button", { name: "Save name", exact: true }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await expect(page.locator("header").first()).toContainText("Garden timer — Monday schedule");
  await expect(page.getByRole("button", { name: /Garden timer — Monday schedule/ })).toBeVisible();
  await page.reload(); await expect(page.locator("header").first()).toContainText(state.text);
  const other = await context.newPage(); await other.goto(PATH); await expect(other.locator("header").first()).toContainText(state.text);
  expect(state.calls).toEqual([{ title: "Garden timer — Monday schedule", revision: 1 }]);
});

test("an older thread outside the navigation limit still has its canonical header and rename action", async ({ context, page }) => {
  await titles(context, true, true); await page.goto(PATH);
  await expect(page.locator("header").first()).toContainText("Repair the garden timer");
  await page.getByRole("button", { name: "Rename conversation", exact: true }).click();
  await page.getByRole("textbox", { name: "Conversation name" }).fill("Older garden plan");
  await page.getByRole("button", { name: "Save name", exact: true }).click();
  await expect(page.locator("header").first()).toContainText("Older garden plan");
});

test("stale rename is explicit and not retried; blank names are disabled and cancellation does nothing", async ({ context, page }) => {
  const state = await titles(context); await page.goto(PATH);
  await page.getByRole("button", { name: "Rename conversation", exact: true }).click();
  await page.getByRole("textbox", { name: "Conversation name" }).fill("   ");
  await expect(page.getByRole("button", { name: "Save name", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "Cancel", exact: true }).click(); expect(state.calls).toEqual([]);
  await page.getByRole("button", { name: "Rename conversation", exact: true }).click();
  state.text = "Another client changed this title"; state.revision++;
  await page.getByRole("textbox", { name: "Conversation name" }).fill("A stale editor name");
  await page.getByRole("button", { name: "Save name", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("The title changed");
  await expect(page.getByRole("button", { name: "Save name", exact: true })).toBeDisabled();
  expect(state.calls).toHaveLength(1);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("button", { name: "Rename conversation", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Conversation name" })).toHaveValue(state.text);
});

test("read-only, main and redacted DM conversations have no rename action", async ({ context, page }) => {
  await titles(context, false); await page.goto(PATH);
  await expect(page.locator("header").first()).toContainText("Repair the garden timer");
  await expect(page.getByRole("button", { name: "Rename conversation" })).toHaveCount(0);
  await page.goto("./#/c/C0GENERAL"); await expect(page.getByRole("button", { name: "Rename conversation" })).toHaveCount(0);
  await page.goto("./#/c/D0PRIVATE/t/1760002000.000400"); await expect(page.getByRole("button", { name: "Rename conversation" })).toHaveCount(0);
});

for (const theme of ["light", "dark"] as const) for (const width of [1180, 390]) test(`screenshot ${theme} ${width}: rename conversation`, async ({ context, page }) => {
  test.skip(!process.env.SCREENSHOTS, "opt-in synthetic UI evidence");
  await titles(context); await page.setViewportSize({ width, height: 850 }); await page.emulateMedia({ colorScheme: theme });
  await page.goto(PATH); await expect(page.locator("header").first()).toContainText("Repair the garden timer");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByRole("button", { name: "Rename conversation", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const out = resolve(process.cwd(), "../../docs/screenshots/thread-titles"); mkdirSync(out, { recursive: true });
  await page.screenshot({ path: `${out}/${theme}-${width === 390 ? "mobile" : "desktop"}.png`, scale: "css", animations: "disabled" });
});
