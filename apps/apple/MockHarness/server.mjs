#!/usr/bin/env node
// A deterministic stand-in for the harness, for developing and demonstrating the companion app without Slack, a model or
// any real data. It serves the read routes the real console server has (`src/console2/api-types.ts`) and, unless
// `--read-only`, the PROPOSED write contract in `docs/companion-app.md`: capabilities, and idempotent message submission.
//
//   node apps/apple/MockHarness/server.mjs [--port 4031] [--read-only] [--access] [--actions]
//
// Everything here is synthetic. It is not a test of the harness and proves nothing about it.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const port = Number(args[args.indexOf("--port") + 1]) || 4031;
const readOnly = args.includes("--read-only");
// `--access` imitates a harness behind Cloudflare Access: every API request needs the session, and the app picks one up
// through the sign-in page. The token is synthetic and unsigned; it only has the shape of one.
const accessMode = args.includes("--access");
// `--actions` imitates an operator who turned `webConsole.actions` on: runs list what may be done, and the action routes answer.
const actionsOn = args.includes("--actions") && !args.includes("--read-only");
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const accessToken = `${b64({ alg: "none" })}.${b64({ email: "owner@example.test", sub: "mock-user", exp: Math.floor(Date.now() / 1000) + 3600 })}.mock-signature`;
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

// Synthetic parked, running and terminal runs; the native index does not depend on conversation nodes.
// A daily job that blocked the same way three times, as durable task records.
const blockedTasks = [1, 2, 3].map((n) => ({ id: `task-digest-${n}`, summary: "Daily garden digest", kind: "agent", status: "blocked", detail: "The weather connector needs signing in again.",
  startedAt: new Date(Date.now() - n * 86_400_000).toISOString(), updatedAt: new Date(Date.now() - n * 86_400_000).toISOString() }));
const workflowRuns = [
  { runId: "run_merge25", repo: "example/seneschal", issue: 24, issueTitle: "Show a title for each scheduled job", status: "waiting", current: "merge",
    waiting: { kind: "merge", since: iso(-55) }, round: 1, risk: { scored: true, final: 2, reason: "Small, well tested change to display code." }, stages: [],
    pr: { number: 25, url: "https://github.com/example/seneschal/pull/25", merged: false }, by: { source: "agent", threadKey: "1796440000.000200" },
    origin: "slack", updates: { trusted: 0, untrusted: 0 }, startedAt: iso(-190), costUsd: 1.84, updatesReceived: [],
    reason: "Reviewed at adb9423.",
    guidance: { summary: "Waiting for a person to authorize the merge. Review approval is not merge authorization.", elsewhere: ["An approver presses Approve on the run's post in Slack.", "Ask the channel's agent (check_factory_run shows where it is)."] } },
  { runId: "run_flaky31", repo: "example/seneschal", issue: 31, issueTitle: "Retry the weather lookup once before failing", status: "needs_decision", current: "test",
    waiting: { kind: "failed", since: iso(-20) }, recovery: { stage: "test", attempt: 2, ended: false, answers: ["retry", "skip", "abort"], restartFrom: ["build"] },
    round: 0, risk: { scored: false }, stages: [], by: { source: "intake" }, origin: "intake", updates: { trusted: 0, untrusted: 0 }, startedAt: iso(-90), costUsd: 0.62, updatesReceived: [],
    reason: "The test stage timed out twice.",
    guidance: { summary: "Waiting for a decision on the failed test stage.", elsewhere: ["Reply retry, skip or abort on the run's post in Slack."] } },
  { runId: "run_ask33", repo: "example/seneschal", issue: 33, issueTitle: "Add a weekly digest of scheduled runs", status: "waiting", current: "plan",
    waiting: { kind: "info", since: iso(-12) }, round: 0, risk: { scored: false }, stages: [], by: { source: "intake" }, origin: "intake", updates: { trusted: 0, untrusted: 0 }, startedAt: iso(-40), costUsd: 0.21, updatesReceived: [],
    reason: "Asked on the issue: which day should the digest go out?",
    guidance: { summary: "Waiting for an answer on the issue.", elsewhere: ["Answer on the issue in GitHub."] } },
];

// Optional real-adapter fixtures for the workflow browser's regression tests and native screenshots.
if (args.includes("--workflow-fixtures")) {
  const page = JSON.parse(readFileSync(new URL("../Packages/SeneschalCore/Tests/SeneschalCoreTests/Fixtures/workflows.json", import.meta.url), "utf8"));
  workflowRuns.splice(0, workflowRuns.length, ...page.runs);
}

// Synthetic live snapshots for native rendering/polling regressions. No conversation node is required.
let progressFixtureAt;
function progressFixture(run) {
  if (!args.includes("--workflow-fixtures") || run.runId !== "frun_native_running") return run;
  progressFixtureAt ??= Date.now();
  const entries = [{ sequence: 1, stage: "implement", attempt: 1, agent: "coder", at: new Date(progressFixtureAt).toISOString(),
    text: "Inspected synthetic workflow components.", important: false }];
  if (Date.now() - progressFixtureAt >= 1500) entries.push({ sequence: 2, stage: "implement", attempt: 1, agent: "coder",
    at: new Date(progressFixtureAt + 1500).toISOString(), text: "Synthetic tests passed; preparing review.", important: true });
  return { ...run, progress: { firstSequence: 1, lastSequence: entries.length, truncated: false, entries,
    lastActivity: { stage: "implement", attempt: 1, at: entries.at(-1).at } } };
}

// What the console may do to each run now, as the real harness derives it from the run's state. Merge approval needs the
// run-scoped verification a browser gets as a cookie; here Slack "confirms" by itself a few seconds after it is asked.
const MERGE_COOKIE = "harness-merge-verification";
const verification = { state: "unverified", browser: undefined, challenge: undefined };
const mergeBrowser = (req) => /(?:^|;\s*)harness-merge-verification=([A-Za-z0-9_-]{43})(?:;|$)/.exec(req.headers.cookie ?? "")?.[1];
const parked = (run) => run.status === "waiting" || run.status === "needs_decision";
function runView(run, req) {
  if (!actionsOn || !parked(run) || run.kind === "task") return run;
  const guidance = { ...run.guidance };
  if (run.waiting.kind === "merge") {
    const mine = verification.browser !== undefined && mergeBrowser(req) === verification.browser;
    const state = mine ? verification.state : "unverified";
    guidance.mergeVerification = { state, ...(state === "pending" ? { challenge: verification.challenge } : {}), ...(state === "verified" ? { snapshot: `mockhead@${run.runId}` } : {}) };
    guidance.actions = [...(state === "verified" ? ["approve", "decline"] : state === "unverified" ? ["verify_approver"] : []), "abort"];
  } else if (run.waiting.kind === "info") guidance.actions = ["answer", "abort"];
  else { guidance.actions = run.recovery.answers.concat("restart_from"); guidance.restartFrom = run.recovery.restartFrom; }
  return { ...run, guidance };
}
function settle(run, status, threadState) {
  run.status = status; delete run.waiting;
  const thread = channels[0].threads.find((t) => t.id === run.by?.threadKey);
  if (thread && threadState) thread.state = threadState;
  publish("C0SENESCHAL", "main", { type: "tree" });
}
/** Returns the fixed words for a done action, or `{ status, error }` for a refusal. */
function act(run, action, body, req) {
  const offered = runView(run, req).guidance?.actions ?? [];
  if (!parked(run)) return { status: 409, error: `Run ${run.runId} is ${run.status}; that can no longer be done.` };
  if ((action === "approve" || action === "decline") && !offered.includes(action)) return { status: 403, error: "Verify this browser with a Slack approver for this run before approving or declining its merge." };
  if (!offered.includes(action)) return { status: 409, error: "That does not apply to this run now." };
  if ((action === "approve" || action === "decline") && body?.snapshot !== undefined && body.snapshot !== `mockhead@${run.runId}`) return { status: 409, error: "This run moved on since you looked: it has a new reviewed commit or a new approval wait. Look at it again before deciding." };
  switch (action) {
    case "verify_approver": {
      verification.state = "pending"; verification.challenge = "amber-otter-42";
      verification.browser = Buffer.from(Array.from({ length: 32 }, () => Math.floor(Math.random() * 256))).toString("base64url");
      setTimeout(() => { if (verification.state === "pending") verification.state = "verified"; }, 6000);
      return { message: "Verification requested. Confirm only your matching browser challenge in Slack, then return here to approve or decline.", cookie: verification.browser };
    }
    case "approve": run.pr.merged = true; settle(run, "done", "idle"); return { message: "Merge authorized for the reviewed commit. The merge gate will re-check it before merging." };
    case "decline": settle(run, "declined", "idle"); return { message: "Merge declined." };
    case "retry": settle(run, "running"); return { message: "Retrying." };
    case "skip": settle(run, "running"); return { message: "Skipped." };
    case "restart_from":
      if (!run.recovery.restartFrom.includes(body.stage)) return { status: 409, error: "That stage cannot be gone back to." };
      run.current = body.stage; settle(run, "running"); return { message: `Going back to ${body.stage}.` };
    case "abort": settle(run, "aborted", "idle"); return { message: "Aborted." };
    case "answer":
      if (typeof body.text !== "string" || !body.text.trim()) return { status: 400, error: "Not understood: text is required" };
      settle(run, "running"); return { message: "Answer recorded on the issue. The run carries on." };
    default: return { status: 404, error: "Not found" };
  }
}

// --- Seed history -----------------------------------------------------------------------------------------------------
{
  const c = "C0SENESCHAL";
  add(c, "main", "user", "<@U0OWNER> says:\n\nMorning. What's the state of the scheduled-job titles work?", { at: iso(-180) });
  add(c, "main", "assistant", "It merged last night. Titles now show in the Scheduled list and in announcements:\n\n- `title` is optional on every job; older jobs fall back to the first line of the prompt\n- **Title-only announcements** are available for visible jobs\n- The console's Tasks tab shows the title beside the cron expression\n\nNothing is waiting on you there.", { at: iso(-179), model: "anthropic/claude-fable-5-2", toolCalls: [{ callId: "a1", name: "factory_run_status", status: "ok" }] });
  add(c, "main", "user", "<@U0OWNER> says:\n\nNice. How does the web console read a transcript? I want the native app to use the same thing.", { at: iso(-120) });
  add(c, "main", "assistant", "It pages through one route and merges by entry key. Roughly:\n\n```ts\n// GET /console2/api/v1/channels/:id/threads/:key?before=<entry id>&limit=<n>\nexport interface TranscriptResponse {\n  channelId: string;\n  threadKey: string;\n  running: boolean;\n  entries: TranscriptEntry[];\n  /** Pass back as `before` for the page of older entries. */\n  nextBefore?: number;\n}\n```\n\nLive activity comes from a server-sent event stream opened per thread. After a reconnect the client **re-reads the newest page** instead of trusting what it remembered, so nothing is shown twice.\n\n> Tool arguments and results are never copied out. Only the tool's name and whether it failed.", { at: iso(-119), model: "anthropic/claude-fable-5-2", toolCalls: [{ callId: "b1", name: "read", status: "ok" }, { callId: "b2", name: "grep", status: "ok" }, { callId: "b3", name: "read", status: "error" }] });
  add(c, "main", "user", "<@U0OWNER> says:\n\nOK. Build the skeleton for the Mac and iPhone apps: shared Swift core, both targets compiling.", { at: iso(-6) });
  add(c, "main", "assistant", "That is a build task, so I started a thread for it: **Build the companion app skeleton**. I'll keep the details there and tell you here when it needs you.", { at: iso(-5), model: "anthropic/claude-fable-5-2", toolCalls: [{ callId: "c1", name: "spawn_thread", status: "ok", thread: "1796450000.000100", title: "Build the companion app skeleton" }] });

  const t = "1796450000.000100";
  add(c, t, "user", "<@U0OWNER> says:\n\nBuild the skeleton for the Mac and iPhone apps: shared Swift core, both targets compiling.", { at: iso(-5), inherited: true });
  add(c, t, "assistant", "Starting with the shared package so both apps exercise the same client.\n\n1. `SeneschalCore`: wire types, HTTP client, event stream\n2. Conversation state with reconnect and idempotent send\n3. Mac target, then a compiling iPhone target", { at: iso(-4), model: "anthropic/claude-fable-5-2", toolCalls: [{ callId: "t1", name: "bash", status: "ok" }, { callId: "t2", name: "write", status: "ok" }, { callId: "t3", name: "bash", status: "pending" }] });
  conversation(c, t).running = true;

  const a = "1796440000.000200";
  add(c, a, "assistant", "The reviewer passed PR 25 at revision `adb9423`. Merging needs a decision from an approver.\n\nThis app cannot approve a merge: that decision is verified through Slack today.", { at: iso(-55), model: "anthropic/claude-fable-5-2" });

  add("C0HOME", "main", "user", "<@U0OWNER> says:\n\nRemind me what the irrigation plan was.", { at: iso(-1500) });
  add("C0HOME", "main", "assistant", "Front beds on Monday and Thursday at 6:00, twelve minutes each. The veggie patch runs daily at 6:30 while it is over 28°.", { at: iso(-1499), model: "anthropic/claude-fable-5-2" });

  // A long history, for paging and scrolling.
  for (let i = 1; i <= 1200; i++) {
    add("C0RESEARCH", "main", "user", `<@U0OWNER> says:\n\nQuestion ${i}: what did source ${i} conclude?`, { at: iso(-3000 + i) });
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
  // Opt-in speech smoke fixture models a tool message followed by a separate, tool-free final answer.
  const speechFixture = args.includes("--speech-fixtures");
  if (speechFixture) {
    add(channelId, threadKey, "assistant", "Checking the synthetic fixture.", { toolCalls: [{ callId: `m${c.nextId}a`, name: "read", status: "ok" }] });
    live(channelId, threadKey, { kind: "message_end" });
    live(channelId, threadKey, { kind: "message_start" });
  }
  const reply = speechFixture
    ? `Synthetic spoken reply. Replying to: ${text}. The full written response stays available after stopping speech. ` + "This is a deliberately long public safe fixture for checking keyboard dismissal. ".repeat(12)
    : REPLIES[replyIndex++ % REPLIES.length](text);
  for (const piece of reply.match(/\S+\s*|\s+/g)) {
    live(channelId, threadKey, { kind: "text_delta", delta: piece });
    await sleep(28);
  }
  add(channelId, threadKey, "assistant", reply, { model: "mock/streamer", ...(speechFixture ? {} : { toolCalls: [{ callId: `m${c.nextId}a`, name: "read", status: "ok" }] }) });
  live(channelId, threadKey, { kind: "message_end" });
  c.running = false;
  publish(channelId, threadKey, { type: "tree" });
}

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

// Read-only project surfaces, in the shapes of `src/console2/api-types.ts`. All of it is invented.
const day = 86_400_000;
const at = (offset) => new Date(Date.now() + offset).toISOString();
// The next (or with `back`, an earlier) time the clock reads `utcHour`:00 UTC, so mock run times agree with their cron lines.
const atHour = (utcHour, back = 0) => {
  const d = new Date(); d.setUTCMinutes(0, 0, 0); d.setUTCHours(utcHour);
  if (d.getTime() <= Date.now()) d.setUTCDate(d.getUTCDate() + 1);
  return new Date(d.getTime() - back * day).toISOString();
};
const workspaceTree = {
  "": [["notes", "directory", 0], ["reports", "directory", 0], ["garden.db", "database", 49_152], ["README.md", "file", 1_204], ["irrigation-plan.md", "file", 3_860]],
  notes: [["2026-12-01.md", "file", 812], ["2026-12-03.md", "file", 1_530]],
  reports: [["weekly", "directory", 0], ["water-use.csv", "file", 18_422]],
  "reports/weekly": Array.from({ length: 45 }, (_, i) => [`week-${String(i + 1).padStart(2, "0")}.md`, "file", 2_000 + i * 37]),
};
function surface(ch, name, query) {
  const dm = ch.isDm;
  if (name === "memory") {
    return { channelId: ch.id, files: [
      { name: "MEMORY.md", scope: "channel", bytes: 412, modified: at(-2 * day), ...(dm ? { redacted: true } : { text: "# Project memory\n\n- Front beds are watered Monday and Thursday.\n- The veggie patch needs a daily run above 28 degrees.\n- Prefers short answers in the morning brief." }) },
      { name: "people.md", scope: "shared", bytes: 268, modified: at(-9 * day), ...(dm ? { redacted: true } : { text: "The household calls the back garden 'the paddock'." }) },
      { name: "2026-12-04.md", scope: "dreams", bytes: 1_904, modified: at(-1 * day), ...(dm ? { redacted: true } : { text: "Noticed the Thursday run overlapped with the forecast rain twice this month.", truncated: true }) },
    ] };
  }
  if (name === "extend") {
    return { channelId: ch.id, jobs: [{ name: "weekly-report", description: "Collect water use and write the weekly report", inputs: [], phases: [], available: true }],
      skills: [{ name: "irrigation", source: "channel" }, { name: "weather", source: "collection", collection: "home", mode: "ro" }, { name: "artifact-publishing", source: "builtin" }],
      collections: [{ name: "home", mode: "ro", skills: 4 }],
      connectors: [{ name: "home-assistant", transport: "http", toolsLoaded: true, connectable: false }, { name: "calendar", transport: "http", toolsLoaded: false, connectable: true, connectUrl: "/console2/connect/calendar" }],
      subagents: [{ name: "researcher", model: "synthetic", description: "Looks things up and reports back" }],
      knowledgeBases: [{ name: "garden-manuals" }], knowledgeFiles: [] };
  }
  if (name === "workflows") {
    return { channelId: ch.id, availability: ch.live ? "available" : "unavailable", problems: ch.live ? [] : ["runtime_closed"], history: { limit: 20, mayHaveMore: args.includes("--workflow-fixtures") },
      runs: ch.id === "C0SENESCHAL" ? workflowRuns.map(({ guidance, reason, taskActivity, taskControl, ...summary }) => ({ ...summary,
        stages: summary.stages.map(({ attempts, result, ...stage }) => stage),
        risk: { scored: summary.risk.scored, ...(summary.risk.final ? { final: summary.risk.final } : {}) } })) : [] };
  }
  if (name === "tasks") {
    const active = ch.id === "C0HOME" ? blockedTasks.filter((task) => task.status === "blocked").map((task) => ({ ...task, ...(actionsOn ? { dismissable: true } : {}) })) : [];
    return { channelId: ch.id, jobs: [], active, recent: [], approvals: [], blocked: [], activity: [],
      schedules: [
        { id: "sched-brief", title: "Morning brief", prompt: "Summarise today's weather, the irrigation plan and anything that needs me.", cron: "0 7 * * *", timezone: "Australia/Melbourne", quiet: false, reminder: false, nextRun: atHour(20), lastRun: atHour(20, 1), runCount: 41 },
        { id: "sched-rain", title: "Skip watering when rain is forecast", prompt: "Check the forecast. If more than 5 mm is expected, skip tomorrow's run and say nothing unless it changed.", cron: "0 18 * * *", timezone: "Australia/Melbourne", quiet: true, reminder: false, nextRun: atHour(7), lastRun: atHour(7, 1), lastError: "The weather service did not answer in time.", runCount: 40 },
        { id: "sched-filter", title: "Remind me to clean the pump filter", prompt: "Remind me to clean the pump filter.", runAt: at(6 * day), timezone: "Australia/Melbourne", quiet: false, reminder: true, nextRun: at(6 * day), runCount: 0 },
      ],
      scheduleRuns: [
        { id: "run-1", taskId: "sched-brief", startedAt: atHour(20, 1), endedAt: atHour(20, 1), status: "completed", slackOutputUrl: "https://example.invalid/archives/C0HOME/p1" },
        { id: "run-2", taskId: "sched-brief", startedAt: atHour(20, 2), endedAt: atHour(20, 2), status: "completed", slackOutputUrl: "https://example.invalid/archives/C0HOME/p2" },
        { id: "run-3", taskId: "sched-rain", startedAt: atHour(7, 1), endedAt: atHour(7, 1), status: "failed", error: "The weather service did not answer in time." },
        { id: "run-4", taskId: "sched-rain", startedAt: atHour(7, 2), endedAt: atHour(7, 2), status: "completed" },
      ] };
  }
  if (name === "workspace") {
    const path = query.get("path") ?? "";
    if (path.includes("..") || path.includes("\\")) return { status: 400, error: "Select a relative workspace path without traversal components." };
    const all = workspaceTree[path];
    if (!all) return { status: 404, error: "That folder is not in the workspace." };
    const offset = Number(query.get("offset")) || 0, page = 30;
    const entries = all.slice(offset, offset + page).map(([n, kind, size], i) => ({ name: n, kind, size, modified: at(-(i + 1) * day) }));
    return { channelId: ch.id, path, offset, ...(offset + page < all.length ? { nextOffset: offset + page } : {}), entries };
  }
  if (name === "artifacts") {
    if (ch.id !== "C0HOME") return { channelId: ch.id, enabled: false, reason: "Artifact hosting is not on for this channel.", entries: [], truncated: false };
    return { channelId: ch.id, enabled: true, truncated: false, entries: [
      { path: "irrigation-dashboard.html", size: 48_210, modified: at(-1 * day), url: `/artifacts/${ch.id}/irrigation-dashboard.html` },
      { path: "reports/water-use-november.html", size: 21_876, modified: at(-5 * day), url: `/artifacts/${ch.id}/reports/water-use-november.html` },
    ] };
  }
  return undefined;
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://mock");
  const path = url.pathname.replace(/\/+$/, "");
  if (!path.startsWith(API)) { res.writeHead(404); return res.end("Not found"); }
  const parts = path.slice(API.length).split("/").filter(Boolean).map(decodeURIComponent);

  if (accessMode && parts.length === 2 && parts[0] === "companion" && parts[1] === "session") {
    const state = url.searchParams.get("state") ?? "";
    if (!/^[A-Za-z0-9-]{16,64}$/.test(state)) { res.writeHead(400); return res.end("Bad state"); }
    if (req.method === "POST") { res.writeHead(303, { location: `seneschal-companion://access-session?state=${state}&token=${encodeURIComponent(accessToken)}` }); return res.end(); }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    return res.end(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sign in the Seneschal app?</title><body style="font: 16px -apple-system, sans-serif; max-width: 26rem; margin: 15vh auto; padding: 0 1.25rem; line-height: 1.45"><h1 style="font-size: 1.25rem">Sign in the Seneschal app?</h1><p>The Seneschal companion app on this device will be able to read this harness and send messages as <strong>owner@example.test</strong>, until your Access session ends.</p><p>Only continue if you just asked the app to sign in.</p><form method="post"><button style="font: inherit; padding: 0.6rem 1.2rem">Continue</button></form>`);
  }
  if (accessMode && req.headers["cf-access-jwt-assertion"] !== accessToken) { res.writeHead(401, { "content-type": "text/plain" }); return res.end("A valid Cloudflare Access session is required."); }

  if (req.method === "POST") {
    // What today's harness answers to a POST it has no route for.
    if (readOnly) { res.writeHead(405, { allow: "GET, HEAD" }); return res.end("Method not allowed"); }
    if (parts.length === 6 && parts[0] === "channels" && parts[2] === "tasks" && parts[4] === "actions" && parts[5] === "dismiss") {
      if (!actionsOn) return json(res, 403, { error: "Console actions are turned off. The operator turns them on with webConsole.actions." });
      if (req.headers["x-console-action"] !== "1") return json(res, 403, { error: "Missing the x-console-action header." });
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const task = parts[1] === "C0HOME" ? blockedTasks.find((candidate) => candidate.id === parts[3]) : undefined;
      if (!task) return json(res, 404, { error: "No such task in this channel." });
      if (task.status !== "blocked") return json(res, 409, { error: "That task is no longer waiting on anyone, so there is nothing to dismiss." });
      let named = [];
      try { named = JSON.parse(raw || "{}").alike ?? []; } catch { return json(res, 400, { error: "That is not valid JSON." }); }
      if (!Array.isArray(named)) return json(res, 400, { error: "That is not something this action accepts." });
      const alike = blockedTasks.filter((other) => other !== task && named.includes(other.id) && other.status === "blocked" && other.summary === task.summary);
      for (const each of [task, ...alike]) each.status = "abandoned";
      console.log(`dismiss ${task.id} with ${alike.length} alike`);
      return json(res, 200, { ok: true, message: alike.length ? `Dismissed, with ${alike.length} earlier record${alike.length === 1 ? "" : "s"} of the same work.` : "Dismissed." });
    }
    if (parts.length === 6 && parts[0] === "channels" && parts[2] === "workflows" && parts[4] === "actions") {
      if (!actionsOn) return json(res, 403, { error: "Console actions are turned off. The operator turns them on with webConsole.actions." });
      if (String(req.headers["content-type"] ?? "").split(";")[0].trim() !== "application/json") return json(res, 415, { error: "Send application/json." });
      if (req.headers["x-console-action"] !== "1") return json(res, 403, { error: "Missing the x-console-action header." });
      const run = parts[1] === "C0SENESCHAL" ? workflowRuns.find((candidate) => candidate.runId === parts[3]) : undefined;
      if (!run) return json(res, 404, { error: `There is no workflow run ${parts[3]} in this channel.` });
      let raw = "";
      for await (const chunk of req) { raw += chunk; if (raw.length > 16_384) return json(res, 413, { error: "That request is too large." }); }
      let body;
      try { body = raw.trim() ? JSON.parse(raw) : {}; } catch { return json(res, 400, { error: "That is not valid JSON." }); }
      const done = act(run, parts[5], body, req);
      if (done.error) return json(res, done.status, { error: done.error });
      if (done.cookie) res.setHeader("set-cookie", `${MERGE_COOKIE}=${done.cookie}; Path=${API}/; HttpOnly; SameSite=Strict; Max-Age=600`);
      console.log(`action ${parts[5]} on ${run.runId}`);
      return json(res, 200, { ok: true, message: done.message, runId: run.runId });
    }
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
    add(channelId, threadKey, "user", `<@U0OWNER> says:\n\n${text}`, { requestId: idempotencyKey });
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
    if (parts.length === 4 && parts[2] === "workflows") {
      const run = ch.id === "C0SENESCHAL" ? workflowRuns.find((candidate) => candidate.runId === parts[3]) : undefined;
      return run ? json(res, 200, { channelId: ch.id, run: progressFixture(runView(run, req)) }) : json(res, 404, { error: "No such run." });
    }
    if (parts.length === 3) {
      const body = surface(ch, parts[2], url.searchParams);
      if (body) return json(res, body.status ?? 200, body.status ? { error: body.error } : body);
    }
  }
  res.writeHead(404); res.end("Not found");
});

server.listen(port, "127.0.0.1", () => {
  console.log(`mock harness ready: http://127.0.0.1:${port}  (${readOnly ? "read-only, like today's harness" : "with the proposed send contract"})`);
});
