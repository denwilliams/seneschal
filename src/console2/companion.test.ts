import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, test } from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { ArtifactServer } from "../artifacts/server.ts";
import { HarnessConfigSchema } from "../config/schema.ts";
import { console2Route } from "./handler.ts";
import { fixture, roots } from "./fixture.ts";
import { CompanionRefusal, type CompanionSendInput } from "./source.ts";
import { clearTimelineCache } from "./timeline-cache.ts";

const access = { enabled: true, issuer: "https://example.cloudflareaccess.com", audience: "console-app" };
const key = await generateKeyPair("RS256");
const jwk = { ...await exportJWK(key.publicKey), kid: "k", alg: "RS256" };
const accessFetch: typeof fetch = async () => Response.json({ keys: [jwk] });
const token = (email: string | null = "owner@example.test") => new SignJWT(email ? { email } : {}).setProtectedHeader({ alg: "RS256", kid: "k" })
  .setIssuer(access.issuer).setAudience(access.audience).setSubject("user-1").setIssuedAt().setExpirationTime(Math.floor(Date.now() / 1000) + 300).sign(key.privateKey);
after(() => { clearTimelineCache(); for (const root of roots) rmSync(root, { recursive: true, force: true }); });

const KEY = "0b6f0c4e-7f7a-4c53-9f0e-3a1d2b5c6d7e";

async function boot(options: { companion?: unknown; dm?: boolean; access?: boolean; withService?: boolean } = {}) {
  const f = fixture(options.dm ? { dm: true } : {});
  f.source.baseUrl = "http://console.test";
  const sends: CompanionSendInput[] = [];
  const control = { refuse: undefined as CompanionRefusal | Error | undefined };
  const admitted = new Map<string, { requestId: string }>();
  if (options.withService !== false) f.source.companion = {
    send: async (input) => {
      if (control.refuse) throw control.refuse;
      const id = `${input.channelId}:${input.userId}:${input.key}`;
      const earlier = admitted.get(id);
      if (earlier) return { ...earlier, status: "duplicate", disposition: "started" };
      sends.push(input);
      const receipt = { requestId: `slack:${input.channelId}:1700000000.00${sends.length}` };
      admitted.set(id, receipt);
      return { ...receipt, status: "accepted", disposition: "started" };
    },
  };
  const companion = "companion" in options ? options.companion : { enabled: true, users: { "owner@example.test": "U0OWNER" } };
  f.source.config = () => ({ name: "Harness", channels: {}, webConsole: { ...(companion ? { companion } : {}) } }) as never;
  const server = new ArtifactServer({ enabled: true, host: "127.0.0.1", port: 0, baseUrl: f.source.baseUrl, console: true, artifacts: false,
    cloudflareAccess: options.access === false ? { enabled: false } : access },
  f.dataDir, { accessFetch }, undefined, undefined, { tasks: f.source.tasks, channels: f.source.channels, configuredChannels: () => [] }, () => f.source);
  await server.start();
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const path = (thread = "main") => `/console2/api/v1/channels/${f.channelId}/threads/${thread}/messages`;
  const call = async (method: string, url: string, init: { jwt?: string | null; headers?: Record<string, string | undefined>; body?: unknown } = {}) => {
    const headers: Record<string, string> = { host: "console.test" };
    const jwt = init.jwt === undefined ? await token() : init.jwt;
    if (jwt) headers["cf-access-jwt-assertion"] = jwt;
    if (method === "POST") { headers["content-type"] = "application/json"; headers["idempotency-key"] = KEY; }
    for (const [name, value] of Object.entries(init.headers ?? {})) { if (value === undefined) delete headers[name]; else headers[name] = value; }
    const res = await fetch(origin + url, { method, headers, ...(method === "POST" ? { body: typeof init.body === "string" ? init.body : JSON.stringify(init.body ?? { text: "hello there" }) } : {}) });
    const text = await res.text();
    return { status: res.status, text, json: () => JSON.parse(text) as Record<string, any> };
  };
  return { f, sends, control, path, port: (server.address() as { port: number }).port, post: (init: Parameters<typeof call>[2] = {}, thread?: string) => call("POST", path(thread), init), postTo: (url: string) => call("POST", url), get: (url: string, init: Parameters<typeof call>[2] = {}) => call("GET", url, init), stop: () => server.stop() };
}

test("the message route exists only for a thread's messages", () => {
  assert.deepEqual(console2Route("/console2/api/v1/channels/C1/threads/main/messages"), { page: "message", channelId: "C1", threadKey: "main" });
  assert.deepEqual(console2Route("/console2/api/v1/capabilities"), { page: "capabilities" });
  assert.equal(console2Route("/console2/api/v1/channels/C1/threads/main/messages/extra"), undefined);
  assert.equal(console2Route("/console2/api/v1/channels/C1/threads/bad key/messages"), undefined);
});

test("config: companion is off by default and needs Cloudflare Access", () => {
  const parse = (webConsole: unknown) => HarnessConfigSchema.shape.webConsole.safeParse(webConsole);
  const on = { enabled: true, baseUrl: "https://h.example.test", cloudflareAccess: access };
  const plain = parse({ ...on });
  assert.equal(plain.success, true);
  assert.equal(plain.data?.companion, undefined);
  const refused = parse({ enabled: true, baseUrl: "https://h.example.test", companion: { enabled: true, users: { "a@example.test": "U1AAA" } } });
  assert.equal(refused.success, false);
  assert.match(JSON.stringify(refused.error?.issues), /cloudflareAccess/);
  for (const users of [{ "A@example.test": "U1AAA" }, { "a@example.test": "not-a-user" }, { "not an email": "U1AAA" }]) {
    assert.equal(parse({ ...on, companion: { enabled: true, users } }).success, false, JSON.stringify(users));
  }
  assert.equal(parse({ ...on, companion: { enabled: true, users: { "a@example.test": "U1AAA" }, extra: 1 } }).success, false);
  const ok = parse({ ...on, companion: { enabled: true, users: { "a@example.test": "U1AAA" } } });
  assert.equal(ok.success, true, JSON.stringify(ok.error?.issues));
});

test("off by default: capabilities say read only and the route does not exist", async () => {
  const t = await boot({ companion: undefined });
  try {
    const caps = await t.get("/console2/api/v1/capabilities");
    assert.equal(caps.status, 200);
    assert.equal(caps.json().features.sendMessage, false);
    assert.equal((await t.post()).status, 404);
    assert.equal(t.sends.length, 0);
  } finally { await t.stop(); }
  const disabled = await boot({ companion: { enabled: false, users: { "owner@example.test": "U0OWNER" } } });
  try { assert.equal((await disabled.post()).status, 404); assert.equal(disabled.sends.length, 0); } finally { await disabled.stop(); }
  const noService = await boot({ withService: false });
  try { assert.equal((await noService.post()).status, 404); } finally { await noService.stop(); }
});

test("unauthorized: no Access session, or an invalid one, never reaches the route", async () => {
  const t = await boot();
  try {
    assert.equal((await t.post({ jwt: null })).status, 401);
    assert.equal((await t.post({ jwt: "not.a.token" })).status, 401);
    assert.equal((await t.get("/console2/api/v1/capabilities", { jwt: null })).status, 401);
    assert.equal(t.sends.length, 0);
  } finally { await t.stop(); }
  // Without Access on the listener there is no verified person, whatever the request claims.
  const open = await boot({ access: false });
  try {
    const res = await open.post({ jwt: null, headers: { "cf-access-authenticated-user-email": "owner@example.test", "x-forwarded-email": "owner@example.test" } });
    assert.equal(res.status, 401);
    assert.equal((await open.get("/console2/api/v1/capabilities", { jwt: null })).json().features.sendMessage, false);
    assert.equal(open.sends.length, 0);
  } finally { await open.stop(); }
});

test("forbidden: a verified person who is not on the list cannot speak", async () => {
  const t = await boot();
  try {
    for (const jwt of [await token("stranger@example.test"), await token(null)]) {
      const res = await t.post({ jwt });
      assert.equal(res.status, 403);
      assert.match(res.json().error, /not allowed/);
      const caps = await t.get("/console2/api/v1/capabilities", { jwt });
      assert.equal(caps.json().features.sendMessage, false);
    }
    // A claimed email in a header is not the verified one.
    assert.equal((await t.post({ jwt: await token("stranger@example.test"), headers: { "cf-access-authenticated-user-email": "owner@example.test" } })).status, 403);
    assert.equal(t.sends.length, 0);
  } finally { await t.stop(); }
});

test("an allowed person sends as their mapped Slack user, and a repeated key is one message", async () => {
  const t = await boot();
  try {
    assert.equal((await t.get("/console2/api/v1/capabilities")).json().features.sendMessage, true);
    const first = await t.post({ jwt: await token("Owner@Example.test"), body: { text: "ship it" } });
    assert.equal(first.status, 202);
    assert.deepEqual(t.sends, [{ channelId: t.f.channelId, threadKey: "main", userId: "U0OWNER", text: "ship it", key: KEY }]);
    assert.equal(first.json().status, "accepted");
    const again = await t.post({ body: { text: "ship it" } });
    assert.equal(again.status, 202);
    assert.equal(again.json().status, "duplicate");
    assert.equal(again.json().requestId, first.json().requestId);
    assert.equal(t.sends.length, 1);
    const thread = await t.post({ headers: { "idempotency-key": "11111111-2222-3333-4444-555555555555" } }, "1700000000.000100");
    assert.equal(thread.status, 202);
    assert.equal(t.sends[1]!.threadKey, "1700000000.000100");
  } finally { await t.stop(); }
});

test("request guards: key, content type, origin, body shape and size", async () => {
  const t = await boot();
  try {
    assert.equal((await t.post({ headers: { "idempotency-key": undefined } })).status, 400);
    assert.equal((await t.post({ headers: { "idempotency-key": "short" } })).status, 400);
    assert.equal((await t.post({ headers: { "content-type": "text/plain" } })).status, 415);
    assert.equal((await t.post({ headers: { origin: "https://evil.example" } })).status, 403);
    assert.equal((await t.post({ headers: { "sec-fetch-site": "cross-site" } })).status, 403);
    assert.equal((await t.post({ body: "{not json" })).status, 400);
    assert.equal((await t.post({ body: { text: "   " } })).status, 400);
    assert.equal((await t.post({ body: { text: "hi", userId: "U0SOMEONE" } })).status, 400);
    assert.equal((await t.post({ body: { text: "x".repeat(8001) } })).status, 400);
    assert.equal((await t.post({ body: { text: "x".repeat(70_000) } })).status, 413);
    assert.equal((await t.get(t.path())).status, 405);
    assert.equal((await t.post({}, "main")).status, 202);
    assert.equal(t.sends.length, 1);
  } finally { await t.stop(); }
});

test("refusals: unknown channel, direct message, and what the harness refuses", async () => {
  const t = await boot();
  try {
    assert.equal((await t.postTo("/console2/api/v1/channels/CNOPE/threads/main/messages")).status, 404);
    t.control.refuse = new CompanionRefusal(409, "That conversation cannot take messages.");
    const refused = await t.post();
    assert.equal(refused.status, 409);
    assert.equal(refused.json().error, "That conversation cannot take messages.");
    t.control.refuse = new Error("slack said: secret detail");
    const failed = await t.post({ body: { text: "private words" } });
    assert.equal(failed.status, 502);
    assert.doesNotMatch(failed.text, /secret detail|private words/);
  } finally { await t.stop(); }
  const dm = await boot({ dm: true });
  try { assert.equal((await dm.post()).status, 404); assert.equal(dm.sends.length, 0); } finally { await dm.stop(); }
});

test("rate limit: a burst from one person is slowed", async () => {
  const t = await boot();
  try {
    let limited = 0;
    for (let i = 0; i < 25; i++) {
      const res = await t.post({ headers: { "idempotency-key": `00000000-0000-0000-0000-${String(i).padStart(12, "0")}` } });
      if (res.status === 429) limited++;
    }
    assert.ok(limited > 0);
    assert.ok(t.sends.length <= 20);
  } finally { await t.stop(); }
});

test("session handoff: only a verified person, only after a click on the page itself, only to the app's callback", async () => {
  const t = await boot();
  const url = "/console2/api/v1/companion/session?state=abcdefghijklmnop-1234";
  const raw = async (method: string, path: string, headers: Record<string, string> = {}, jwt?: string) => {
    const origin = `http://127.0.0.1:${t.port}`;
    const res = await fetch(origin + path, { method, redirect: "manual", headers: { host: "console.test", "cf-access-jwt-assertion": jwt ?? await token(), ...headers } });
    return { status: res.status, location: res.headers.get("location"), text: await res.text(), csp: res.headers.get("content-security-policy") };
  };
  try {
    const mine = await token();
    const ask = await raw("GET", url, {}, mine);
    assert.equal(ask.status, 200);
    assert.match(ask.text, /owner@example\.test/);
    assert.doesNotMatch(ask.text, new RegExp(mine.slice(0, 40)));
    assert.match(ask.csp ?? "", /default-src 'none'/);
    // A cross-site form, or no Origin at all, gets nothing.
    const hostile: Record<string, string>[] = [{}, { origin: "https://evil.example" }, { origin: "http://console.test", "sec-fetch-site": "cross-site" }];
    for (const headers of hostile) {
      const refused = await raw("POST", url, headers, mine);
      assert.equal(refused.status, 403);
      assert.equal(refused.location, null);
      assert.doesNotMatch(refused.text, new RegExp(mine.slice(0, 40)));
    }
    // Safari posts a form with `Origin: null` under some referrer and privacy settings; its Sec-Fetch-Site still vouches.
    assert.equal((await raw("POST", url, { origin: "null", "sec-fetch-site": "same-origin" }, mine)).status, 303);
    assert.equal((await raw("POST", url, { origin: "null" }, mine)).status, 403);
    assert.equal((await raw("POST", url, { origin: "null", "sec-fetch-site": "cross-site" }, mine)).status, 403);
    const ok = await raw("POST", url, { origin: "http://console.test", "sec-fetch-site": "same-origin" }, mine);
    assert.equal(ok.status, 303);
    assert.equal(ok.location, `seneschal-companion://access-session?state=abcdefghijklmnop-1234&token=${encodeURIComponent(mine)}`);
    // The state cannot smuggle another destination or parameter.
    for (const state of ["short", "abcdefghijklmnop%26token%3Dx", "abcdefghijklmnop/../x"]) {
      assert.equal((await raw("POST", `/console2/api/v1/companion/session?state=${state}`, { origin: "http://console.test" }, mine)).status, 400);
    }
    const stranger = await raw("POST", url, { origin: "http://console.test" }, await token("stranger@example.test"));
    assert.equal(stranger.status, 303, "public-only verified viewers may also sign in");
    assert.ok(stranger.location?.startsWith("seneschal-companion://access-session?"));
  } finally { await t.stop(); }
  const off = await boot({ companion: undefined });
  try {
    const res = await fetch(`http://127.0.0.1:${off.port}${url}`, { method: "POST", redirect: "manual", headers: { host: "console.test", origin: "http://console.test", "cf-access-jwt-assertion": await token() } });
    assert.equal(res.status, 303, "session handoff is independent of opting into sends");
    assert.ok(res.headers.get("location")?.startsWith("seneschal-companion://access-session?"));
  } finally { await off.stop(); }
  const unprotected = await boot({ access: false });
  try {
    const res = await unprotected.get(url, { headers: { "cf-access-authenticated-user-email": "owner@example.test" } });
    assert.equal(res.status, 401, "an unverified assertion or claimed email cannot establish a session");
  } finally { await unprotected.stop(); }
});
