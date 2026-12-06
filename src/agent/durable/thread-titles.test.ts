import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { FactoryPresence } from "../../slack/factory-presence.ts";
import { aRun, FakeSlack, MemoryRuns, slackFactoryChannel } from "../../slack/factory-test-support.ts";
import { DurableChannelStore } from "./channel-store.ts";
import { ThreadTitleFamily, TitleBackfillDoc, emptyTitle, openingTitle, validTitle } from "./thread-titles.ts";

async function fixture(t: TestContext, channelId = "C1") {
  const root = await mkdtemp(join(tmpdir(), "thread-titles-"));
  await mkdir(join(root, "workspace"));
  const faux = fauxProvider({ provider: "fixture", models: [{ id: "model" }], tokensPerSecond: 1_000_000 });
  const models = createModels(); models.setProvider(faux.provider);
  const opts = { storageDir: join(root, "store"), workspace: join(root, "workspace"), channelId, models,
    model: { provider: "fixture", modelId: "model" }, allowedModels: ["fixture/model"] };
  let store = await DurableChannelStore.open(opts);
  t.after(async () => { await store.close(); await rm(root, { recursive: true, force: true }); });
  return { get store() { return store; }, faux, restart: async () => { await store.close(); store = await DurableChannelStore.open(opts); } };
}
async function ask(f: Awaited<ReturnType<typeof fixture>>, key: string, text: string, requestId = key + text) {
  f.faux.setResponses([fauxAssistantMessage("A safe synthetic reply")]);
  await f.store.wait(await f.store.submit(key, { requestId, content: text, userId: "U1" }));
}
// The scheduling method deliberately returns immediately. Tests wait for its separate maintenance job.
async function maintain(store: DurableChannelStore, keys: string[]) {
  store.scheduleThreadTitles(keys);
  await (store as any).titleWork;
}

test("opening extraction is concise, plain, contextual and refuses empty/generic/history input", () => {
  assert.equal(openingTitle("Please fix the garden timer. It misses Mondays."), "fix the garden timer");
  assert.equal(openingTitle("[unrelated history]\n\n<@U1> says:\n\nCould you check the solar inverter?"), "check the solar inverter");
  assert.equal(openingTitle("Hello!\n\nPlan the garden irrigation"), "Plan the garden irrigation");
  for (const text of ["", "hi", "thanks", "yes", "[history from a different topic]", "<tool>hidden tool result</tool>"]) assert.equal(openingTitle(text), undefined);
  assert.ok(openingTitle("Repair the " + "garden timer ".repeat(20))!.length <= 80);
  for (const title of ["", "  padded", "line\nbreak", "a\u202eb", "<img src=x>", "a".repeat(121), "\u200b"]) assert.equal(validTitle(title), false, title);
  assert.equal(validTitle("Garden timer — Monday schedule"), true);
});

// Use the production context producer, then the same context/body/speaker ordering as SlackApp.runAgent.
async function factoryContext(t: TestContext, issueTitle = "Synthetic issue with brackets ] [ and escaped\n\nnewlines") {
  const channel = await slackFactoryChannel(t);
  const runs = new MemoryRuns();
  const run = aRun({ issueTitle });
  run.slack.ts = "1700000000.000038";
  runs.put(run);
  const presence = new FactoryPresence({ slack: new FakeSlack(), store: () => runs });
  const context = await presence.contextForThread(channel, run.slack.ts);
  assert.ok(context);
  return context;
}

test("factory speaker frames exclude the whole production harness preamble", async t => {
  const context = await factoryContext(t);
  assert.match(context, /\nThe run's reports/);
  for (const history of ["", "[Unrelated history from Slack]\n\n"]) {
    const framed = `${history}<@U1> says:\n\n${context}\n\nWhy did review fail?`;
    assert.equal(openingTitle(framed), "Why did review fail");
    assert.equal(openingTitle(framed.replace(/\n/g, "\r\n")), "Why did review fail");
  }
  const longContext = await factoryContext(t, "Internal context words ] [ ".repeat(300));
  assert.ok(longContext.length > 4000, "the preamble must not consume the user extraction budget");
  assert.equal(openingTitle(`<@U1> says:\n\n${longContext}\n\nWhy did review fail?`), "Why did review fail");
  assert.equal(openingTitle(`<@U1> says:\n\n${context}`), undefined);
  for (const message of ["", "hi", "thanks"]) {
    assert.equal(openingTitle(`<@U1> says:\n\n${context}\n\n${message}`), undefined);
  }
  for (const preamble of [
    "[Unknown internal wrapper\nThese internal words must not become a title]",
    "[From the harness, not from the person: incomplete\nThese internal words must not become a title",
    context.slice(0, -1),
  ]) {
    assert.equal(openingTitle(`<@U1> says:\n\n${preamble}\n\nWhy did review fail?`), undefined);
  }
  assert.equal(openingTitle(`<@U1> says:\n\n${context}\n\n[Unknown wrapper\nThese internal words must not become a title]`), undefined);
});

test("factory status titles publish only user words and persist across restart", async t => {
  const context = await factoryContext(t);
  const f = await fixture(t); const key = "1700000000.000038"; const emptyKey = "1700000000.000039";
  await ask(f, key, `[Unrelated Slack history]\n\n<@U1> says:\n\n${context}\n\nWhy did review fail?`);
  await ask(f, emptyKey, `<@U1> says:\n\n${context}\n\nthanks`);
  await maintain(f.store, [key, emptyKey]);
  const expected = { text: "Why did review fail", source: "auto", revision: 1 };
  assert.deepEqual(await f.store.threadTitle(key), expected);
  assert.deepEqual((await f.store.consoleRoutes()).find(route => route.threadKey === key)?.title, expected);
  assert.equal(await f.store.threadTitle(emptyKey), undefined, "no harness line may replace the fallback");
  await f.restart(); await maintain(f.store, [key, emptyKey]);
  assert.deepEqual(await f.store.threadTitle(key), expected);
  assert.equal(await f.store.threadTitle(emptyKey), undefined);
  await ask(f, key, `<@U1> says:\n\n${context}\n\nAn unrelated follow up topic`);
  await maintain(f.store, [key]);
  assert.deepEqual(await f.store.threadTitle(key), expected);
});

test("ordinary and legacy threads name only their own opening, persist and remain stable", async t => {
  const f = await fixture(t);
  await f.store.appendMainContext("slack.context", "UNRELATED secret coordinator topic");
  await ask(f, "1700000000.1", "[backfilled unrelated material]\n\n<@U1> says:\n\nFix the garden timer");
  const before = (await f.store.consoleRoutes())[0]!;
  await maintain(f.store, [before.threadKey]);
  assert.deepEqual(await f.store.threadTitle(before.threadKey), { text: "Fix the garden timer", source: "auto", revision: 1 });
  const calls = f.faux.state.callCount;
  await ask(f, before.threadKey, "Now discuss a completely different subject");
  await maintain(f.store, [before.threadKey, before.threadKey]);
  assert.equal(f.faux.state.callCount, calls + 1, "naming never calls a provider");
  await f.restart(); await maintain(f.store, [before.threadKey]);
  assert.equal((await f.store.threadTitle(before.threadKey))?.text, "Fix the garden timer");
  assert.equal((await f.store.consoleRoutes())[0]?.forkedFromEntry, before.forkedFromEntry);
});

test("empty/failed/unchanged work is not retried, but new own context can name a thread", async t => {
  const f = await fixture(t);
  await f.store.conversationIdFor("1700000000.2");
  await maintain(f.store, ["1700000000.2"]);
  assert.equal(await f.store.threadTitle("1700000000.2"), undefined);
  const harness = (f.store as any).harness;
  const original = harness.conversation.bind(harness);
  let reads = 0;
  harness.conversation = async (...args: unknown[]) => { reads++; return original(...args); };
  await maintain(f.store, ["1700000000.2"]);
  assert.equal(reads, 0);
  await ask(f, "1700000000.2", "hi"); await maintain(f.store, ["1700000000.2"]);
  assert.equal(await f.store.threadTitle("1700000000.2"), undefined);
  await ask(f, "1700000000.2", "Inspect the garden lights");
  harness.conversation = async () => { throw new Error("synthetic unavailable generation source"); };
  await maintain(f.store, ["1700000000.2"]);
  harness.conversation = original;
  await f.restart(); await maintain(f.store, ["1700000000.2"]);
  assert.equal(await f.store.threadTitle("1700000000.2"), undefined, "failed attempts are spent across restarts");
  await ask(f, "1700000000.2", "Inspect the garden lights again"); await maintain(f.store, ["1700000000.2"]);
  assert.equal((await f.store.threadTitle("1700000000.2"))?.text, "Inspect the garden lights");
});

test("manual title wins a pending generation, stale editors fail, and rename never changes identity/history", async t => {
  const f = await fixture(t); const key = "1700000000.3";
  await ask(f, key, "Repair the garden gate");
  const harness = (f.store as any).harness;
  const original = harness.conversation.bind(harness);
  let entered!: () => void, release!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  harness.conversation = async (...args: unknown[]) => { entered(); await gate; return original(...args); };
  f.store.scheduleThreadTitles([key]); await waiting;
  assert.deepEqual(await f.store.renameThread(key, "Garden gate repair", 0), { text: "Garden gate repair", source: "manual", revision: 1 });
  release(); await (f.store as any).titleWork; harness.conversation = original;
  assert.equal((await f.store.threadTitle(key))?.text, "Garden gate repair");
  const id = await f.store.conversationIdFor(key); const turns = await f.store.threadTurns(key);
  const edits = await Promise.all([f.store.renameThread(key, "Gate repair follow-up", 1), f.store.renameThread(key, "Stale editor title", 1)]);
  assert.equal(edits.filter(edit => edit === "conflict").length, 1);
  assert.equal(await f.store.conversationIdFor(key), id); assert.deepEqual(await f.store.threadTurns(key), turns);
  await f.restart(); await maintain(f.store, [key]); assert.equal((await f.store.threadTitle(key))?.source, "manual");
});

test("spawned summaries are canonical without parent reads, including bounded legacy backfill", async t => {
  const f = await fixture(t);
  await ask(f, "coordinator", "Unrelated coordinator material");
  await f.store.recordTurnOrigin("coordinator", { sourceTs: "1.1", requestId: "source", userId: "U1", threadTs: "" });
  const transition = await f.store.intendThreadTransition({ id: "spawn-1", kind: "spawn", sourceKey: "coordinator", userId: "U1", summary: "Garden maintenance plan", prompt: "Work on the garden" });
  await f.store.recordThreadRoot(transition.id, "1700000000.4"); await f.store.completeThreadTransition(transition.id);
  assert.equal((await f.store.threadTitle("1700000000.4"))?.source, "explicit");
  const harness = (f.store as any).harness;
  // Synthetic pre-upgrade state: the durable transition exists, but no canonical title yet.
  await harness.commit(async (tx: any) => { Object.assign(await tx.doc(ThreadTitleFamily, "1700000000.4", emptyTitle()), emptyTitle()); }, BACKGROUND_CONTEXT);
  await f.restart(); await maintain(f.store, ["1700000000.4"]);
  assert.equal((await f.store.threadTitle("1700000000.4"))?.text, "Garden maintenance plan");
  await f.store.renameThread("1700000000.4", "My garden plan", 1);
  const resumed = (f.store as any).harness;
  await resumed.commit(async (tx: any) => { (await tx.doc(TitleBackfillDoc)).done = false; }, BACKGROUND_CONTEXT);
  await maintain(f.store, ["1700000000.4"]);
  assert.equal((await f.store.threadTitle("1700000000.4"))?.text, "My garden plan");
});

test("maintenance is bounded, duplicate events coalesce, and special conversations are untouched", async t => {
  const f = await fixture(t);
  const keys = Array.from({ length: 6 }, (_, i) => `170000000${i}.5`);
  for (const key of keys) await ask(f, key, "Check the garden sprinkler");
  f.store.scheduleThreadTitles(keys); const pending = (f.store as any).titleWork;
  f.store.scheduleThreadTitles(keys); assert.equal((f.store as any).titleWork, pending);
  await pending;
  assert.equal((await f.store.consoleRoutes()).filter(route => route.title).length, 4);
  await f.restart(); await maintain(f.store, keys);
  assert.equal((await f.store.consoleRoutes()).filter(route => route.title).length, 6);
  for (const key of ["coordinator", "scheduled-job", "dream-1"]) await ask(f, key, "Do not replace this explicit work name");
  await maintain(f.store, ["main", "coordinator", "scheduled-job", "dream-1", "sub-run", "missing"]);
  for (const key of ["main", "coordinator", "scheduled-job", "dream-1", "sub-run", "missing"]) {
    assert.equal(await f.store.threadTitle(key), undefined);
    assert.equal(await f.store.renameThread(key, "A valid manual name", 0), "missing");
  }
});


test("a manual fallback draft still wins if automatic publication commits just before saving", async t => {
  const f = await fixture(t); const key = "1700000000.6";
  await ask(f, key, "Repair the garden fence");
  await maintain(f.store, [key]);
  assert.equal((await f.store.threadTitle(key))?.source, "auto");
  assert.deepEqual(await f.store.renameThread(key, "My fence repair", 0), { text: "My fence repair", source: "manual", revision: 2 });
  assert.equal(await f.store.renameThread(key, "Another fallback draft", 0), "conflict", "another manual editor must still refresh");
});

test("old hidden routes beyond the scan limit resume across restart instead of starving", async t => {
  const f = await fixture(t); const key = "z-legacy";
  await ask(f, key, "Repair the garden fence");
  // Old route snapshots may contain missing entries; scanning them must still advance the durable cursor.
  const keys = [...Array.from({ length: 150 }, (_, i) => `a-${String(i).padStart(3, "0")}`), key];
  await maintain(f.store, keys);
  assert.equal(await f.store.threadTitle(key), undefined);
  await f.restart(); await maintain(f.store, keys);
  assert.equal((await f.store.threadTitle(key))?.text, "Repair the garden fence");
});


test("titles survive resets; an unnamed reset cannot publish stale pending extraction", async t => {
  const f = await fixture(t); const key = "1700000000.7";
  await ask(f, key, "Repair the garden fence"); await maintain(f.store, [key]);
  assert.equal(await f.store.resetThread(key), true);
  await ask(f, key, "Inspect the solar inverter"); await maintain(f.store, [key]);
  assert.equal((await f.store.threadTitle(key))?.text, "Repair the garden fence");

  const other = "1700000000.8"; await ask(f, other, "Repair the garden gate");
  const harness = (f.store as any).harness; const original = harness.conversation.bind(harness);
  let entered!: () => void, release!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  harness.conversation = async (...args: unknown[]) => { entered(); await gate; return original(...args); };
  f.store.scheduleThreadTitles([other]); await waiting;
  // Only the background read waits; reset/conversation operations must remain usable independently.
  harness.conversation = original; await f.store.resetThread(other);
  release(); await (f.store as any).titleWork;
  assert.equal(await f.store.threadTitle(other), undefined);
  await ask(f, other, "Inspect the solar inverter"); await maintain(f.store, [other]);
  assert.equal((await f.store.threadTitle(other))?.text, "Inspect the solar inverter");
});


test("legacy spawn recovery advances bounded pages durably without repeated publications", async t => {
  const f = await fixture(t);
  await ask(f, "coordinator", "Synthetic coordinator opening");
  await f.store.recordTurnOrigin("coordinator", { sourceTs: "1.1", requestId: "source", userId: "U1", threadTs: "" });
  const keys: string[] = [];
  for (let i = 0; i < 21; i++) {
    const key = `1700000010.${String(i).padStart(6, "0")}`; keys.push(key);
    const transition = await f.store.intendThreadTransition({ id: `legacy-${i}`, kind: "spawn", sourceKey: "coordinator", userId: "U1", summary: `Garden work package ${i}`, prompt: "Synthetic opening" });
    await f.store.recordThreadRoot(transition.id, key); await f.store.completeThreadTransition(transition.id);
    await (f.store as any).harness.commit(async (tx: any) => { Object.assign(await tx.doc(ThreadTitleFamily, key, emptyTitle()), emptyTitle()); }, BACKGROUND_CONTEXT);
  }
  await maintain(f.store, []);
  assert.equal((await f.store.consoleRoutes()).filter(route => route.title).length, 20);
  await f.restart(); await maintain(f.store, []);
  assert.equal((await f.store.consoleRoutes()).filter(route => route.title).length, 21);
  await maintain(f.store, []);
  for (const key of keys) assert.equal((await f.store.threadTitle(key))?.revision, 1);
});

test("identical routing keys in different channel stores never share titles", async t => {
  const first = await fixture(t); const second = await fixture(t, "C2"); const key = "1700000000.9";
  await ask(first, key, "Repair the garden fence"); await ask(second, key, "Inspect the solar inverter");
  await maintain(first.store, [key]); await maintain(second.store, [key]);
  await first.store.renameThread(key, "Private garden plan", 1);
  await second.restart();
  assert.equal((await first.store.threadTitle(key))?.text, "Private garden plan");
  assert.equal((await second.store.threadTitle(key))?.text, "Inspect the solar inverter");
});
