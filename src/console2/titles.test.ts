import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { request } from "node:http";
import { ArtifactServer } from "../artifacts/server.ts";
import { fixture, SECRET } from "./fixture.ts";
import { console2Route } from "./handler.ts";
import { buildTree, invalidateTitleRoutes } from "./tree.ts";
import { EventHub } from "./events.ts";
import type { ThreadTitle } from "./api-types.ts";

async function boot(t: TestContext, options: { dm?: boolean; actions?: boolean } = {}) {
  const f = fixture({ dm: options.dm });
  let title: ThreadTitle | undefined = { text: SECRET, source: "auto", revision: 1 };
  const runtime = f.source.runtime(f.channelId)!;
  const routes = await runtime.store.consoleRoutes();
  runtime.store.consoleRoutes = async () => routes.map(route => ({ ...route, title }));
  runtime.store.threadTitle = async () => title;
  let writes = 0;
  runtime.store.renameThread = async (key, text, rev) => {
    writes++;
    if (key !== "1700000000.000100") return "missing";
    if (rev !== (title?.revision ?? 0)) return "conflict";
    return title = { text, source: "manual", revision: rev + 1 };
  };
  const server = new ArtifactServer({ enabled: true, host: "127.0.0.1", port: 0, baseUrl: "http://console.test/prefix", console: true, artifacts: false, actions: options.actions ?? true }, f.dataDir, {}, undefined, undefined, undefined, () => f.source);
  await server.start(); t.after(async () => { await server.stop(); rmSync(f.dataDir, { recursive: true, force: true }); });
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const root = "/prefix/console2/api/v1";
  const path = `${root}/channels/${f.channelId}/threads/1700000000.000100/title`;
  const get = (suffix: string, headers = {}) => fetch(origin + root + suffix, { headers: { host: "console.test", ...headers } });
  const post = (body: unknown, headers: Record<string, string | undefined> = {}, target = path) => {
    const sent: Record<string, string> = { host: "console.test", "content-type": "application/json", "x-console-action": "1" };
    for (const [key, value] of Object.entries(headers)) { if (value === undefined) delete sent[key]; else sent[key] = value; }
    return fetch(origin + target, { method: "POST", headers: sent, body: typeof body === "string" ? body : JSON.stringify(body) });
  };
  return { ...f, post, get, path, root, origin, get writes() { return writes; } };
}

test("title route, tree/header metadata, canonical manual rename and revision conflict", async t => {
  assert.deepEqual(console2Route("/console2/api/v1/channels/C1/threads/1.1/title"), { page: "title", channelId: "C1", threadKey: "1.1" });
  const f = await boot(t);
  let tree = await (await f.get("/tree")).json() as any;
  const node = tree.channels[0].nodes.find((node: any) => node.id === "1700000000.000100");
  assert.equal(node.label, SECRET); assert.equal(node.title.revision, 1); assert.equal(node.canRename, true);
  assert.equal((await f.post({ title: "Garden timer repair", revision: 1 })).status, 200);
  assert.equal((await f.post({ title: "Stale editor name", revision: 1 })).status, 409);
  tree = await (await f.get("/tree")).json() as any;
  assert.equal(tree.channels[0].nodes.find((node: any) => node.id === "1700000000.000100").label, "Garden timer repair", "rename invalidates cached labels immediately");
  const page = await (await f.get(`/channels/${f.channelId}/threads/1700000000.000100`)).json() as any;
  assert.deepEqual(page.title, { text: "Garden timer repair", source: "manual", revision: 2 });
  assert.equal((await f.post({ title: "Other channel name", revision: 2 }, {}, f.path.replace(f.channelId, "COTHER"))).status, 404);
  assert.equal((await f.post({ title: "Missing thread name", revision: 2 }, {}, f.path.replace("1700000000.000100", "unknown"))).status, 404);
});

test("renames retain action opt-in, Host, same-site, custom-header, strict JSON and bounded plain-text protections", async t => {
  const f = await boot(t); const input = { title: "Garden timer repair", revision: 1 };
  for (const headers of [{ "x-console-action": undefined }, { origin: "https://evil.test" }, { "sec-fetch-site": "cross-site" }]) assert.equal((await f.post(input, headers)).status, 403);
  const hostStatus = await new Promise<number>((resolve, reject) => {
    const req = request(f.origin + f.path, { method: "POST", headers: { host: "evil.test" } }, res => { res.resume(); resolve(res.statusCode!); });
    req.on("error", reject); req.end("{}");
  });
  assert.equal(hostStatus, 421);
  assert.equal((await f.post(input, { "content-type": "text/plain" })).status, 415);
  assert.equal((await f.post("{bad")).status, 400);
  assert.equal((await f.post("x".repeat(2049))).status, 413);
  for (const title of ["", " ", "x".repeat(121), "line\nbreak", "<script>bad</script>", "hidden\u202econtrol"]) assert.equal((await f.post({ title, revision: 1 })).status, 400);
  for (const body of [{ ...input, revision: -1 }, { ...input, revision: "1" }, { ...input, channelId: "COTHER" }]) assert.equal((await f.post(body)).status, 400);
  assert.equal(f.writes, 0);
  const off = await boot(t, { actions: false }); assert.equal((await off.post(input)).status, 403);
  const offTree = await (await off.get("/tree")).json(); assert.equal(JSON.stringify(offTree).includes("canRename"), false);
});

test("rejected channels never expose, generate or accept title metadata", async t => {
  const f = await boot(t);
  f.source.resolve = () => undefined;
  let scheduled = false;
  f.source.runtime(f.channelId)!.store.scheduleThreadTitles = () => { scheduled = true; };
  for (const path of ["/tree", `/channels/${f.channelId}/threads/1700000000.000100`]) {
    const data = await (await f.get(path)).json();
    assert.equal(JSON.stringify(data).includes('"title"'), false);
    assert.equal(JSON.stringify(data).includes('"canRename"'), false);
  }
  assert.equal((await f.post({ title: "No rejected channel write", revision: 1 })).status, 404);
  assert.equal(f.writes, 0); assert.equal(scheduled, false);
});

test("DM/global tree and transcript never disclose titles; DM writes and cross-origin reads fail", async t => {
  const f = await boot(t, { dm: true });
  for (const path of ["/tree", `/channels/${f.channelId}/threads/1700000000.000100`]) {
    const response = await f.get(path); assert.equal(response.status, path === "/tree" ? 200 : 404);
    const text = await response.text(); assert.doesNotMatch(text, new RegExp(SECRET)); assert.doesNotMatch(text, /"title"|"canRename"/);
  }
  assert.equal((await f.post({ title: "Hidden private title", revision: 1 })).status, 404); assert.equal(f.writes, 0);
  assert.equal((await f.get("/tree", { origin: "https://evil.test" })).status, 403);
  let scheduled = false;
  f.source.runtime(f.channelId)!.store.scheduleThreadTitles = () => { scheduled = true; };
  await buildTree(f.source); assert.equal(scheduled, false, "redacted listings must not derive content either");
});


test("live title updates signal an authorized refetch without carrying text, and DM titles do not signal", async t => {
  for (const dm of [false, true]) {
    const f = await boot(t, { dm });
    const hub = new EventHub(() => f.source, { pollMs: 1_000_000, heartbeatMs: 1_000_000 });
    t.after(() => hub.closeAll());
    const writes: string[] = [];
    const res = { writeHead: () => {}, write: (chunk: string) => { writes.push(chunk); return true; }, end() { this.writableEnded = true; }, on: () => {}, writableEnded: false, writableLength: 0 };
    await hub.connect(res as never, {}, () => {}); await hub.poll(); writes.length = 0;
    const store = f.source.runtime(f.channelId)!.store;
    await store.renameThread("1700000000.000100", "Sensitive synthetic title", 1);
    invalidateTitleRoutes(store); await hub.poll();
    assert.equal(writes.some(chunk => chunk.includes('"type":"tree"')), !dm);
    assert.doesNotMatch(writes.join(""), /Sensitive synthetic title|SECRET-WORDS/);
    hub.closeAll();
  }
});
