import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { get as httpGet, type IncomingMessage } from "node:http";
import { once } from "node:events";
import type { ChildProcess } from "node:child_process";
import { after, test } from "node:test";
import { ChannelActivityLog } from "../agent/activity.ts";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { ArtifactServer } from "../artifacts/server.ts";
import { EventHub } from "./events.ts";
import { authorizedSource, MEMBERSHIP_DENIAL_TTL_MS, MEMBERSHIP_REFRESH_MS, MEMBERSHIP_RETRY_MS, MEMBERSHIP_TTL_MS, SlackChannelAccess, type MembershipSlack } from "./authorization.ts";
import { CompanionRefusal } from "./source.ts";
import { fixture, roots, SECRET } from "./fixture.ts";

const keys = await generateKeyPair("RS256");
const jwk = { ...await exportJWK(keys.publicKey), kid: "membership", alg: "RS256" };
const access = { enabled: true, issuer: "https://synthetic.cloudflareaccess.com", audience: "membership-test" };
const jwt = (email: string) => new SignJWT({ email }).setProtectedHeader({ alg: "RS256", kid: "membership" }).setSubject(email)
  .setIssuer(access.issuer).setAudience(access.audience).setIssuedAt().setExpirationTime("5m").sign(keys.privateKey);
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

function evidence() {
  let now = 0, member = true, failed = false, unknown = false, wrongWorkspace = false;
  const calls: string[] = [];
  const slack: MembershipSlack = {
    auth: { test: async () => { if (failed) throw new Error("missing_scope secret-private-name"); return { ok: true, team_id: "TTEST" }; } },
    users: { info: async ({ user }) => ({ ok: true, user: { id: user, team_id: wrongWorkspace ? "TOTHER" : "TTEST" } }) },
    conversations: {
      info: async ({ channel }) => ({ ok: true, channel: { id: channel, ...(unknown ? {} : { is_private: channel !== "CPUBLIC1" }), context_team_id: "TTEST" } }),
      members: async ({ channel, cursor }) => {
        calls.push(`${channel}:${cursor ?? "first"}`);
        return cursor ? { ok: true, members: member ? ["UMEMBER"] : [] } : { ok: true, members: ["UBOT"], response_metadata: { next_cursor: "page2" } };
      },
    },
  };
  const policy = new SlackChannelAccess(slack, () => now);
  return { policy, slack, calls, expire: () => { now += MEMBERSHIP_TTL_MS; }, revoke: () => { member = false; }, fail: () => { failed = true; }, unknown: () => { unknown = true; }, wrongWorkspace: () => { wrongWorkspace = true; } };
}

async function boot(hooks: ConstructorParameters<typeof ArtifactServer>[2] = {}) {
  const f = fixture({ factory: true });
  const e = evidence();
  const privateChannel = f.source.channels()[0]!;
  const runtime = f.source.runtime(f.channelId);
  const resolved = f.source.resolve(privateChannel)!;
  const config = { name: "Synthetic", channels: { [f.channelId]: {}, CPUBLIC1: {}, CUNKNOWN1: {}, unverifiedName: {} }, webConsole: {
    companion: { enabled: true, users: { "member@example.test": "UMEMBER", "outsider@example.test": "UOUTSIDE" } }, actions: false,
  } };
  f.source.config = () => config as never;
  f.source.channelAccess = e.policy;
  f.source.channels = () => [privateChannel, { ...privateChannel, id: "CPUBLIC1", name: "public" }];
  f.source.runtime = id => id === f.channelId ? runtime : undefined;
  f.source.resolve = channel => ({ ...resolved, ref: { ...resolved.ref, id: channel.id }, ...(channel.id === f.channelId ? {} : { description: "Public", factory: undefined }) });
  // Unknown privacy must never become public merely because its ID is configured.
  const canRead = e.policy.canRead.bind(e.policy);
  e.policy.canRead = (id, user) => id === "CUNKNOWN1" ? Promise.resolve(false) : canRead(id, user);
  f.source.tasks.start({ channelId: f.channelId, channelName: "public", summary: SECRET, kind: "code" });
  new ChannelActivityLog(join(f.dataDir, "channels", f.channelId), f.channelId).record({ key: "synthetic-private", kind: "message", title: SECRET, text: SECRET });
  let sends = 0;
  f.source.companion = { send: async () => { sends++; throw new CompanionRefusal(403, "Channel allowUsers refused."); } };
  const artifacts = join(f.dataDir, "channels", f.channelId, "workspace", "artifacts");
  mkdirSync(artifacts, { recursive: true }); writeFileSync(join(artifacts, "secret.txt"), SECRET);
  const server = new ArtifactServer({ enabled: true, host: "127.0.0.1", port: 0, baseUrl: "http://console.test/", console: true, artifacts: true,
    actions: false, cloudflareAccess: access, mcp: { enabled: true, bearerToken: "synthetic-mcp" } }, f.dataDir,
    { ...hooks, accessFetch: async () => Response.json({ keys: [jwk] }) }, undefined, undefined,
    { tasks: f.source.tasks, channels: f.source.channels, configuredChannels: () => Object.keys(config.channels) }, () => f.source);
  await server.start();
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const get = async (path: string, email?: string, options: RequestInit = {}) => fetch(url + path, { ...options, headers: {
    host: "console.test", ...(email ? { "cf-access-jwt-assertion": await jwt(email) } : {}), ...options.headers,
  } });
  return { f, e, server, url, get, config, sends: () => sends };
}

const root = "/console2/api/v1";
test("actual HTTP handlers filter private names, snippets, workflow/progress metadata, counts and guessed IDs per verified viewer", async () => {
  const b = await boot();
  try {
    for (const email of ["outsider@example.test", "unmapped@example.test"]) {
      for (const path of [`${root}/tree`, `${root}/activity`, "/api/status"]) {
        const response = await b.get(path, email); assert.equal(response.status, 200);
        const text = await response.text(); assert.ok(!text.includes(SECRET)); assert.ok(!text.includes(b.f.channelId)); assert.ok(!text.includes("unverifiedName"));
        assert.ok(text.includes("CPUBLIC1"));
        if (path.endsWith("/tree")) assert.equal(JSON.parse(text).channels[0].activeTasks, 0, "stale task channel names cannot leak private counts");
      }
      for (const suffix of ["", "/session", "/tasks", "/tools", "/extend", "/memory", "/state", "/lists", "/artifacts", "/workspace", "/database", "/timeline", "/factory", "/workflows", "/workflows/frun_wait", "/threads/main"]) {
        const response = await b.get(`${root}/channels/${b.f.channelId}${suffix}`, email);
        assert.equal(response.status, 404, suffix); assert.deepEqual(await response.json(), { error: "Not found" });
      }
      for (const path of [`${root}/channels/${b.f.channelId}/threads/main/messages`, `${root}/channels/${b.f.channelId}/factory/poll`, `${root}/channels/${b.f.channelId}/lists`, `${root}/channels/${b.f.channelId}/threads/main/title`]) {
        const response = await b.get(path, email, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
        assert.equal(response.status, 404, path);
      }
      assert.equal((await b.get(`/channels/${b.f.channelId}/artifacts/secret.txt`, email)).status, 404);
      assert.equal((await b.get(`${root}/events?channel=${b.f.channelId}`, email)).status, 404);
      assert.equal((await b.get(`${root}/config`, email)).status, 403);
      assert.equal((await b.get(`${root}/secrets`, email)).status, 403);
    }
    assert.equal((await b.get(`${root}/tree`)).status, 401);
    assert.equal((await b.get(`${root}/channels/${b.f.channelId}`, undefined, { headers: { "cf-access-authenticated-user-email": "member@example.test", "x-slack-user-id": "UMEMBER" } })).status, 401);
    assert.equal((await b.get(`${root}/channels/CGUESSED`, "member@example.test")).status, 404);
    assert.equal((await b.get(`${root}/channels/CUNKNOWN1`, "member@example.test")).status, 404);
    const member = await b.get(`${root}/channels/${b.f.channelId}/workflows`, "member@example.test");
    assert.equal(member.status, 200); assert.ok((await member.text()).includes(SECRET));
    assert.equal(await (await b.get(`/channels/${b.f.channelId}/artifacts/secret.txt`, "member@example.test")).text(), SECRET);
    // Both the mapping and human membership are necessary, and allowUsers remains an independent refusal.
    const send = (email: string) => b.get(`${root}/channels/${b.f.channelId}/threads/main/messages`, email, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": "synthetic-request-0001" }, body: JSON.stringify({ text: "hello" }) });
    assert.equal((await send("outsider@example.test")).status, 404); assert.equal(b.sends(), 0);
    assert.equal((await send("member@example.test")).status, 403); assert.equal(b.sends(), 1);
    const action = await b.get(`${root}/channels/${b.f.channelId}/factory/poll`, "member@example.test", { method: "POST" });
    assert.equal(action.status, 403, "actions flag is not bypassed by membership");
    assert.ok(b.e.calls.some(call => call.endsWith(":page2")), "membership pagination reached the second page");
    b.e.revoke(); b.e.expire();
    assert.equal((await b.get(`${root}/channels/${b.f.channelId}`, "member@example.test")).status, 404);
    assert.equal((await b.get(`/channels/${b.f.channelId}/artifacts/secret.txt`, "member@example.test")).status, 404);
  } finally { await b.server.stop(); }
});

test("HTTP native read-only and public-only sign-in preserves resource visibility and disabled sends", async () => {
  const b = await boot();
  b.config.webConsole.companion.enabled = false;
  delete b.f.source.companion;
  const state = "synthetic-state-00000001";
  const session = `${root}/companion/session?state=${state}`;
  try {
    for (const email of ["member@example.test", "unmapped@example.test"]) {
      const ask = await b.get(session, email);
      assert.equal(ask.status, 200);
      const text = await ask.text();
      assert.match(text, /Sending and actions require separate permission/);
      assert.doesNotMatch(text, /will be able to read this harness and send messages/);
      const csrf = await b.get(session, email, { method: "POST", redirect: "manual", headers: { origin: "https://evil.example.test" } });
      assert.equal(csrf.status, 403); assert.equal(csrf.headers.get("location"), null);
      const token = await jwt(email);
      const handoff = await b.get(session, email, { method: "POST", redirect: "manual", headers: { origin: "http://console.test", "sec-fetch-site": "same-origin", "cf-access-jwt-assertion": token } });
      assert.equal(handoff.status, 303);
      assert.equal(handoff.headers.get("location"), `seneschal-companion://access-session?state=${state}&token=${encodeURIComponent(token)}`);
      assert.equal((await b.get(`${root}/channels/CPUBLIC1`, email)).status, 200);
      assert.equal((await b.get(`${root}/channels/${b.f.channelId}`, email)).status, email.startsWith("member") ? 200 : 404);
      const capabilities = await (await b.get(`${root}/capabilities`, email)).json() as { features: { sendMessage: boolean } };
      assert.equal(capabilities.features.sendMessage, false);
      assert.equal((await b.get(`${root}/channels/CPUBLIC1/threads/main/messages`, email, { method: "POST" })).status, 404);
    }
    assert.equal(b.sends(), 0);
    assert.equal((await b.get(session)).status, 401);
  } finally { await b.server.stop(); }
});

test("HTTP artifact GET and HEAD deny a snapshot revoked while opening the file", async () => {
  for (const method of ["GET", "HEAD"]) {
    let invalidate = () => {};
    let helper: ChildProcess | undefined;
    const b = await boot({ afterRootOpen: () => invalidate(), onHelperSpawn: child => { helper = child; } });
    try {
      invalidate = () => { b.config.webConsole.companion.users["member@example.test"] = "UOUTSIDE"; };
      const response = await b.get(`/channels/${b.f.channelId}/artifacts/secret.txt`, "member@example.test", { method });
      assert.equal(response.status, 404, method);
      assert.ok(!(await response.text()).includes(SECRET));
      assert.notEqual(response.headers.get("content-length"), String(Buffer.byteLength(SECRET)));
      assert.ok(helper && (helper.killed || helper.exitCode !== null), "the opened descriptor's helper is terminated");
      assert.equal((await b.get(`${root}/channels/${b.f.channelId}`, "member@example.test")).status, 404);
    } finally { await b.server.stop(); }
  }
});

test("HTTP backpressured artifact delivery terminates its helper on configuration revocation", { timeout: 10_000 }, async () => {
  let helper: ChildProcess | undefined;
  const b = await boot({ onHelperSpawn: child => { helper = child; } });
  let response: IncomingMessage | undefined;
  try {
    const size = 32 * 1024 * 1024;
    writeFileSync(join(b.f.dataDir, "channels", b.f.channelId, "workspace", "artifacts", "large.txt"), Buffer.alloc(size, "s"));
    const token = await jwt("member@example.test");
    response = await new Promise<IncomingMessage>((resolve, reject) => {
      httpGet(`${b.url}/channels/${b.f.channelId}/artifacts/large.txt`, { headers: { host: "console.test", "cf-access-jwt-assertion": token } }, resolve).once("error", reject);
    });
    assert.equal(response.statusCode, 200);
    response.pause(); // Leave the socket/pipe backpressured, not merely a slow filesystem open.
    response.on("error", () => {}); // An incomplete download must end in an abort, not successful EOF.
    assert.ok(helper);
    const stopped = once(helper, "exit");
    b.config.webConsole.companion.users["member@example.test"] = "UOUTSIDE";
    await Promise.race([stopped, new Promise<never>((_, reject) => {
      const timeout = setTimeout(() => reject(new Error("revoked download helper remained alive")), 2000); timeout.unref();
    })]);
    assert.ok(helper.killed, "revocation releases a blocked helper before the 60-second Slack TTL");
    const closed = new Promise<void>(resolve => response!.once("close", resolve));
    let bytes = 0;
    response.on("data", chunk => { bytes += chunk.length; });
    response.resume();
    await closed;
    assert.equal(response.complete, false);
    assert.ok(bytes < size, "revoked delivery cannot finish the private file");
  } finally { response?.destroy(); await b.server.stop(); }
});

test("bounded evidence fails closed for missing scopes, unknown privacy, wrong workspace, expiry, pagination loops and configuration changes", async () => {
  for (const failure of ["fail", "unknown", "wrongWorkspace"] as const) {
    const e = evidence(); e[failure](); assert.equal(await e.policy.canRead("CPRIVATE", "UMEMBER"), false);
  }
  const e = evidence();
  assert.equal(await e.policy.canRead("CPUBLIC1"), true);
  assert.equal(await e.policy.canRead("CPRIVATE"), false);
  assert.equal(await e.policy.canRead("CPRIVATE", "UMEMBER"), true);
  assert.equal(await e.policy.canRead("CPRIVATE", "UOUTSIDE"), false);
  e.revoke(); assert.equal(await e.policy.canRead("CPRIVATE", "UMEMBER"), true, "only within documented evidence lifetime");
  e.expire(); assert.equal(await e.policy.canRead("CPRIVATE", "UMEMBER"), false);
  const changed = evidence(); changed.policy.configuration("first");
  assert.equal(await changed.policy.canRead("CPRIVATE", "UMEMBER"), true);
  changed.revoke(); changed.policy.configuration("second");
  assert.equal(await changed.policy.canRead("CPRIVATE", "UMEMBER"), false);
  const outage = evidence(); assert.equal(await outage.policy.canRead("CPRIVATE", "UMEMBER"), true);
  outage.fail(); outage.expire(); assert.equal(await outage.policy.canRead("CPRIVATE", "UMEMBER"), false);
  const loop = evidence(); loop.slack.conversations.members = async () => ({ ok: true, members: [], response_metadata: { next_cursor: "repeat" } });
  assert.equal(await loop.policy.canRead("CPRIVATE", "UMEMBER"), false);
});

/** A Slack whose clock and failures the test drives, counting every call it receives. */
function countedSlack() {
  const state = { now: 0, failure: undefined as unknown, member: true, calls: { auth: 0, info: 0, users: 0, members: 0 } };
  const answer = <T>(value: T): T => { if (state.failure) throw state.failure; return value; };
  const slack: MembershipSlack = {
    auth: { test: async () => { state.calls.auth++; return answer({ ok: true, team_id: "TTEST" }); } },
    users: { info: async ({ user }) => { state.calls.users++; return answer({ ok: true, user: { id: user, team_id: "TTEST" } }); } },
    conversations: {
      info: async ({ channel }) => { state.calls.info++; return answer({ ok: true, channel: { id: channel, is_private: channel !== "CPUBLIC1", context_team_id: "TTEST" } }); },
      members: async () => { state.calls.members++; return answer({ ok: true, members: state.member ? ["UMEMBER"] : [] }); },
    },
  };
  const settle = () => new Promise<void>(resolve => setImmediate(resolve));
  return { state, policy: new SlackChannelAccess(slack, () => state.now), settle };
}
const timeout = () => Object.assign(new Error("The operation was aborted due to a timeout"), { name: "TimeoutError" });

test("a grant is checked again from half its lifetime, so one failed Slack call does not hide the channel", async () => {
  const s = countedSlack();
  assert.equal(await s.policy.canRead("CPRIVATE", "UMEMBER"), true);
  s.state.now = MEMBERSHIP_REFRESH_MS - 1;
  assert.equal(await s.policy.canRead("CPRIVATE", "UMEMBER"), true); await s.settle();
  assert.equal(s.state.calls.info, 1, "young evidence is not asked about again");

  // Slack times out while the evidence is still valid: the grant stands, and the check waits before it is repeated.
  s.state.now = MEMBERSHIP_REFRESH_MS; s.state.failure = timeout();
  for (let i = 0; i < 20; i++) assert.equal(await s.policy.canRead("CPRIVATE", "UMEMBER"), true);
  await s.settle();
  assert.equal(s.state.calls.info, 2, "twenty callers in the same moment cost one failed check");
  s.state.now += MEMBERSHIP_RETRY_MS - 1;
  assert.equal(await s.policy.canRead("CPRIVATE", "UMEMBER"), true); await s.settle();
  assert.equal(s.state.calls.info, 2, "no retry before the wait is over");

  // Slack is back: the next check replaces the evidence before the old one runs out.
  s.state.now += 1; s.state.failure = undefined;
  assert.equal(await s.policy.canRead("CPRIVATE", "UMEMBER"), true); await s.settle();
  assert.equal(s.state.calls.info, 3);
  s.state.now = MEMBERSHIP_TTL_MS + 1;
  assert.equal(await s.policy.canRead("CPRIVATE", "UMEMBER"), true, "the newer evidence carries past the first deadline");
  assert.ok(s.policy.validUntil("CPRIVATE", "UMEMBER")! > Date.now() + MEMBERSHIP_REFRESH_MS / 2);
});

test("an outage never extends a grant past its deadline, and a refusal found by the early check applies at once", async () => {
  const outage = countedSlack();
  assert.equal(await outage.policy.canRead("CPRIVATE", "UMEMBER"), true);
  outage.state.failure = timeout();
  for (outage.state.now = MEMBERSHIP_REFRESH_MS; outage.state.now < MEMBERSHIP_TTL_MS; outage.state.now += MEMBERSHIP_RETRY_MS / 5) {
    assert.equal(await outage.policy.canRead("CPRIVATE", "UMEMBER"), true); await outage.settle();
  }
  assert.ok(outage.state.calls.info <= 1 + Math.ceil((MEMBERSHIP_TTL_MS - MEMBERSHIP_REFRESH_MS) / MEMBERSHIP_RETRY_MS), "retries are spaced out");
  outage.state.now = MEMBERSHIP_TTL_MS;
  assert.equal(await outage.policy.canRead("CPRIVATE", "UMEMBER"), false, "expired evidence is never used");
  const failedChecks = outage.state.calls.auth + outage.state.calls.info;
  for (let i = 0; i < 20; i++) assert.equal(await outage.policy.canRead("CPRIVATE", "UMEMBER"), false);
  assert.equal(outage.state.calls.auth + outage.state.calls.info, failedChecks, "a denied poller does not hammer Slack during the outage");

  const revoked = countedSlack();
  assert.equal(await revoked.policy.canRead("CPRIVATE", "UMEMBER"), true);
  revoked.state.member = false; revoked.state.now = MEMBERSHIP_REFRESH_MS;
  assert.equal(await revoked.policy.canRead("CPRIVATE", "UMEMBER"), true, "the answer in hand stands while Slack is asked");
  await revoked.settle();
  assert.equal(await revoked.policy.canRead("CPRIVATE", "UMEMBER"), false, "removal is seen at the early check, not at expiry");
});

test("checks are shared: one round per channel however many ask, one workspace lookup, and a refusal from Slack is remembered", async () => {
  const s = countedSlack();
  const answers = await Promise.all(Array.from({ length: 30 }, (_, i) => s.policy.canRead(i % 2 ? "CPRIVATE" : "CPUBLIC1", "UMEMBER")));
  assert.ok(answers.every(Boolean));
  assert.deepEqual(s.state.calls, { auth: 1, info: 2, users: 1, members: 1 });

  // A channel the bot cannot see is an answer, not an error to retry on every poll.
  const hidden = countedSlack();
  hidden.state.failure = Object.assign(new Error("An API error occurred: channel_not_found"), { code: "slack_webapi_platform_error", data: { ok: false, error: "channel_not_found" } });
  for (let i = 0; i < 10; i++) { hidden.state.now += 1000; assert.equal(await hidden.policy.canRead("CGONE", "UMEMBER"), false); }
  assert.equal(hidden.state.calls.auth + hidden.state.calls.info, 1);
  // A refusal is short-lived whatever the grant lifetime: someone added to a channel is not kept out for an hour.
  hidden.state.failure = undefined; hidden.state.now = 1000 + MEMBERSHIP_DENIAL_TTL_MS;
  assert.equal(await hidden.policy.canRead("CGONE", "UMEMBER"), true);

  // The grant lifetime is the operator's to set, and is read at every check.
  let ttl = 120_000;
  const tuned = countedSlack();
  const policy = new SlackChannelAccess({ auth: { test: async () => ({ ok: true, team_id: "TTEST" }) }, users: { info: async ({ user }) => ({ ok: true, user: { id: user, team_id: "TTEST" } }) },
    conversations: { info: async ({ channel }) => ({ ok: true, channel: { id: channel, is_private: false } }), members: async () => ({ ok: true, members: [] }) } }, () => tuned.state.now, () => ttl);
  assert.equal(policy.lifetimeMs(), 120_000);
  assert.equal(await policy.canRead("CPUBLIC1"), true);
  assert.equal(policy.validUntil("CPUBLIC1")! > Date.now() + 100_000, true);
  ttl = 600_000; assert.equal(policy.lifetimeMs(), 600_000);

  // A rate limit waits as long as Slack asked.
  const limited = countedSlack();
  limited.state.failure = Object.assign(new Error("rate limited"), { code: "slack_webapi_rate_limited_error", retryAfter: 20 });
  assert.equal(await limited.policy.canRead("CPUBLIC1"), false);
  limited.state.failure = undefined; limited.state.now = 19_000;
  assert.equal(await limited.policy.canRead("CPUBLIC1"), false);
  limited.state.now = 20_000;
  assert.equal(await limited.policy.canRead("CPUBLIC1"), true);
});

test("HTTP global SSE sees only viewer-visible changes; channel streams revoke and reconnect without leaking private deltas", async () => {
  const b = await boot();
  const streams: AbortController[] = [];
  try {
    const open = async (email: string, suffix = "") => {
      const controller = new AbortController(); streams.push(controller);
      const response = await b.get(`${root}/events${suffix}`, email, { signal: controller.signal });
      assert.equal(response.status, 200);
      const reader = response.body!.getReader(); await reader.read();
      return { reader, controller };
    };
    const outsider = await open("outsider@example.test");
    const globalMember = await open("member@example.test");
    const member = await open("member@example.test", `?channel=${b.f.channelId}&thread=main`);
    await new Promise(resolve => setTimeout(resolve, 30));
    // Private deltas go only to the already verified member's per-channel stream.
    await b.f.stream.emit([{ type: "message_start", message: { role: "assistant", content: [] } }, { type: "message_update", changes: [{ type: "text_delta", delta: SECRET }] }]);
    const data = await member.reader.read(); assert.ok(new TextDecoder().decode(data.value).includes(SECRET));
    b.e.revoke(); b.e.expire();
    const change = await globalMember.reader.read();
    assert.match(new TextDecoder().decode(change.value), /"type":"tree"/);
    const updatedTree = await (await b.get(`${root}/tree`, "member@example.test")).text();
    assert.ok(!updatedTree.includes(b.f.channelId));
    await b.f.stream.emit([{ type: "message_update", changes: [{ type: "text_delta", delta: "AFTER-REVOCATION" }] }]);
    const end = await member.reader.read();
    if (!end.done) {
      assert.ok(!new TextDecoder().decode(end.value).includes("AFTER-REVOCATION"));
      assert.equal((await member.reader.read()).done, true);
    }
    assert.equal((await b.get(`${root}/events?channel=${b.f.channelId}`, "member@example.test")).status, 404);
    // A private-only state mutation must not generate even an invalidation event for outsiders.
    b.f.state.rev++;
    await new Promise(resolve => setTimeout(resolve, 2100));
    const pending = outsider.reader.read();
    const first = await Promise.race([pending.then(result => ({ result })), new Promise<"quiet"> (resolve => setTimeout(() => resolve("quiet"), 100))]);
    assert.equal(first, "quiet");
    outsider.controller.abort(); await pending.catch(() => {});
  } finally { for (const stream of streams) stream.abort(); await b.server.stop(); }
});

test("HTTP workflow SSE suppresses private activity after mapping revocation while Slack revalidation is pending", { timeout: 15_000 }, async () => {
  const b = await boot();
  const controller = new AbortController();
  let release = () => {};
  try {
    const response = await b.get(`${root}/events?channel=${b.f.channelId}`, "member@example.test", { signal: controller.signal });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let initial = "";
    while (!initial.includes('"type":"workflows"')) initial += decoder.decode((await reader.read()).value);
    // Keep the same runtime: the job version, not runtime replacement, triggers the private invalidation.
    const runtime = b.f.source.runtime(b.f.channelId)!;
    let entered = () => {};
    const revalidating = new Promise<void>(resolve => { entered = resolve; });
    const pending = new Promise<void>(resolve => { release = resolve; });
    const usersInfo = b.e.slack.users.info;
    b.e.slack.users.info = async args => {
      if (args.user === "UOUTSIDE") { entered(); await pending; }
      return usersInfo(args);
    };
    b.config.webConsole.companion.users["member@example.test"] = "UOUTSIDE";
    (runtime.jobs as { version: number }).version++;
    let subsequent = "";
    const drained = (async () => {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) return;
        subsequent += decoder.decode(chunk.value);
      }
    })();
    await revalidating;
    // Hold Slack across more than one poll, exercising overlapping timer ticks too.
    await new Promise(resolve => setTimeout(resolve, 2200));
    const whilePending = subsequent;
    release();
    await drained;
    assert.doesNotMatch(whilePending, /"type":"workflows"/, "no private activity while authorization is unavailable");
    assert.doesNotMatch(subsequent, /"type":"workflows"/, "denial must not deliver queued activity");
    assert.equal((await b.get(`${root}/events?channel=${b.f.channelId}`, "member@example.test")).status, 404);
  } finally { release(); controller.abort(); await b.server.stop(); }
});

test("workflow polling closes on authorization rejection without an unhandled async failure", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const f = fixture();
  const hub = new EventHub(() => f.source, { pollMs: 10 });
  const writes: string[] = [];
  const res = { writeHead() {}, write(chunk: string) { writes.push(chunk); }, end() { this.writableEnded = true; }, on() {}, writableEnded: false };
  let calls = 0;
  try {
    await hub.connect(res as never, { channelId: f.channelId }, () => {}, async () => {
      if (++calls > 1) throw new Error("synthetic verifier failure");
      return f.source;
    });
    t.mock.timers.tick(10);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(hub.size, 0);
    assert.equal(res.writableEnded, true);
    assert.ok(!writes.some(frame => frame.includes('"type":"workflows"')));
  } finally { hub.closeAll(); }
});

test("workflow polling bounds overlapping authorization requests and drops late results after disconnect", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const f = fixture();
  const hub = new EventHub(() => f.source, { pollMs: 10 });
  const writes: string[] = [];
  const res = { writeHead() {}, write(chunk: string) { writes.push(chunk); }, end() { this.writableEnded = true; }, on() {}, writableEnded: false };
  let release = () => {};
  const pending = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  try {
    await hub.connect(res as never, { channelId: f.channelId }, () => {}, async () => {
      if (++calls > 1) await pending;
      return f.source;
    });
    t.mock.timers.tick(100);
    // Initial snapshot plus one tree and one workflow verification, not one request per tick.
    assert.equal(calls, 3);
    hub.closeAll();
    release();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(res.writableEnded, true);
    assert.ok(!writes.some(frame => frame.includes('"type":"workflows"')));
  } finally { release(); hub.closeAll(); }
});

test("workflow polling rechecks snapshot validity immediately before delivery", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const f = fixture();
  const hub = new EventHub(() => f.source, { pollMs: 10 });
  const writes: string[] = [];
  const res = { writeHead() {}, write(chunk: string) { writes.push(chunk); }, end() { this.writableEnded = true; }, on() {}, writableEnded: false };
  let valid = true;
  let calls = 0;
  const runtime = f.source.runtime(f.channelId)!;
  try {
    await hub.connect(res as never, { channelId: f.channelId }, () => {}, async () => {
      if (++calls === 1) return f.source;
      return { ...f.source, authorizationValid: () => valid, runtime: () => { valid = false; return runtime; } };
    });
    t.mock.timers.tick(10);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(res.writableEnded, true);
    assert.ok(!writes.some(frame => frame.includes('"type":"workflows"')));
  } finally { hub.closeAll(); }
});

test("HTTP reads and stream reconnects fail closed during Slack outages, unknown privacy and mapping reloads", async () => {
  for (const failure of ["fail", "unknown", "wrongWorkspace"] as const) {
    const b = await boot();
    try {
      assert.equal((await b.get(`${root}/channels/${b.f.channelId}`, "member@example.test")).status, 200);
      b.e[failure](); b.e.expire();
      for (const path of [`${root}/channels/${b.f.channelId}`, `${root}/events?channel=${b.f.channelId}`, `/channels/${b.f.channelId}/artifacts/secret.txt`]) {
        const denied = await b.get(path, "member@example.test"); assert.equal(denied.status, 404); assert.ok(!(await denied.text()).includes(SECRET));
      }
      const tree = await (await b.get(`${root}/tree`, "member@example.test")).text(); assert.ok(!tree.includes(b.f.channelId));
    } finally { await b.server.stop(); }
  }
  const b = await boot();
  try {
    assert.equal((await b.get(`${root}/channels/${b.f.channelId}`, "member@example.test")).status, 200);
    b.config.webConsole.companion.users["member@example.test"] = "UOUTSIDE";
    Object.assign(b.config.webConsole, { operatorEmails: ["member@example.test"] });
    assert.equal((await b.get(`${root}/channels/${b.f.channelId}`, "member@example.test")).status, 404, "explicit administration is not private read access");
    const rpc = async (name: string, arguments_: object) => {
      const response = await b.get("/mcp", "member@example.test", { method: "POST", headers: { authorization: "Bearer synthetic-mcp", "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: arguments_ } }) });
      assert.equal(response.status, 200); return response.text();
    };
    const factories = await rpc("list_factories", {}); assert.ok(!factories.includes(b.f.channelId)); assert.ok(!factories.includes(SECRET));
    const task = await rpc("get_task", { task_id: `${b.f.channelId}:frun_wait` }); assert.ok(!task.includes(SECRET));
  } finally { await b.server.stop(); }
});

test("an in-flight HTTP read cannot publish a private snapshot after identity configuration changes", async () => {
  const b = await boot();
  let release = () => {};
  try {
    let entered = () => {};
    const started = new Promise<void>(resolve => { entered = resolve; });
    const paused = new Promise<void>(resolve => { release = resolve; });
    const store = b.f.source.runtime(b.f.channelId)!.store;
    const original = store.consoleTranscript.bind(store);
    store.consoleTranscript = async key => { entered(); await paused; return original(key); };
    const request = b.get(`${root}/channels/${b.f.channelId}/threads/main`, "member@example.test");
    await started;
    b.config.webConsole.companion.users["member@example.test"] = "UOUTSIDE";
    release();
    const response = await request;
    assert.equal(response.status, 404); assert.deepEqual(await response.json(), { error: "Not found" });
  } finally { release(); await b.server.stop(); }
});

test("missing verifier and DM channels have no HTTP visibility; config-only names do not grant access", async () => {
  const f = fixture({ dm: true });
  assert.equal((await authorizedSource(f.source, { subject: "member", email: "member@example.test" })).channels().length, 0);
  delete f.source.channelAccess;
  assert.equal((await authorizedSource(f.source)).channels().length, 0);
});
