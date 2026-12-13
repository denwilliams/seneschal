// Profiles the running harness for 30 seconds without restarting it, then prints where the main thread spent its time.
// Run it on the harness host while the slowness is happening:
//   node scripts/profile-harness.mjs
// It asks the process to open Node's inspector on 127.0.0.1:9229 (the same thing SIGUSR1 does). The inspector stays open on
// localhost until the harness restarts. The full profile is saved to ~/harness.cpuprofile for Chrome DevTools.
// SECONDS_TO_PROFILE changes the length; HARNESS_MATCH changes the pgrep pattern that finds the process.
import { execFileSync } from "node:child_process";
import { writeFileSync, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
const sh = (c, a) => { try { return execFileSync(c, a, { encoding: "utf8" }).trim(); } catch { return ""; } };
const pids = sh("pgrep", ["-f", process.env.HARNESS_MATCH ?? "(dist/index\\.js|src/index\\.ts)"]).split("\n").filter(Boolean).map(Number).filter((p) => p !== process.pid);
if (!pids.length) { console.log("No harness process found."); process.exit(1); }
// A watcher and its child both match: take whichever is using the processor.
const cpu = (p) => Number(sh("ps", ["-o", "%cpu=", "-p", String(p)])) || 0;
const pid = pids.sort((x, y) => cpu(y) - cpu(x))[0];
const cwd = sh("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"]).split("\n").find((l) => l.startsWith("n"))?.slice(1) ?? "";
console.log("pid", pid, "of", pids.length, "| started", sh("ps", ["-o", "lstart=", "-p", String(pid)]), "| node", sh("ps", ["-o", "command=", "-p", String(pid)]).slice(0, 120));
console.log("commit", sh("git", ["-C", cwd, "log", "-1", "--format=%h %cI %s"]));
for (const f of ["dist/console2/authorization.js", "src/console2/authorization.ts"]) if (existsSync(`${cwd}/${f}`)) console.log(f, readFileSync(`${cwd}/${f}`, "utf8").includes("configRevision") ? "HAS the fix" : "does NOT have the fix");
process._debugProcess(pid);
let target;
for (let i = 0; i < 40 && !target; i++) { await new Promise((r) => setTimeout(r, 500)); try { target = (await (await fetch("http://127.0.0.1:9229/json/list")).json())[0]; } catch {} }
if (!target) { console.log("Could not reach the inspector on 127.0.0.1:9229."); process.exit(1); }
const ws = new WebSocket(target.webSocketDebuggerUrl); let id = 0; const waiting = new Map();
ws.onmessage = (m) => { const d = JSON.parse(m.data); waiting.get(d.id)?.(d.result); };
await new Promise((r) => { ws.onopen = r; });
const call = (method, params = {}) => new Promise((r) => { waiting.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
const seconds = Number(process.env.SECONDS_TO_PROFILE ?? 30);
await call("Profiler.enable"); await call("Profiler.setSamplingInterval", { interval: 1000 }); await call("Profiler.start");
console.log(`profiling for ${seconds} s...`); await new Promise((r) => setTimeout(r, seconds * 1000));
const { profile } = await call("Profiler.stop"); ws.close();
const out = `${homedir()}/harness.cpuprofile`; writeFileSync(out, JSON.stringify(profile));
const byId = new Map(profile.nodes.map((n) => [n.id, n])); const parent = new Map();
for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
const self = new Map(); let total = 0;
profile.samples.forEach((s, i) => { const dt = profile.timeDeltas[i] ?? 0; self.set(s, (self.get(s) ?? 0) + dt); total += dt; });
const name = (n) => `${n.callFrame.functionName || "(anonymous)"} ${n.callFrame.url.replace(/^.*\/(node_modules|src|dist)\//, "$1/")}:${n.callFrame.lineNumber + 1}`;
const fn = new Map(); for (const [nid, t] of self) { const k = name(byId.get(nid)); fn.set(k, (fn.get(k) ?? 0) + t); }
const ms = (t) => `${Math.round(t / 1000)} ms (${(100 * t / total).toFixed(1)}%)`;
console.log(`\nTOP FUNCTIONS BY SELF TIME over ${Math.round(total / 1e6)} s`);
for (const [k, t] of [...fn].sort((a, b) => b[1] - a[1]).slice(0, 25)) console.log(ms(t).padStart(18), k);
console.log("\nHOTTEST STACKS");
for (const [nid, t] of [...self].sort((a, b) => b[1] - a[1]).filter(([n]) => !/^\((idle|program|garbage collector)\)/.test(byId.get(n).callFrame.functionName)).slice(0, 6)) {
  const chain = []; for (let n = nid; n && chain.length < 14; n = parent.get(n)) chain.push(name(byId.get(n)));
  console.log(ms(t), "\n   " + chain.join("\n   <- "));
}
console.log("\nfull profile saved to", out);
process.exit(0);
