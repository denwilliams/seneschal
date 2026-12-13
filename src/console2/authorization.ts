import { createHash } from "node:crypto";
import type { AccessIdentity } from "../console/cloudflare-access.ts";
import type { Console2Source } from "./source.ts";
import { listChannels } from "./data.ts";

/**
 * How long a grant lives unless `webConsole.membershipTtlSeconds` says otherwise. Positive evidence is never used after
 * its deadline, including during Slack outages.
 */
export const MEMBERSHIP_TTL_MS = 3_600_000;
/** A grant is checked again from half its lifetime on, in the background, so a new answer is usually in hand before the old one expires. */
export const MEMBERSHIP_REFRESH_MS = MEMBERSHIP_TTL_MS / 2;
/** A refusal is short-lived whatever the grant lifetime, so someone added to a channel sees it within a minute. */
export const MEMBERSHIP_DENIAL_TTL_MS = 60_000;
/** How long a check that got no answer from Slack waits before it is tried again. */
export const MEMBERSHIP_RETRY_MS = 5_000;
export interface ChannelAccess {
  /** Authenticated bot installation, not a client-supplied team/user/channel claim. */
  canRead(channelId: string, userId?: string): Promise<boolean>;
  configuration?(config: string): void;
  validUntil?(channelId: string, userId?: string): number | undefined;
  /** How long a grant lives, in milliseconds. */
  lifetimeMs?(): number;
}

/** Small structural seam keeps tests synthetic and avoids token-bearing objects in diagnostics. */
export interface MembershipSlack {
  auth: { test(): Promise<{ ok?: boolean; team_id?: string }> };
  conversations: {
    info(args: { channel: string }): Promise<{ ok?: boolean; channel?: { id?: string; is_private?: boolean; is_im?: boolean; is_mpim?: boolean; context_team_id?: string } }>;
    members(args: { channel: string; cursor?: string; limit: number }): Promise<{ ok?: boolean; members?: string[]; response_metadata?: { next_cursor?: string } }>;
  };
  users: { info(args: { user: string }): Promise<{ ok?: boolean; user?: { id?: string; team_id?: string; deleted?: boolean } }> };
}

/** Slack answered, and the answer is no. Anything else that throws (a timeout, a rate limit, a dropped connection) says nothing. */
const TRANSIENT_PLATFORM_ERRORS = new Set(["internal_error", "fatal_error", "service_unavailable", "request_timeout", "ratelimited", "rate_limited"]);
function slackRefused(error: unknown): boolean {
  const failure = error as { code?: unknown; data?: { error?: unknown } } | null;
  return failure?.code === "slack_webapi_platform_error" && typeof failure.data?.error === "string" && !TRANSIENT_PLATFORM_ERRORS.has(failure.data.error);
}
function retryAfterMs(error: unknown): number | undefined {
  const seconds = (error as { retryAfter?: unknown } | null)?.retryAfter;
  return typeof seconds === "number" && seconds > 0 ? Math.min(seconds * 1000, MEMBERSHIP_TTL_MS) : undefined;
}

type Verdict = "allowed" | "denied" | "unknown";

/**
 * One instance per bot installation. No stale-while-error past the deadline, no bot-membership shortcut, no unbounded pagination.
 *
 * Evidence is asked for again from half its lifetime on, while it is still valid, so one slow or failed Slack call does
 * not hide every channel: the old answer serves until its own deadline and never a moment longer. Someone removed
 * from a private channel therefore keeps access for up to the grant lifetime (an hour by default). Callers that ask
 * while a check is in flight share it, and a check that got no answer is not repeated for a few seconds, so the
 * console's polling cannot turn one Slack hiccup into a burst that Slack then rate limits.
 */
export class SlackChannelAccess implements ChannelAccess {
  private cache = new Map<string, { until: number; refreshAt: number; allowed: boolean }>();
  private pending = new Map<string, Promise<boolean>>();
  private retryAt = new Map<string, number>();
  private team?: { until: number; id: string };
  private teamPending?: Promise<string | undefined>;
  private generation?: string;
  configuration(config: string): void {
    if (this.generation !== config) { this.cache.clear(); this.pending.clear(); this.retryAt.clear(); this.team = undefined; this.teamPending = undefined; this.generation = config; }
  }
  private readonly slack: MembershipSlack;
  private readonly now: () => number;
  private readonly ttl: () => number;
  /** `ttlMs` is read at every check, so a configuration reload takes effect without a new instance. */
  constructor(slack: MembershipSlack, now = Date.now, ttlMs: () => number = () => MEMBERSHIP_TTL_MS) { this.slack = slack; this.now = now; this.ttl = ttlMs; }
  lifetimeMs(): number { return this.ttl(); }
  validUntil(channelId: string, userId?: string): number | undefined { const until = this.cache.get(`${channelId}:${userId ?? ""}`)?.until; return until === undefined ? undefined : Date.now() + Math.max(0, until - this.now()); }
  async canRead(channelId: string, userId?: string): Promise<boolean> {
    // Cache keys include identity; workspace is isolated by the authenticated client instance.
    const key = `${channelId}:${userId ?? ""}`;
    const now = this.now();
    const hit = this.cache.get(key);
    const resting = now < (this.retryAt.get(key) ?? 0);
    if (hit && now < hit.until) {
      // Still inside its lifetime. Ask Slack again in the background once it is half spent; this answer stands meanwhile.
      if (now >= hit.refreshAt && !resting) void this.verify(key, channelId, userId);
      return hit.allowed;
    }
    if (resting) return false;
    return this.verify(key, channelId, userId);
  }

  /** One Slack round per key at a time. Never rejects. */
  private verify(key: string, channelId: string, userId: string | undefined): Promise<boolean> {
    const running = this.pending.get(key);
    if (running) return running;
    const started = this.now();
    const generation = this.generation;
    const run = this.ask(channelId, userId).then(({ verdict, retryMs }) => {
      if (generation !== this.generation) return false;
      const now = this.now();
      if (verdict === "unknown") {
        // No answer is neither a grant nor a refusal: evidence that is still valid stands until its own deadline.
        if (this.retryAt.size >= 10_000) this.retryAt.clear();
        this.retryAt.set(key, now + (retryMs ?? MEMBERSHIP_RETRY_MS));
        const hit = this.cache.get(key);
        return !!hit && now < hit.until && hit.allowed;
      }
      this.retryAt.delete(key);
      const allowed = verdict === "allowed";
      const ttl = this.ttl();
      const until = started + (allowed ? ttl : Math.min(ttl, MEMBERSHIP_DENIAL_TTL_MS));
      if (now >= until) { this.cache.delete(key); return false; }
      // Bounded memory; eviction only causes fresh verification.
      if (this.cache.size >= 10_000) this.cache.clear();
      // A refusal is not asked about again before it expires; a grant is, from half its lifetime.
      this.cache.set(key, { until, refreshAt: allowed ? started + ttl / 2 : until, allowed });
      return allowed;
    }).finally(() => { if (this.pending.get(key) === run) this.pending.delete(key); });
    this.pending.set(key, run);
    return run;
  }

  /** The bot's own workspace, asked once for every channel checked in the same minute. A failure is never remembered. */
  private workspace(): Promise<string | undefined> {
    const started = this.now();
    if (this.team && started < this.team.until) return Promise.resolve(this.team.id);
    if (this.teamPending) return this.teamPending;
    const generation = this.generation;
    const run = this.slack.auth.test().then(auth => {
      if (!auth.ok || !auth.team_id) return undefined;
      if (generation === this.generation) this.team = { until: started + this.ttl(), id: auth.team_id };
      return auth.team_id;
    }).finally(() => { if (this.teamPending === run) this.teamPending = undefined; });
    this.teamPending = run;
    return run;
  }

  private async ask(channelId: string, userId: string | undefined): Promise<{ verdict: Verdict; retryMs?: number }> {
    try {
      const team = await this.workspace();
      if (!team) return { verdict: "unknown" };
      const info = await this.slack.conversations.info({ channel: channelId });
      const channel = info.channel;
      if (!info.ok || channel?.id !== channelId || typeof channel.is_private !== "boolean"
        || channel.is_im || channel.is_mpim || channelId.startsWith("D")
        || (channel.context_team_id && channel.context_team_id !== team)) return { verdict: "denied" };
      if (!channel.is_private) return { verdict: "allowed" };
      if (!userId) return { verdict: "denied" };
      const person = await this.slack.users.info({ user: userId });
      if (!person.ok || person.user?.id !== userId || person.user.deleted || person.user.team_id !== team) return { verdict: "denied" };
      const cursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await this.slack.conversations.members({ channel: channelId, limit: 200, ...(cursor ? { cursor } : {}) });
        if (!page.ok || !Array.isArray(page.members)) return { verdict: "denied" };
        if (page.members.includes(userId)) return { verdict: "allowed" };
        cursor = page.response_metadata?.next_cursor?.trim() || undefined;
        if (cursor && (cursors.has(cursor) || cursors.size >= 1000)) return { verdict: "denied" };
        if (cursor) cursors.add(cursor);
      } while (cursor);
      return { verdict: "denied" };
    } catch (error) {
      // Missing scopes, unknown channels and other answers from Slack are refusals. Timeouts and rate limits disclose
      // nothing and never grant access; they are only asked about again a little later.
      if (slackRefused(error)) return { verdict: "denied" };
      const retryMs = retryAfterMs(error);
      return { verdict: "unknown", ...(retryMs ? { retryMs } : {}) };
    }
  }
}

/** Read identity is independent of the opt-in permission to send messages. */
export function mappedSlackUser(source: Console2Source, identity?: AccessIdentity): string | undefined {
  const email = identity?.email?.trim().toLowerCase();
  const users = source.config().webConsole?.companion?.users;
  return email && users && Object.hasOwn(users, email) ? users[email] : undefined;
}

/** Administration exposes configuration, not an exemption from private-channel membership. */
export function isConsoleOperator(source: Console2Source, identity?: AccessIdentity): boolean {
  const email = identity?.email?.trim().toLowerCase();
  return !!email && (source.config().webConsole?.operatorEmails ?? []).includes(email);
}

/** New snapshot per HTTP request / stream revalidation. Names configured without a Slack ID cannot be verified. */
const revisions = new WeakMap<object, string>();

/**
 * A fingerprint of the whole configuration, worked out once per configuration object. A reload replaces the object, which
 * is what invalidates a snapshot. Hashing it on every visibility check instead made one tree read cost a hash of the
 * entire configuration per task in the history, on the main thread.
 */
export function configRevision(config: object): string {
  let revision = revisions.get(config);
  if (revision === undefined) {
    revision = createHash("sha256").update(JSON.stringify(config)).digest("hex");
    revisions.set(config, revision);
  }
  return revision;
}

export async function authorizedSource(source: Console2Source, identity?: AccessIdentity): Promise<Console2Source> {
  const userId = mappedSlackUser(source, identity);
  const revision = () => configRevision(source.config());
  const initialRevision = revision();
  const access = source.channelAccess;
  access?.configuration?.(initialRevision);
  const started = Date.now();
  const ttl = access?.lifetimeMs?.() ?? MEMBERSHIP_TTL_MS;
  const visible = new Set<string>();
  let expiresAt = started + ttl;
  await Promise.all(listChannels(source).map(async channel => {
    if (channel.linkable && !channel.isDm && await access?.canRead(channel.id, userId)) {
      visible.add(channel.id);
      expiresAt = Math.min(expiresAt, access?.validUntil?.(channel.id, userId) ?? expiresAt);
    }
  }));
  // A mapping/config reload while Slack was in flight invalidates this snapshot.
  if (revision() !== initialRevision || mappedSlackUser(source, identity) !== userId || Date.now() - started >= ttl) visible.clear();
  // Asked once per channel and per task on every read, so it must stay cheap: see `configRevision`. The speaker's mapping
  // is compared directly as well, so a change to it denies at once however the configuration was changed.
  const valid = () => Date.now() < expiresAt && revision() === initialRevision && mappedSlackUser(source, identity) === userId;
  const permitted = (id: string) => valid() && visible.has(id);
  return { ...source, authorizationExpiresAt: expiresAt, authorizationValid: valid, visibleChannel: permitted, channels: () => source.channels().filter(c => permitted(c.id)),
    resolve: channel => permitted(channel.id) ? source.resolve(channel) : undefined,
    runtime: id => permitted(id) ? source.runtime(id) : undefined };
}
