import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HarnessApp } from "./app.ts";
import { companionTarget } from "./companion-target.ts";
import { HarnessConfigSchema } from "../config/schema.ts";
import { CompanionRefusal } from "../console2/source.ts";
import { ChannelRegistry } from "../workspace/registry.ts";
import { WebClient } from "@slack/web-api";
import { companionPostClient } from "./companion-client.ts";

const dirs: string[] = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function fixture(options: { allowUsers?: string[]; slackFails?: boolean; dataDir?: string; slackHangs?: boolean; slackLosesAnswer?: boolean; slack?: unknown } = {}) {
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), "slack-companion-")); dirs.push(dataDir);
  const posted: any[] = [];
  const handled: any[] = [];
  const client = { chat: { postMessage: async (input: any) => {
    if (options.slackFails) throw Object.assign(new Error("An API error occurred: channel_not_found"), { code: "slack_webapi_platform_error" });
    if (options.slackLosesAnswer) { posted.push(input); throw Object.assign(new Error("timeout of 10000ms exceeded"), { code: "slack_webapi_request_error" }); }
    if (options.slackHangs) return new Promise(() => {});
    posted.push(input); return { ts: `1793520000.${String(posted.length).padStart(6, "0")}` };
  } } };
  const harness = Object.assign(Object.create(HarnessApp.prototype), {
    opts: { dataDir }, app: { client }, companionSlack: options.slack ?? client, registry: new ChannelRegistry(dataDir),
    config: HarnessConfigSchema.parse({ defaults: { allowUsers: options.allowUsers ?? ["U0OWNER"] }, channels: { general: {} } }),
    channelName: async () => "general", companionSends: new Map(), turnSteering: new Map(), turnQueue: new Map(),
    handle: async (_client: unknown, msg: unknown, requestId: string) => { handled.push({ msg, requestId }); },
    companionTargetFor: async (_channel: unknown, threadKey: string) => {
      if (threadKey === "main") return { key: "coordinator", threadTs: "" };
      if (threadKey === "1700000000.000100") return { key: threadKey, threadTs: threadKey };
      throw new CompanionRefusal(404, "No such conversation.");
    },
  });
  const send = (over: Record<string, string> = {}) => harness.console2Source().companion.send({ channelId: "CGENERAL", threadKey: "main", userId: "U0OWNER", text: "ship <!channel> & go", key: "k-000000000000001", ...over });
  return { harness, posted, handled, send, dataDir };
}

test("a companion message is mirrored into Slack, attributed, and handled as that person's message", async () => {
  const f = fixture();
  const receipt = await f.send();
  assert.deepEqual(receipt, { requestId: "slack:CGENERAL:1793520000.000001", status: "accepted", disposition: "started" });
  assert.equal(f.posted.length, 1);
  const post = f.posted[0];
  assert.equal(post.channel, "CGENERAL");
  assert.equal(post.thread_ts, undefined);
  // The mirror says who spoke and from where, and cannot ping the channel or be parsed into something else.
  assert.match(post.text, /<@U0OWNER> from the companion app/);
  assert.doesNotMatch(post.text, /<!channel>/);
  assert.equal(post.parse, "none");
  assert.equal(post.link_names, false);
  assert.deepEqual(post.metadata, { event_type: "harness_companion_message", event_payload: { user_id: "U0OWNER", key: "k-000000000000001" } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(f.handled, [{ requestId: receipt.requestId, msg: { channelId: "CGENERAL", channelType: "channel", userId: "U0OWNER", text: "ship <!channel> & go", ts: "1793520000.000001" } }]);
});

test("duplicate: the same key is one Slack post and one turn, also when sent concurrently", async () => {
  const f = fixture();
  const [a, b] = await Promise.all([f.send(), f.send()]);
  const c = await f.send();
  assert.equal(a.status, "accepted");
  assert.equal(b.status, "duplicate");
  assert.equal(c.status, "duplicate");
  assert.equal(b.requestId, a.requestId);
  assert.equal(c.requestId, a.requestId);
  assert.equal(f.posted.length, 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.handled.length, 1);
  // Another person's identical key is a different request.
  const other = fixture({ allowUsers: ["U0OWNER", "U0OTHER"] });
  await other.send();
  assert.equal((await other.send({ userId: "U0OTHER" })).status, "accepted");
  assert.equal(other.posted.length, 2);
});

test("a record written by an earlier build is still found: accepted answers duplicate, pending answers unknown, nothing is posted", async () => {
  // The ledger file exactly as the first companion build wrote it: sha256 of `channel:user:key`, first 40 hex characters.
  const legacy = (key: string) => createHash("sha256").update(`CGENERAL:U0OWNER:${key}`).digest("hex").slice(0, 40);
  const dataDir = mkdtempSync(join(tmpdir(), "companion-legacy-"));
  writeFileSync(join(dataDir, "companion-sends.json"), JSON.stringify({ version: 1, sends: {
    [legacy("k-000000000000001")]: { state: "accepted", at: Date.now(), requestId: "req-from-before", disposition: "started" },
    [legacy("k-000000000000002")]: { state: "pending", at: Date.now() },
  } }));
  const f = fixture({ dataDir });
  const again = await f.send();
  assert.equal(again.status, "duplicate");
  assert.equal(again.requestId, "req-from-before");
  await assert.rejects(f.send({ key: "k-000000000000002" }), (error: unknown) => error instanceof CompanionRefusal && error.status === 409);
  // The same key aimed at another thread is the same request, as it was for the build that wrote the record.
  assert.equal((await f.send({ threadKey: "1700000000.000100" })).status, "duplicate");
  assert.equal(f.posted.length, 0);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.handled.length, 0);
});

test("a restarted harness still answers a repeated key from its record and never posts it again", async () => {
  const first = fixture();
  const sent = await first.send();
  const record = readFileSync(join(first.dataDir, "companion-sends.json"), "utf-8");
  assert.doesNotMatch(record, /ship|U0OWNER|k-000000000000001/, "the record holds no text, speaker or key");
  // A new process over the same data directory.
  const second = fixture({ dataDir: first.dataDir });
  const again = await second.send();
  assert.equal(again.status, "duplicate");
  assert.equal(again.requestId, sent.requestId);
  assert.equal(second.posted.length, 0);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(second.handled.length, 0);
  assert.equal((await second.send({ key: "k-000000000000002" })).status, "accepted", "a new key is a new message");
});

test("a send interrupted by a restart is not posted again, and the app is told its outcome is unknown", async () => {
  const first = fixture({ slackHangs: true });
  void first.send().catch(() => {});
  await new Promise((resolve) => setImmediate(resolve));
  const second = fixture({ dataDir: first.dataDir });
  await assert.rejects(second.send(), (error: unknown) => error instanceof CompanionRefusal && error.status === 409 && !/ship/.test(error.message));
  await assert.rejects(second.send(), (error: unknown) => error instanceof CompanionRefusal && error.status === 409, "asking again does not change the answer");
  assert.equal(second.posted.length, 0);
  assert.equal(second.handled.length, 0);
});

test("a send Slack may have taken is never posted again: the key stays spent, in this process and after a restart", async () => {
  const f = fixture({ slackLosesAnswer: true });
  await assert.rejects(f.send(), (error: unknown) => error instanceof CompanionRefusal && error.status === 409 && error.uncertain && !/ship|timeout/.test(error.message));
  assert.equal(f.posted.length, 1, "Slack stored the message before the answer was lost");
  await assert.rejects(f.send(), (error: unknown) => error instanceof CompanionRefusal && error.status === 409, "the app's automatic retry of the same key");
  await assert.rejects(f.send(), (error: unknown) => error instanceof CompanionRefusal && error.status === 409);
  assert.equal(f.posted.length, 1, "one Slack post, however often the key is repeated");
  assert.equal(f.handled.length, 0);
  const restarted = fixture({ dataDir: f.dataDir });
  await assert.rejects(restarted.send(), (error: unknown) => error instanceof CompanionRefusal && error.status === 409);
  assert.equal(restarted.posted.length, 0);
  // A different key is a different message, which the person chose to send after checking.
  assert.equal((await restarted.send({ key: "k-000000000000002" })).status, "accepted");
});

/** Slack as the transport sees it: the first post is stored and its answer lost; any later request would be answered normally. */
function lossyTransport() {
  const posts: string[] = [];
  const transport: typeof fetch = async (_url, init) => {
    posts.push(String(init?.body ?? ""));
    if (posts.length === 1) throw new TypeError("fetch failed");
    return Response.json({ ok: true, ts: `1793520000.${String(posts.length).padStart(6, "0")}` });
  };
  return { posts, transport };
}

test("below the Slack client: a lost answer is one request to Slack, not a silent second post", async () => {
  // The control shows this transport does catch a client that retries by itself, as the general one does.
  const control = lossyTransport();
  const retrying = new WebClient("xoxb-test", { retryConfig: { retries: 1, minTimeout: 1, maxTimeout: 1 }, fetch: control.transport });
  const repeated = fixture({ slack: retrying });
  assert.equal((await repeated.send()).status, "accepted");
  assert.equal(control.posts.length, 2, "a retrying client posts twice and reports success");

  const lossy = lossyTransport();
  const f = fixture({ slack: companionPostClient("xoxb-test", { fetch: lossy.transport }) });
  await assert.rejects(f.send(), (error: unknown) => error instanceof CompanionRefusal && error.status === 409 && error.uncertain);
  assert.equal(lossy.posts.length, 1, "one request reached Slack");
  await assert.rejects(f.send(), (error: unknown) => error instanceof CompanionRefusal && error.status === 409);
  await assert.rejects(f.send(), (error: unknown) => error instanceof CompanionRefusal && error.status === 409);
  assert.equal(lossy.posts.length, 1, "and repeats of the key never reach Slack");
  assert.equal(f.handled.length, 0);
});

test("below the Slack client: Slack's own refusal and a rate limit are clear answers, sent once, and free the key", async () => {
  for (const answer of [() => Response.json({ ok: false, error: "channel_not_found" }), () => new Response("", { status: 429, headers: { "retry-after": "30" } })]) {
    let requests = 0;
    const f = fixture({ slack: companionPostClient("xoxb-test", { fetch: async () => { requests++; return answer(); } }) });
    await assert.rejects(f.send(), (error: unknown) => error instanceof CompanionRefusal && error.status === 502 && !error.uncertain);
    assert.equal(requests, 1, "not waited out and tried again");
    await assert.rejects(f.send(), (error: unknown) => error instanceof CompanionRefusal && error.status === 502, "the key was not spent");
    assert.equal(requests, 2);
  }
});

test("below the Slack client: a server error from Slack is not a clear answer", async () => {
  let requests = 0;
  const f = fixture({ slack: companionPostClient("xoxb-test", { fetch: async () => { requests++; return new Response("upstream", { status: 503 }); } }) });
  await assert.rejects(f.send(), (error: unknown) => error instanceof CompanionRefusal && error.status === 409 && error.uncertain);
  await assert.rejects(f.send(), (error: unknown) => error instanceof CompanionRefusal && error.status === 409);
  assert.equal(requests, 1);
});

test("a record that cannot be read or written sends nothing", async () => {
  const broken = fixture();
  writeFileSync(join(broken.dataDir, "companion-sends.json"), "{not json");
  await assert.rejects(broken.send(), (error: unknown) => error instanceof CompanionRefusal && error.status === 502);
  assert.equal(broken.posted.length, 0);
  assert.equal(broken.handled.length, 0);
});

test("a reply goes into the existing Slack thread and reports a busy conversation as queued", async () => {
  const f = fixture();
  f.harness.turnQueue.set("CGENERAL:1700000000.000100", Promise.resolve());
  const receipt = await f.send({ threadKey: "1700000000.000100" });
  assert.equal(receipt.disposition, "queued");
  assert.equal(f.posted[0].thread_ts, "1700000000.000100");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.handled[0].msg.threadTs, "1700000000.000100");
});

test("refusals admit nothing: channel allow-list, direct messages, unknown conversations, Slack failure", async () => {
  const blocked = fixture({ allowUsers: ["U0SOMEONEELSE"] });
  await assert.rejects(blocked.send(), (error: unknown) => error instanceof CompanionRefusal && error.status === 403);
  const f = fixture();
  await assert.rejects(f.send({ channelId: "D0DIRECT" }), (error: unknown) => error instanceof CompanionRefusal && error.status === 403);
  await assert.rejects(f.send({ threadKey: "1700000000.999999" }), (error: unknown) => error instanceof CompanionRefusal && error.status === 404);
  assert.equal(f.posted.length + blocked.posted.length, 0);
  assert.equal(f.handled.length + blocked.handled.length, 0);
  const down = fixture({ slackFails: true });
  await assert.rejects(down.send(), (error: unknown) => error instanceof CompanionRefusal && error.status === 502 && !/channel_not_found|ship/.test(error.message));
  assert.equal(down.handled.length, 0);
  // A refusal does not burn the key: the same request can succeed later.
  assert.equal((await f.send({ threadKey: "1700000000.999999" }).catch(() => f.send())).status, "accepted");
});

test("target: main is the current coordinator, and only an existing Slack thread takes a reply", async () => {
  const store = (front = "coordinator") => ({
    coordinatorKey: async () => front,
    hasThread: async (key: string) => ["1700000000.000100", "scheduled-abc", "child-1"].includes(key),
    threadDestination: async (key: string) => (key === "child-1" ? "1700000000.000200" : key),
  });
  assert.deepEqual(await companionTarget(store(), "main"), { key: "coordinator", threadTs: "" });
  assert.deepEqual(await companionTarget(store("coordinator-2"), "main"), { key: "coordinator-2", threadTs: "" });
  assert.deepEqual(await companionTarget(store("coordinator-2"), "coordinator-2"), { key: "coordinator-2", threadTs: "" });
  assert.deepEqual(await companionTarget(store(), "1700000000.000100"), { key: "1700000000.000100", threadTs: "1700000000.000100" });
  assert.deepEqual(await companionTarget(store(), "child-1"), { key: "child-1", threadTs: "1700000000.000200" });
  const status = (key: string, front?: string) => companionTarget(store(front), key).then(() => 0, (error: CompanionRefusal) => error.status);
  assert.equal(await status("coordinator", "coordinator-2"), 409);
  assert.equal(await status("1700000000.424242"), 404);
  assert.equal(await status("scheduled-abc"), 409);
});
