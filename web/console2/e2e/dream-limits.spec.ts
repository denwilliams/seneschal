import { expect, test, type Page } from "@playwright/test";
import { ADMIN_CONFIG } from "../mock/admin";
import { rawText } from "./yaml-editor-helper";

const conversations = "Conversations read per review";
const days = "Days before an unused entry is a candidate for forgetting";
const transcripts = "Debug transcripts kept per channel";
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const input = (page: Page, label: string) => page.getByLabel(label, { exact: true });
const override = (page: Page, label: string) => input(page, label + " explicit override");
const persisted = async (page: Page) => (await (await page.request.get("api/v1/config")).json()).text as string;
async function saveAndReopen(page: Page, text: string) {
  await button(page, "Validate and save").click();
  await expect(page.getByRole("status").filter({ hasText: "Saved. Reload completed" })).toBeVisible();
  expect(await persisted(page)).toBe(text);
  await button(page, "Reload persisted config").click();
  await expect.poll(() => rawText(page)).toBe(text);
  await button(page, "Basic settings").click();
}

test.beforeEach(async ({ page }) => {
  await page.request.post("__mock", { data: { reset: true } });
  await page.goto("./#/admin");
  await expect.poll(() => rawText(page)).toBe(ADMIN_CONFIG);
});

test("nightly settings retain explicit defaults and unset states through save and reopen", async ({ page }) => {
  const original = ADMIN_CONFIG + "dreams:\n  enabled: false # keep\n";
  await page.getByLabel("Raw configuration YAML").fill(original);
  await button(page, "Basic settings").click();
  const region = page.getByRole("region", { name: "Nightly memory review" });
  await expect(region).toContainText("it does not delete the entry");
  for (const [label, value] of [[conversations, "8"], [days, "90"]] as const) {
    await expect(override(page, label)).not.toBeChecked();
    await expect(input(page, label)).toBeDisabled();
    await expect(input(page, label)).toHaveAttribute("placeholder", value);
    await override(page, label).check();
    await expect(input(page, label)).toHaveValue(value);
  }
  await input(page, days).fill("120");
  await button(page, "Validate").click();
  await expect(page.getByRole("status").filter({ hasText: "Nothing saved or applied" })).toBeVisible();
  expect(await persisted(page)).toBe(ADMIN_CONFIG);

  await saveAndReopen(page, original + "  maxConversations: 8\n  forgetAfterDays: 120\n");
  await expect(override(page, conversations)).toBeChecked();
  await expect(input(page, conversations)).toHaveValue("8");
  await expect(input(page, days)).toHaveValue("120");
  await input(page, conversations).clear();
  await saveAndReopen(page, original + "  forgetAfterDays: 120\n");
  await expect(override(page, conversations)).not.toBeChecked();
  await expect(input(page, conversations)).toBeDisabled();
  await expect(input(page, days)).toHaveValue("120");
  await override(page, days).uncheck();
  await saveAndReopen(page, original);
  await expect(override(page, days)).not.toBeChecked();
  await expect(input(page, days)).toBeDisabled();
});

test("transcript retention distinguishes unset, explicit 14 and zero without changing neighboring YAML", async ({ page }) => {
  const original = ADMIN_CONFIG + "dreams:\n  enabled: false # keep\n  forgetAfterDays: 120 # keep\n";
  await page.getByLabel("Raw configuration YAML").fill(original);
  await button(page, "Basic settings").click();
  const region = page.getByRole("region", { name: "Nightly memory review" });
  await expect(region).toContainText("0 to stop writing new debug transcripts");
  await expect(region).toContainText("does not delete existing transcripts or disable the nightly review or its journal");
  await expect(region).toContainText("Restart the harness");
  await expect(override(page, transcripts)).not.toBeChecked();
  await expect(input(page, transcripts)).toBeDisabled();
  await expect(input(page, transcripts)).toHaveAttribute("placeholder", "14");
  await override(page, transcripts).check();
  await expect(input(page, transcripts)).toHaveValue("14");
  await saveAndReopen(page, original + "  keepTranscripts: 14\n");
  await expect(override(page, transcripts)).toBeChecked();
  await expect(input(page, transcripts)).toHaveValue("14");

  await input(page, transcripts).fill("0");
  await saveAndReopen(page, original + "  keepTranscripts: 0\n");
  await expect(override(page, transcripts)).toBeChecked();
  await expect(input(page, transcripts)).toHaveValue("0");

  await override(page, transcripts).uncheck();
  await saveAndReopen(page, original);
  await expect(override(page, transcripts)).not.toBeChecked();
  await expect(input(page, transcripts)).toBeDisabled();
  await expect(input(page, transcripts)).toHaveAttribute("placeholder", "14");
  await expect(input(page, days)).toHaveValue("120");
});

test("invalid numbers do not reach either the draft patch or the save endpoint", async ({ page }) => {
  await button(page, "Basic settings").click();
  await override(page, conversations).check();
  await override(page, days).check();
  await override(page, transcripts).check();
  const requests: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname.endsWith("/api/v1/config")) requests.push(request.postDataJSON().operation);
  });
  for (const [label, value, action] of [
    [conversations, "0", "Validate and save"], [days, "-1", "Validate"], [conversations, "1.25", "Raw YAML"],
    [days, "9007199254740992", "Validate and save"], [conversations, "1e2", "Validate"], [days, " ", "Validate and save"],
    [transcripts, "-1", "Validate and save"], [transcripts, "0.5", "Validate"], [transcripts, "9007199254740992", "Raw YAML"],
    [transcripts, "1e2", "Validate"], [transcripts, " ", "Validate and save"], [transcripts, "", "Validate and save"],
  ] as const) {
    await input(page, label).fill(value);
    await button(page, action).click();
    const qualifier = label === transcripts ? "non-negative" : "positive";
    await expect(page.getByRole("alert")).toContainText(`${label} must be a ${qualifier} safe integer`);
    await expect(input(page, label)).toHaveValue(value);
    await input(page, label).fill(label === transcripts ? "0" : label === conversations ? "11" : "45");
  }
  expect(requests).toEqual([]);
  expect(await persisted(page)).toBe(ADMIN_CONFIG);
  await button(page, "Raw YAML").click();
  await expect.poll(() => rawText(page)).toBe(ADMIN_CONFIG + "dreams:\n  maxConversations: 11\n  forgetAfterDays: 45\n  keepTranscripts: 0\n");
  expect(requests).toEqual(["patch"]);
});

test("references send only their own controls to Raw YAML; an unsafe parent sends all controls", async ({ page }) => {
  const text = ADMIN_CONFIG + "dreams:\n  maxConversations: '${EXAMPLE_LIMIT}' # keep\n  keepTranscripts: '${EXAMPLE_RETENTION}' # keep\n  forgetAfterDays: 90 # keep\n";
  const region = page.getByRole("region", { name: "Nightly memory review" });
  await page.getByLabel("Raw configuration YAML").fill(text);
  await button(page, "Basic settings").click();
  await expect(region).toContainText(`${conversations}: Use Raw YAML`);
  await expect(input(page, conversations)).toHaveCount(0);
  await expect(region).toContainText(`${transcripts}: Use Raw YAML`);
  await expect(input(page, transcripts)).toHaveCount(0);
  await input(page, days).fill("95");
  await button(page, "Raw YAML").click();
  await expect.poll(() => rawText(page)).toBe(text.replace("Days: 90", "Days: 95"));

  await page.getByLabel("Raw configuration YAML").fill(ADMIN_CONFIG + "dreams: {maxConversations: 8}\n");
  await button(page, "Basic settings").click();
  await expect(region).toContainText(`${conversations}: Use Raw YAML`);
  await expect(region).toContainText(`${days}: Use Raw YAML`);
  await expect(input(page, days)).toHaveCount(0);
  await expect(region).toContainText(`${transcripts}: Use Raw YAML`);
  await expect(input(page, transcripts)).toHaveCount(0);
});
