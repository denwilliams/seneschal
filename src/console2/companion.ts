import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { accessAssertion, type AccessIdentity } from "../console/cloudflare-access.ts";
import { logger } from "../util/log.ts";
import { ActionLimiter, readBody, sameSite } from "./actions.ts";
import type { CompanionCapabilities, CompanionSendResponse } from "./api-types.ts";
import { findChannel } from "./data.ts";
import { CompanionRefusal, isDirect, type Console2Source } from "./source.ts";

/**
 * Messages from the native companion app. Off unless the operator set `webConsole.companion.enabled`.
 *
 * Who is speaking comes only from the Cloudflare Access session this listener verified, never from a header the app or a
 * proxy supplies. Being inside Access is not enough: the verified email must be listed in `webConsole.companion.users`,
 * and the message is admitted as the Slack user it maps to. The harness mirrors the text into the Slack channel and runs
 * it like a message typed there, so there is still one conversation. Direct messages are refused, and this route can not
 * create a thread, approve, merge, or do anything a message in the channel could not.
 */

export const IDEMPOTENCY_HEADER = "idempotency-key";
export const MESSAGE_MAX_CHARS = 8000;
export const MESSAGE_MAX_BYTES = 64 * 1024;
const KEY = /^[A-Za-z0-9-]{16,64}$/;
const BODY = z.object({ text: z.string().max(MESSAGE_MAX_CHARS).refine((text) => text.trim().length > 0, "must not be empty") }).strict();

export interface CompanionContext {
  source: Console2Source;
  identity?: AccessIdentity;
  originAllowed: (origin: string) => boolean;
  limiter: ActionLimiter;
}

type Speaker = { userId: string } | { status: 401 | 403 | 404; reason: string };

/** Who this request may speak as. One place, so `/capabilities` and the send route can never disagree. */
export function companionSpeaker(source: Console2Source, identity: AccessIdentity | undefined): Speaker {
  const config = source.config().webConsole?.companion;
  if (!config?.enabled || !source.companion) return { status: 404, reason: "This harness does not accept messages from the companion app." };
  if (!identity) return { status: 401, reason: "Sign in through Cloudflare Access to send messages." };
  const email = identity.email?.trim().toLowerCase();
  const userId = email && Object.hasOwn(config.users, email) ? config.users[email] : undefined;
  if (!userId) return { status: 403, reason: "Your Access account is not allowed to send messages here. The operator lists allowed accounts in webConsole.companion.users." };
  return { userId };
}

function reply(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...extra });
  res.end(JSON.stringify(body));
}

export function companionCapabilities(source: Console2Source, identity: AccessIdentity | undefined): CompanionCapabilities {
  const speaker = companionSpeaker(source, identity);
  return "userId" in speaker ? { apiVersion: 1, features: { sendMessage: true } } : { apiVersion: 1, features: { sendMessage: false }, reason: speaker.reason };
}

export async function handleCompanionMessage(target: { channelId: string; threadKey: string }, req: IncomingMessage, res: ServerResponse, ctx: CompanionContext): Promise<void> {
  const { source } = ctx;
  if (req.method !== "POST") { res.writeHead(405, { allow: "POST" }); return void res.end("Method not allowed"); }
  const speaker = companionSpeaker(source, ctx.identity);
  if (!("userId" in speaker)) return reply(res, speaker.status, { error: speaker.reason });
  // A browser inside the same Access session must not be able to post for the person: JSON, a header a form cannot set, own origin.
  const contentType = String(req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
  if (contentType !== "application/json") return reply(res, 415, { error: "Send application/json." });
  const key = req.headers[IDEMPOTENCY_HEADER];
  if (typeof key !== "string" || !KEY.test(key)) return reply(res, 400, { error: "An Idempotency-Key header is required." });
  const crossSite = sameSite(req, ctx.originAllowed);
  if (crossSite) return reply(res, 403, { error: crossSite });
  const wait = ctx.limiter.take(`companion:${speaker.userId}`);
  if (wait !== undefined) return reply(res, 429, { error: "Too many messages; wait a moment." }, { "retry-after": String(wait) });

  const socket = req.socket;
  const raw = await readBody(req, MESSAGE_MAX_BYTES);
  if (raw === "too_large") {
    res.once("finish", () => { if (!socket.destroyed) socket.destroySoon(); });
    return reply(res, 413, { error: "That message is too long." }, { connection: "close" });
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return reply(res, 400, { error: "That is not valid JSON." }); }
  const body = BODY.safeParse(parsed);
  if (!body.success) return reply(res, 400, { error: "Send {\"text\": \"...\"} with a message that is not empty or too long." });

  const channel = findChannel(source, target.channelId);
  if (!channel) return reply(res, 404, { error: "That channel is not known to this harness." });
  if (isDirect(channel)) return reply(res, 403, { error: "Direct messages cannot be sent from the companion app." });
  try {
    const receipt: CompanionSendResponse = await source.companion!.send({ channelId: channel.id, threadKey: target.threadKey, userId: speaker.userId, text: body.data.text, key });
    return reply(res, 202, receipt);
  } catch (error) {
    if (error instanceof CompanionRefusal) return reply(res, error.status, { error: error.message });
    // Never echo the message or an upstream error to the client; the log has the cause without the text.
    logger.warn(`companion message in ${channel.id} failed: ${error instanceof Error ? error.message : String(error)}`);
    return reply(res, 502, { error: "The message could not be delivered. Trying again is safe." });
  }
}

/** The Slack user a verified Access account may approve merges as, only when the operator turned `approveMerges` on. */
export function mergeApprover(source: Console2Source, identity: AccessIdentity | undefined): string | undefined {
  if (source.actionsEnabled !== true || !source.config().webConsole?.companion?.approveMerges) return undefined;
  const speaker = companionSpeaker(source, identity);
  return "userId" in speaker ? speaker.userId : undefined;
}

/** The only place a session is ever handed to: the companion app's own callback, which the system sign-in sheet intercepts. */
export const COMPANION_CALLBACK = "seneschal-companion://access-session";
const STATE = /^[A-Za-z0-9-]{16,64}$/;
const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

function page(res: ServerResponse, status: number, title: string, body: string): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "same-origin",
    "x-frame-options": "DENY", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' seneschal-companion:; frame-ancestors 'none'; base-uri 'none'",
  });
  res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title>`
    + `<body style="font: 16px -apple-system, system-ui, sans-serif; max-width: 26rem; margin: 15vh auto; padding: 0 1.25rem; line-height: 1.45"><h1 style="font-size: 1.25rem">${escapeHtml(title)}</h1>${body}`);
}

/**
 * How the companion app gets the Access session the person already has in their browser. The app opens this page in the
 * system sign-in sheet; Cloudflare Access signs the person in first, as for any console page. The page then asks, and only
 * a click on it (a same-origin POST) hands this request's own Access token to the app's callback. Nothing is minted here:
 * the token is the one Access issued, with its lifetime and policy. Verified read-only and public-only viewers may sign in;
 * each resource still enforces visibility, and sending requires its separate opt-in permission.
 */
export async function handleCompanionSession(req: IncomingMessage, res: ServerResponse, ctx: Pick<CompanionContext, "source" | "identity" | "originAllowed">, query: URLSearchParams): Promise<void> {
  if (req.method !== "GET" && req.method !== "POST") { res.writeHead(405, { allow: "GET, POST" }); return void res.end("Method not allowed"); }
  if (!ctx.identity) return page(res, 401, "The app cannot be signed in", "<p>Sign in through Cloudflare Access to use the app.</p>");
  const state = query.get("state") ?? "";
  if (!STATE.test(state)) return page(res, 400, "The app cannot be signed in", "<p>This link is incomplete. Start again from the app.</p>");
  if (req.method === "GET") {
    return page(res, 200, "Sign in the Seneschal app?", `<p>The Seneschal companion app on this device will use your existing harness access as <!--email_off--><strong>${escapeHtml(ctx.identity?.email ?? "you")}</strong><!--/email_off-->, until your Access session ends. Private channels still require verified Slack membership. Sending and actions require separate permission.</p>`
      + `<p>Only continue if you just asked the app to sign in.</p><form method="post"><button style="font: inherit; padding: 0.6rem 1.2rem">Continue</button></form>`);
  }
  // The click must come from this page: a form on another site, or a script, is refused.
  // A browser may send `Origin: null` for a form post (it does under a no-referrer policy, or with privacy settings).
  // Then the browser's own Sec-Fetch-Site, which a page cannot set, has to say the post is same-origin.
  const origin = req.headers.origin;
  const fetchSite = req.headers["sec-fetch-site"];
  const named = typeof origin === "string" && origin !== "null";
  const sameOrigin = named ? ctx.originAllowed(origin) && (typeof fetchSite !== "string" || fetchSite === "same-origin") : fetchSite === "same-origin";
  if (!sameOrigin) {
    return page(res, 403, "The app cannot be signed in", "<p>That request did not come from this page. Start again from the app.</p>");
  }
  const token = accessAssertion(req);
  if (!token) return page(res, 401, "The app cannot be signed in", "<p>There is no Access session on this request.</p>");
  res.writeHead(303, { location: `${COMPANION_CALLBACK}?state=${state}&token=${encodeURIComponent(token)}`, "cache-control": "no-store", "referrer-policy": "no-referrer" });
  res.end();
}
