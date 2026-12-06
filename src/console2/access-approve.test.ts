import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, test } from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { ArtifactServer } from "../artifacts/server.ts";
import { HarnessConfigSchema } from "../config/schema.ts";
import { ConsoleMergeApprovals } from "../factory/workflow/console-approvals.ts";
import type { FactoryRunService } from "../factory/workflow/service.ts";
import { fixture, roots } from "./fixture.ts";
import type { Console2Actions } from "./source.ts";
import { clearTimelineCache } from "./timeline-cache.ts";

const access = { enabled: true, issuer: "https://example.cloudflareaccess.com", audience: "console-app" };
const key = await generateKeyPair("RS256");
const jwk = { ...await exportJWK(key.publicKey), kid: "k", alg: "RS256" };
const accessFetch: typeof fetch = async () => Response.json({ keys: [jwk] });
const token = (email: string) => new SignJWT({ email }).setProtectedHeader({ alg: "RS256", kid: "k" })
  .setIssuer(access.issuer).setAudience(access.audience).setSubject("user-1").setIssuedAt().setExpirationTime(Math.floor(Date.now() / 1000) + 300).sign(key.privateKey);
after(() => { clearTimelineCache(); for (const root of roots) rmSync(root, { recursive: true, force: true }); });

async function boot(companion: unknown) {
  const calls: unknown[][] = [];
  const identities: unknown[] = [];
  const audits: Record<string, unknown>[] = [];
  const record = (name: string) => async (...args: unknown[]) => { calls.push([name, ...args]); };
  const service = { approve: record("approve"), decline: record("decline"), abort: record("abort") } as unknown as FactoryRunService;
  const actions: Console2Actions = {
    service: (_channelId, _remote, identity) => { identities.push(identity); return service; },
    pollNow: () => true,
    audit: (_channelId, _event, fields) => { audits.push(fields); },
  };
  const f = fixture({ factory: true, actions });
  f.source.baseUrl = "http://console.test";
  // Only U0OWNER is an approver for this repository; the rule is the harness's own, not this route's.
  // What the run has become since it was first read: a new reviewed commit, a new approval wait, or both.
  const moved: { head?: string; since?: number } = {};
  actions.mergeApprovals = new ConsoleMergeApprovals({
    run: async (channel, runId) => {
      const run = await f.source.runtime(channel)?.store.factoryRun(runId);
      return run && runId === "frun_wait" ? { ...run, pr: { ...run.pr, reviewedHead: moved.head ?? run.pr.reviewedHead }, wait: { ...run.wait, since: moved.since ?? run.wait.since } } : run;
    },
    allowed: (_channel, _run, user) => user === "U0OWNER",
    post: async () => { throw new Error("no Slack challenge is expected"); },
  });
  f.source.companion = { send: async () => { throw new Error("no message is expected"); } };
  const base = f.source.config();
  f.source.config = () => ({ ...base, webConsole: { ...(base as { webConsole?: object }).webConsole, companion } }) as never;
  const server = new ArtifactServer({ enabled: true, host: "127.0.0.1", port: 0, baseUrl: f.source.baseUrl, console: true, artifacts: false, actions: true, cloudflareAccess: access },
    f.dataDir, { accessFetch }, undefined, undefined, { tasks: f.source.tasks, channels: f.source.channels, configuredChannels: () => [] }, () => f.source);
  await server.start();
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const headers = async (email: string) => ({ host: "console.test", "cf-access-jwt-assertion": await token(email) });
  const guidance = async (email: string) => (await (await fetch(`${origin}/console2/api/v1/channels/${f.channelId}/workflows/frun_wait`, { headers: await headers(email) })).json() as { run: { guidance: { actions: string[]; mergeVerification: { state: string; snapshot?: string } } } }).run.guidance;
  const act = async (email: string, action: string, runId = "frun_wait", body: unknown = {}) => (await fetch(`${origin}/console2/api/v1/channels/${f.channelId}/workflows/${runId}/actions/${action}`, {
    method: "POST", headers: { ...await headers(email), "content-type": "application/json", "x-console-action": "1" }, body: JSON.stringify(body),
  })).status;
  return { calls, identities, audits, guidance, act, moved, stop: () => server.stop() };
}

const users = { "owner@example.test": "U0OWNER", "guest@example.test": "U0GUEST" };

test("config: approving merges through Access is off by default and needs the companion and actions switches", () => {
  const parse = (webConsole: unknown) => HarnessConfigSchema.shape.webConsole.safeParse(webConsole);
  const on = { enabled: true, baseUrl: "https://h.example.test", cloudflareAccess: access };
  assert.equal(parse({ ...on, actions: true, companion: { enabled: true, users } }).data?.companion?.approveMerges, false);
  assert.equal(parse({ ...on, actions: true, companion: { enabled: true, users, approveMerges: true } }).success, true);
  assert.equal(parse({ ...on, companion: { enabled: true, users, approveMerges: true } }).success, false, "not without actions");
  assert.equal(parse({ ...on, actions: true, companion: { enabled: false, users, approveMerges: true } }).success, false, "not without the companion");
});

test("with the switch off, an Access user still has to verify in Slack", async () => {
  const b = await boot({ enabled: true, users });
  try {
    assert.deepEqual((await b.guidance("owner@example.test")).actions, ["verify_approver", "abort"]);
    assert.equal(await b.act("owner@example.test", "approve"), 403);
    assert.deepEqual(b.calls, []);
  } finally { await b.stop(); }
});

test("with the switch on, a listed approver decides a merge as their Slack user, and nobody else does", async () => {
  const b = await boot({ enabled: true, users, approveMerges: true });
  try {
    const mine = await b.guidance("owner@example.test");
    assert.deepEqual(mine.actions, ["approve", "decline", "abort"]);
    assert.equal(mine.mergeVerification.state, "verified");
    const snapshot = mine.mergeVerification.snapshot!;
    assert.match(snapshot, /^.+@\d+$/, "the offer names the reviewed commit and the wait");
    // Mapped, but not an approver for this repository: the harness's approver rule still decides.
    assert.deepEqual((await b.guidance("guest@example.test")).actions, ["verify_approver", "abort"]);
    assert.equal(await b.act("guest@example.test", "approve"), 403);
    // Signed in through Access but not listed at all.
    assert.equal(await b.act("stranger@example.test", "approve"), 403);
    assert.deepEqual(b.calls, []);

    assert.equal(await b.act("owner@example.test", "approve"), 409, "a decision that does not say what was confirmed is refused");
    assert.equal(await b.act("guest@example.test", "approve", "frun_wait", { snapshot }), 403, "knowing the snapshot grants nothing");
    assert.deepEqual(b.calls, []);
    assert.equal(await b.act("owner@example.test", "approve", "frun_wait", { snapshot }), 200);
    assert.deepEqual(b.calls, [["approve", "frun_wait"]]);
    const identity = b.identities.at(-1) as { userId: string; runId: string; head: string; since: number };
    assert.equal(identity.userId, "U0OWNER");
    assert.equal(identity.runId, "frun_wait");
    assert.ok(identity.head && identity.since, "bound to the reviewed commit and this wait");
    const audit = b.audits.at(-1)!;
    assert.equal(audit.approver, "U0OWNER");
    assert.equal(`${audit.head}@${identity.since}`, snapshot, "the audit names the commit that was approved");
    assert.equal(audit.approverVia, "cloudflare_access");
    assert.equal(audit.accessEmail, "owner@example.test");
    // A run that is not waiting for a merge cannot be approved this way.
    assert.equal(await b.act("owner@example.test", "approve", "frun_info"), 403);
  } finally { await b.stop(); }
});

test("a confirmation left open is refused once the run has a new reviewed commit or a new approval wait", async () => {
  const b = await boot({ enabled: true, users, approveMerges: true });
  try {
    const shown = (await b.guidance("owner@example.test")).mergeVerification.snapshot!;
    const since = Number(shown.split("@")[1]);
    const cases: [string, { head?: string; since?: number }][] = [
      ["a new reviewed commit", { head: "b".repeat(40) }],
      ["a new approval wait", { since: since + 60_000 }],
      ["both", { head: "b".repeat(40), since: since + 60_000 }],
    ];
    for (const [what, change] of cases) {
      delete b.moved.head; delete b.moved.since;
      Object.assign(b.moved, change);
      for (const decision of ["approve", "decline"]) {
        assert.equal(await b.act("owner@example.test", decision, "frun_wait", { snapshot: shown }), 409, `${decision} after ${what}`);
      }
      assert.equal(b.audits.at(-1)!.outcome, "refused");
      assert.equal(b.audits.at(-1)!.reason, "stale approval snapshot");
      assert.equal(await b.act("owner@example.test", "approve"), 409, "and an empty body does not fall back to whatever is current");
    }
    assert.deepEqual(b.calls, [], "nothing reached the workflow service");
    assert.deepEqual(b.identities.filter(Boolean), [], "no approver identity was minted for the commit that was not shown");

    // Looking again shows the new commit; confirming that one is what approves it.
    const now = (await b.guidance("owner@example.test")).mergeVerification.snapshot!;
    assert.notEqual(now, shown);
    assert.equal(await b.act("owner@example.test", "approve", "frun_wait", { snapshot: now }), 200);
    const identity = b.identities.at(-1) as { head: string; since: number };
    assert.equal(`${identity.head}@${identity.since}`, now);
    assert.deepEqual(b.calls, [["approve", "frun_wait"]]);
  } finally { await b.stop(); }
});
