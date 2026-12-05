#!/usr/bin/env node
// A deterministic stand-in for the harness, for developing and demonstrating the companion app without Slack, a model or
// any real data. It serves the read routes the real console server has (`src/console2/api-types.ts`) and, unless
// `--read-only`, the PROPOSED write contract in `docs/companion-app.md`: capabilities, and idempotent message submission.
//
//   node apps/apple/MockHarness/server.mjs [--port 4031] [--read-only]
//
// Everything here is synthetic. It is not a test of the harness and proves nothing about it.
import { createServer } from "node:http";

const args = process.argv.slice(2);
const port = Number(args[args.indexOf("--port") + 1]) || 4031;
const readOnly = args.includes("--read-only");
const API = "/console2/api/v1";
const t0 = Date.parse("2026-12-05T08:00:00Z");
const iso = (minutes) => new Date(t0 + minutes * 60_000).toISOString();

/** channelId -> threadKey -> { entries, running, nextId } */
const store = new Map();
const admitted = new Map(); // idempotency key -> receipt
const clients = new Set(); // { res, channelId, threadKey }

function conversation(channelId, threadKey) {
  if (!store.has(channelId)) store.set(channelId, new Map());
  const threads = store.get(channelId);
  if (!threads.has(threadKey)) threads.set(threadKey, { entries: [], running: false, nextId: 1 });
  return threads.get(threadKey);
}
function add(channelId, threadKey, role, text, extra = {}) {
  const c = conversation(channelId, threadKey);
  const id = c.nextId++;
  c.entries.push({ key: String(id), id, role, at: extra.at ?? new Date().toISOString(), ...(text ? { text } : {}), ...extra });
  return id;
}

const channels = [
  { id: "C0SENESCHAL", name: "seneschal-dev", isDm: false, linkable: true, live: true, factory: "software-factory", threads: [
    { id: "1796450000.000100", label: "Build the companion app skeleton", state: "running", at: -4 },
    { id: "1796440000.000200", label: "Approve: merge scheduled-job titles", state: "blocked", at: -55 },
    { id: "1796400000.000300", label: "Investigate memory growth overnight", state: "idle", at: -600 },
  ] },
  { id: "C0HOME", name: "home", isDm: false, linkable: true, live: true, threads: [
    { id: "1796300000.000100", label: "Plan the garden irrigation schedule", state: "idle", at: -1500 },
  ] },
  { id: "C0RESEARCH", name: "research", isDm: false, linkable: true, live: true, threads: [] },
  { id: "C0ARCHIVE", name: "old-experiments", isDm: false, linkable: true, live: false, threads: [] },
  { id: "D0DIRECT", isDm: true, linkable: true, live: true, threads: [] },
];

// --- Seed history -----------------------------------------------------------------------------------------------------
{
  const c = "C0SENESCHAL";
  add(c, "main", "user", "<@U0DENNIS> says:\n\nMorning. What's the state of the scheduled-job titles work?", { at: iso(-180) });
  add(c, "main", "assistant", "It merged last night. Titles now show in the Scheduled list and in announcements:\n\n- `title` is optional on every job; older jobs fall back to the first line of the prompt\n- **Title-only announcements** are available for visible jobs\n- The console's Tasks tab shows the title beside the cron expression\n\nNothing is waiting on you there.", { at: iso(-179), model: "anthropic/claude-fable-5-2", toolCalls: [{ callId: "a1", name: "factory_run_status", status: "ok" }] });
  add(c, "main", "user", "<@U0DENNIS> says:\n\nNice. How does the web console read a transcript? I want the native app to use the same thing.", { at: iso(-120) });
  add(c, "main", "assistant", "It pages through one route and merges by entry key. Roughly:\n\n```ts\n// GET /console2/api/v1/channels/:id/threads/:key?before=<entry id>&limit=<n>\nexport interface TranscriptResponse {\n  channelId: string;\n  threadKey: string;\n  running: boolean;\n  entries: TranscriptEntry[];\n  /** Pass back as `before` for the page of older entries. */\n  nextBefore?: number;\n}\n```\n\nLive activity comes from a server-sent event stream opened per thread. After a reconnect the client **re-reads the newest page** instead of trusting what it remembered, so nothing is shown twice.\n\n> Tool arguments and results are never copied out. Only the tool's name and whether it failed.", { at: iso(-119), model: "anthropic/claude-fable-5-2", toolCalls: [{ callId: "b1", name: "read", status: "ok" }, { callId: "b2", name: "grep", status: "ok" }, { callId: "b3", name: "read", status: "error" }] });
  add(c, "main", "user", "<@U0DENNIS> says:\n\nOK. Build the skeleton for the Mac and iPhone apps: shared Swift core, both targets compiling.", { at: iso(-6) });
  add(c, "main", "assistant", "That is a build task, so I started a thread for it: **Build the companion app skeleton**. I'll keep the details there and tell you here when it needs you.", { at: iso(-5), model: "anthropic/claude-fable-5-2", toolCalls: [{ callId: "c1", name: "spawn_thread", status: "ok" }] });

  const t = "1796450000.000100";
  add(c, t, "user", "<@U0DENNIS> says:\n\nBuild the skeleton for the Mac and iPhone apps: shared Swift core, both targets compiling.", { at: iso(-5), inherited: true });
  add(c, t, "assistant", "Starting with the shared package so both apps exercise the same client.\n\n1. `SeneschalCore`: wire types, HTTP client, event stream\n2. Conversation state with reconnect and idempotent send\n3. Mac target, then a compiling iPhone target", { at: iso(-4), model: "anthropic/claude-fable-5-2", toolCalls: [{ callId: "t1", name: "bash", status: "ok" }, { callId: "t2", name: "write", status: "ok" }, { callId: "t3", name: "bash", status: "pending" }] });
  conversation(c, t).running = true;

  const a = "1796440000.000200";
  add(c, a, "assistant", "The reviewer passed PR 25 at revision `adb9423`. Merging needs a decision from an approver.\n\nThis app cannot approve a merge: that decision is verified through Slack today.", { at: iso(-55), model: "anthropic/claude-fable-5-2" });

  add("C0HOME", "main", "user", "<@U0DENNIS> says:\n\nRemind me what the irrigation plan was.", { at: iso(-1500) });
  add("C0HOME", "main", "assistant", "Front beds on Monday and Thursday at 6:00, twelve minutes each. The veggie patch runs daily at 6:30 while it is over 28°.", { at: iso(-1499), model: "anthropic/claude-fable-5-2" });

  // A long history, for paging and scrolling.
  for (let i = 1; i <= 1200; i++) {
    add("C0RESEARCH", "main", "user", `<@U0DENNIS> says:\n\nQuestion ${i}: what did source ${i} conclude?`, { at: iso(-3000 + i) });
    add("C0RESEARCH", "main", "assistant", `Source ${i} concluded that result ${i} holds under the stated assumptions.\n\n- Sample size: ${i * 7}\n- Confidence: ${(90 + (i % 10)).toFixed(0)}%`, { at: iso(-3000 + i), model: "anthropic/claude-fable-5-2" });
  }
  add("D0DIRECT", "main", "user", undefined, { redacted: true });
  add("D0DIRECT", "main", "assistant", undefined, { redacted: true });
}

function nodeState(channelId, thread) {
  return conversation(channelId, thread.id).running ? "running" : thread.state === "running" ? "idle" : thread.state;
}
function tree() {
  return {
    generatedAt: new Date().toISOString(), harnessName: "seneschal (mock)",
    channels: channels.map((ch) => {
      const main = conversation(ch.id, "main");
      const nodes = ch.live ? [
        { id: "main", kind: "main", label: "main", state: main.running ? "running" : "idle" },
        ...ch.threads.map((t) => ({ id: t.id, kind: "thread", label: t.label, state: nodeState(ch.id, t), lastActivity: iso(t.at) })),
      ] : [];
      const states = nodes.map((n) => n.state);
      const state = states.includes("blocked") ? "blocked" : states.includes("running") ? "running" : "idle";
      return { id: ch.id, ...(ch.name ? { name: ch.name } : {}), isDm: ch.isDm, linkable: ch.linkable, state, activeTasks: states.filter((s) => s === "running").length, live: ch.live, ...(ch.factory ? { factory: ch.factory } : {}), nodes };
    }),
  };
}

function transcript(channelId, threadKey, query) {
  const ch = channels.find((x) => x.id === channelId);
  const kind = threadKey === "main" ? "main" : "thread";
  if (!ch.live) return { channelId, threadKey, kind, available: false, reason: "This channel's conversation store is not open in the running harness, so its transcript cannot be read.", redacted: false, running: false, entries: [] };
  const c = conversation(channelId, threadKey);
  const before = query.has("before") ? Number(query.get("before")) : undefined;
  const limit = Math.min(Math.max(1, Number(query.get("limit")) || 100), 300);
  const eligible = before === undefined ? c.entries : c.entries.filter((e) => e.id < before);
  const start = Math.max(0, eligible.length - limit);
  const page = eligible.slice(start);
  return { channelId, threadKey, kind, available: true, redacted: ch.isDm, running: c.running, entries: page, ...(start > 0 && page[0] ? { nextBefore: page[0].id } : {}) };
}

function publish(channelId, threadKey, event) {
  const frame = `data: ${JSON.stringify({ at: new Date().toISOString(), ...event })}\n\n`;
  for (const client of clients) {
    if (event.type === "tree" || (client.channelId === channelId && client.threadKey === threadKey)) client.res.write(frame);
  }
}
const live = (channelId, threadKey, event) => publish(channelId, threadKey, { type: "thread", channelId, threadKey, event });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const REPLIES = [
  (text) => `Here is what I found for "${text.slice(0, 80)}".\n\nThe short version: **it works**, with two things worth knowing.\n\n1. History is read from the durable store, so a relaunch shows the same conversation.\n2. This reply was streamed over the event stream and then re-read from history.\n\n\`\`\`swift\nlet receipt = try await api.send(channelId: id, threadKey: "main",\n                                 text: text, idempotencyKey: key)\n\`\`\`\n\nSend the same key twice and I will only run once.`,
  () => `Done. I checked the workspace and nothing else needs changing.\n\n- Read \`README.md\`\n- Compared it against the current configuration\n\nAnything else?`,
];
let replyIndex = 0;

/** One conversation runs one turn at a time; a message that arrives while it is busy waits its turn. */
const queues = new Map();
function runTurn(channelId, threadKey, text) {
  const key = `${channelId}/${threadKey}`;
  const previous = queues.get(key) ?? Promise.resolve();
  const next = previous.then(() => turn(channelId, threadKey, text)).catch(() => undefined);
  queues.set(key, next);
}
async function turn(channelId, threadKey, text) {
  const c = conversation(channelId, threadKey);
  c.running = true;
  publish(channelId, threadKey, { type: "tree" });
  await sleep(500);
  live(channelId, threadKey, { kind: "message_start" });
  live(channelId, threadKey, { kind: "tool_start", callId: `m${c.nextId}a`, name: "read" });
  await sleep(700);
  live(channelId, threadKey, { kind: "tool_end", callId: `m${c.nextId}a`, name: "read", isError: false });
  const reply = REPLIES[replyIndex++ % REPLIES.length](text);
  for (const piece of reply.match(/\S+\s*|\s+/g)) {
    live(channelId, threadKey, { kind: "text_delta", delta: piece });
    await sleep(28);
  }
  add(channelId, threadKey, "assistant", reply, { model: "mock/streamer", toolCalls: [{ callId: `m${c.nextId}a`, name: "read", status: "ok" }] });
  live(channelId, threadKey, { kind: "message_end" });
  c.running = false;
  publish(channelId, threadKey, { type: "tree" });
}

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://mock");
  const path = url.pathname.replace(/\/+$/, "");
  if (!path.startsWith(API)) { res.writeHead(404); return res.end("Not found"); }
  const parts = path.slice(API.length).split("/").filter(Boolean).map(decodeURIComponent);

  if (req.method === "POST") {
    // What today's harness answers to a POST it has no route for.
    if (readOnly) { res.writeHead(405, { allow: "GET, HEAD" }); return res.end("Method not allowed"); }
    if (!(parts.length === 5 && parts[0] === "channels" && parts[2] === "threads" && parts[4] === "messages")) { res.writeHead(404); return res.end("Not found"); }
    const [, channelId, , threadKey] = parts;
    const ch = channels.find((x) => x.id === channelId);
    if (!ch) return json(res, 404, { error: "That channel is not known to this harness." });
    if (!ch.live) return json(res, 409, { error: "This project's conversation store is not open, so it cannot take a message." });
    if (ch.isDm) return json(res, 403, { error: "Direct messages cannot be sent from the app." });
    const idempotencyKey = req.headers["idempotency-key"];
    if (typeof idempotencyKey !== "string" || !/^[A-Za-z0-9-]{8,100}$/.test(idempotencyKey)) return json(res, 400, { error: "An Idempotency-Key header is required." });
    let body = "";
    for await (const chunk of req) { body += chunk; if (body.length > 100_000) return json(res, 413, { error: "Message too long." }); }
    let text;
    try { text = String(JSON.parse(body).text ?? "").trim(); } catch { return json(res, 400, { error: "Body must be JSON." }); }
    if (!text) return json(res, 400, { error: "A message needs text." });
    const known = admitted.get(idempotencyKey);
    if (known) return json(res, 200, { ...known, status: "duplicate" });
    const c = conversation(channelId, threadKey);
    const receipt = { requestId: idempotencyKey, status: "accepted", disposition: c.running ? "queued" : "started" };
    admitted.set(idempotencyKey, receipt);
    add(channelId, threadKey, "user", `<@U0DENNIS> says:\n\n${text}`, { requestId: idempotencyKey });
    runTurn(channelId, threadKey, text);
    return json(res, 202, receipt);
  }
  if (req.method !== "GET") { res.writeHead(405, { allow: "GET, HEAD" }); return res.end("Method not allowed"); }

  if (parts.length === 1 && parts[0] === "capabilities") {
    if (readOnly) { res.writeHead(404); return res.end("Not found"); }
    return json(res, 200, { apiVersion: 1, features: { sendMessage: true } });
  }
  if (parts.length === 1 && parts[0] === "tree") return json(res, 200, tree());
  if (parts.length === 1 && parts[0] === "events") {
    const channelId = url.searchParams.get("channel") ?? undefined;
    const threadKey = url.searchParams.get("thread") ?? undefined;
    if (channelId && !channels.some((x) => x.id === channelId)) return json(res, 404, { error: "That channel is not known to this harness." });
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store, no-transform", connection: "keep-alive" });
    res.write(`retry: 3000\ndata: ${JSON.stringify({ type: "hello", at: new Date().toISOString() })}\n\n`);
    const client = { res, channelId, threadKey };
    clients.add(client);
    const heartbeat = setInterval(() => res.write(": keep-alive\n\n"), 15_000);
    req.on("close", () => { clearInterval(heartbeat); clients.delete(client); });
    return;
  }
  if (parts[0] === "channels" && parts[1]) {
    const ch = channels.find((x) => x.id === parts[1]);
    if (!ch) return json(res, 404, { error: "That channel is not known to this harness." });
    if (parts.length === 4 && parts[2] === "threads") return json(res, 200, transcript(ch.id, parts[3], url.searchParams));
  }
  res.writeHead(404); res.end("Not found");
});

server.listen(port, "127.0.0.1", () => {
  console.log(`mock harness ready: http://127.0.0.1:${port}  (${readOnly ? "read-only, like today's harness" : "with the proposed send contract"})`);
});
