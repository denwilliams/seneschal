import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { ACTION_HEADER, readBody, sameSite, type ActionLimiter } from "./actions.ts";
import { findChannel } from "./data.ts";
import { validTitle } from "../agent/durable/thread-titles.ts";
import type { Console2Source } from "./source.ts";
import { invalidateTitleRoutes } from "./tree.ts";

const bodySchema = z.object({ title: z.string().refine(validTitle), revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) }).strict();

/** Same externally protected listener, action opt-in, CSRF and DM boundaries as list metadata editing. No Slack writes. */
export async function handleThreadTitle(channelId: string, threadKey: string, req: IncomingMessage, res: ServerResponse, ctx: { source: Console2Source; originAllowed: (origin: string) => boolean; limiter: ActionLimiter }): Promise<void> {
  const reply = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" }); res.end(JSON.stringify(body)); };
  if (req.method !== "POST") { res.writeHead(405, { allow: "POST" }); res.end(); return; }
  const crossSite = sameSite(req, ctx.originAllowed);
  if (crossSite) return reply(403, { error: crossSite });
  const channel = findChannel(ctx.source, channelId);
  if (!channel || !ctx.source.resolve(channel)) return reply(404, { error: "Unknown channel." });
  if (channel.isDm) return reply(403, { error: "Conversation titles are hidden for direct messages." });
  if (ctx.source.listsWritable !== true) return reply(403, { error: "Enable webConsole.actions to rename conversations." });
  if (String(req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase() !== "application/json") return reply(415, { error: "Send application/json." });
  if (req.headers[ACTION_HEADER] !== "1") return reply(403, { error: "Missing x-console-action header." });
  if (ctx.limiter.take(req.socket.remoteAddress ?? "unknown") !== undefined) return reply(429, { error: "Too many actions; wait a moment." });
  const socket = req.socket;
  const raw = await readBody(req, 2048);
  if (raw === "too_large") {
    res.once("finish", () => { if (!socket.destroyed) socket.destroySoon(); });
    return reply(413, { error: "That request is too large." });
  }
  let body: unknown;
  try { body = JSON.parse(raw); } catch { return reply(400, { error: "Invalid JSON." }); }
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) return reply(400, { error: "Use a plain-text title of 1–120 characters and its current revision." });
  if (!findChannel(ctx.source, channelId)) return reply(404, { error: "Not found" });
  const runtime = ctx.source.runtime(channel.id);
  if (!runtime) return reply(409, { error: "This conversation store is not open." });
  const result = await runtime.store.renameThread(threadKey, parsed.data.title, parsed.data.revision);
  if (result === "missing") return reply(404, { error: "No renameable conversation in this channel." });
  if (result === "conflict") return reply(409, { error: "The title changed. Refresh before renaming it again." });
  invalidateTitleRoutes(runtime.store);
  return reply(200, { title: result });
}
