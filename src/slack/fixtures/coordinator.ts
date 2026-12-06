import type { TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WebClient } from "@slack/web-api";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { HarnessApp } from "../app.ts";
import { HarnessConfigSchema } from "../../config/schema.ts";
import { ChannelRegistry } from "../../workspace/registry.ts";
import { resolveChannel } from "../../workspace/resolve.ts";
import { TaskStatusStore } from "../../tasks/store.ts";
import { ChannelRuntimes } from "../../agent/channel-runtime.ts";
import { SessionPool, withChannelRuntime } from "../../agent/session.ts";
import type { DurableChannelStore } from "../../agent/durable/channel-store.ts";

export const gate = () => { let resolve!: () => void; const promise = new Promise<void>((done) => { resolve = done; }); return { promise, resolve }; };
export async function until(check: () => unknown | Promise<unknown>) {
  for (let i = 0; i < 1000; i++) { if (await check()) return; await new Promise((r) => setTimeout(r, 5)); }
  throw new Error("Condition not reached");
}
export type Post = { channel: string; ts: string; thread_ts?: string; text: string; metadata?: any };
export async function fixture(t: Pick<TestContext, "after">, schedules = false, existingDir?: string, rootResponses: boolean | "absent" = true) {
  const dataDir = existingDir ?? mkdtempSync(join(tmpdir(), "coordinator-test-"));
  const faux = fauxProvider({ provider: "fixture", models: [{ id: "model" }], tokensPerSecond: 1_000_000 });
  const modelRuntime = await ModelRuntime.create({ authPath: join(dataDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const config = HarnessConfigSchema.parse({ channels: { general: { model: "fixture/model", tools: ["read"], schedules, dreams: false,
    ...(rootResponses !== "absent" ? { respondToRootMessages: rootResponses } : {}),
    context: { channelBackfill: 0, threadBackfill: 0, dmBackfill: 0 } } }, ui: { showToolActivity: false } });
  const registry = new ChannelRegistry(dataDir);
  const channel = resolveChannel(config, dataDir, { id: "C1", name: "general", isDm: false }, registry).channel!;
  const messages: Post[] = [], calls: any[] = []; let sequence = 0;
  const client = {
    chat: {
      postMessage: async (args: any) => {
        calls.push(["post", args]);
        let ts: string; do { ts = `900.${++sequence}`; } while (messages.some((m) => m.ts === ts));
        const post = { ...args, user: "UBOT", ts }; messages.push(post); return { ok: true, ts };
      },
      update: async (args: any) => { calls.push(["update", args]); Object.assign(messages.find((m) => m.ts === args.ts)!, args); return { ok: true }; },
      delete: async (args: any) => { calls.push(["delete", args]); messages.splice(messages.findIndex((m) => m.ts === args.ts), 1); return { ok: true }; },
    },
    conversations: {
      history: async () => ({ ok: true, messages: messages.filter((m) => !m.thread_ts) }),
      replies: async (args: any) => ({ ok: true, messages: messages.filter((m) => m.thread_ts === args.ts || m.ts === args.ts) }),
    },
    reactions: { add: async () => ({ ok: true }), remove: async () => ({ ok: true }) },
  } as unknown as WebClient;
  const harness: any = Object.assign(Object.create(HarnessApp.prototype), {
    config, registry, opts: { botToken: "fixture", dataDir, modelRuntime }, botUserId: "UBOT", app: { client },
    taskStore: new TaskStatusStore(dataDir), pool: new SessionPool(), pendingThread: new Map(), pendingUser: new Map(),
    resumedRequests: new Set(), turnQueue: new Map(), turnSteering: new Map(), threadDestinations: new Map(), routingStreams: new Map(), threadDispatches: new Set(),
    dreamer: { register() {} }, channelName: async () => "general", scheduleRecentConversationSummary() {}, recordReplyActivity() {},
  });
  harness.runtimes = new ChannelRuntimes({ modelRuntime, gate: async (runtime) => { await harness.recoverInterruptedWork(runtime); } });
  const listeners: Record<string, (input: any) => Promise<void>> = {};
  Object.assign(harness.app, {
    event(name: string, callback: any) { listeners[name] = callback; },
    message(callback: any) { listeners.message = callback; },
    shortcut() {}, view() {}, action() {}, error() {}, command() {},
  });
  harness.wire();
  // Exercise the actual Slack eligibility listeners, including app_mention's separate delivery path.
  const emit = async (ts: string, text: string, threadTs?: string, user = "U1", dm = false) => {
    const message = { channel: dm ? "D1" : "C1", channel_type: dm ? "im" : "channel", user, ts, text, ...(threadTs ? { thread_ts: threadTs } : {}) };
    await listeners.message!({ message, client });
    if (!dm && text.includes("<@UBOT>")) await listeners.app_mention!({ event: message, client });
  };
  const store = () => {
    const current = resolveChannel(harness.config, dataDir, channel.ref, registry).channel!;
    return withChannelRuntime(harness.baseSessionOptions(current, harness.config), (runtime) => Promise.resolve(runtime.store)) as Promise<DurableChannelStore>;
  };
  const send = (ts: string, text: string, threadTs?: string, userId = "U1") => harness.handle(client, { channelId: "C1", channelType: "channel", userId, ts, text, ...(threadTs ? { threadTs } : {}) });
  const restart = async () => { await harness.pool.disposeAll(); await harness.runtimes.closeAll(); harness.pool = new SessionPool(); harness.threadDestinations.clear(); await store(); };
  t.after(async () => { await until(() => harness.turnQueue.size === 0 && harness.threadDispatches.size === 0 && !harness.replyInputs?.size); await harness.pool.disposeAll(); await harness.runtimes.closeAll(); rmSync(dataDir, { recursive: true, force: true }); });
  return { dataDir, faux, harness, client, channel, messages, calls, store, send, emit, restart };
}
