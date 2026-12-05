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
  actions.mergeApprovals = new ConsoleMergeApprovals({
    run: async (channel, runId) => f.source.runtime(channel)?.store.factoryRun(runId),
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
  const guidance = async (email: string) => (await (await fetch(`${origin}/console2/api/v1/channels/${f.channelId}/workflows/frun_wait`, { headers: await headers(email) })).json() as { run: { guidance: { actions: string[]; mergeVerification: { state: string } } } }).run.guidance;
  const act = async (email: string, action: string, runId = "frun_wait") => (await fetch(`${origin}/console2/api/v1/channels/${f.channelId}/workflows/${runId}/actions/${action}`, {
    method: "POST", headers: { ...await headers(email), "content-type": "application/json", "x-console-action": "1" }, body: "{}",
  })).status;
  return { calls, identities, audits, guidance, act, stop: () => server.stop() };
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
    assert.deepEqual(mine.mergeVerification, { state: "verified" });
    // Mapped, but not an approver for this repository: the harness's approver rule still decides.
    assert.deepEqual((await b.guidance("guest@example.test")).actions, ["verify_approver", "abort"]);
    assert.equal(await b.act("guest@example.test", "approve"), 403);
    // Signed in through Access but not listed at all.
    assert.equal(await b.act("stranger@example.test", "approve"), 403);
    assert.deepEqual(b.calls, []);

    assert.equal(await b.act("owner@example.test", "approve"), 200);
    assert.deepEqual(b.calls, [["approve", "frun_wait"]]);
    const identity = b.identities.at(-1) as { userId: string; runId: string; head: string; since: number };
    assert.equal(identity.userId, "U0OWNER");
    assert.equal(identity.runId, "frun_wait");
    assert.ok(identity.head && identity.since, "bound to the reviewed commit and this wait");
    const audit = b.audits.at(-1)!;
    assert.equal(audit.approver, "U0OWNER");
    assert.equal(audit.approverVia, "cloudflare_access");
    assert.equal(audit.accessEmail, "owner@example.test");
    // A run that is not waiting for a merge cannot be approved this way.
    assert.equal(await b.act("owner@example.test", "approve", "frun_info"), 403);
  } finally { await b.stop(); }
});
