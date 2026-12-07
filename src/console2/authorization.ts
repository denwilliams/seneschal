import { createHash } from "node:crypto";
import type { AccessIdentity } from "../console/cloudflare-access.ts";
import type { Console2Source } from "./source.ts";
import { listChannels } from "./data.ts";

/** Positive evidence is never used after this deadline, including during Slack outages. */
export const MEMBERSHIP_TTL_MS = 60_000;
export interface ChannelAccess {
  /** Authenticated bot installation, not a client-supplied team/user/channel claim. */
  canRead(channelId: string, userId?: string): Promise<boolean>;
  configuration?(config: string): void;
  validUntil?(channelId: string, userId?: string): number | undefined;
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

/** One instance per bot installation. No stale-while-error, no bot-membership shortcut, no unbounded pagination. */
export class SlackChannelAccess implements ChannelAccess {
  private cache = new Map<string, { until: number; allowed: boolean }>();
  private generation?: string;
  configuration(config: string): void {
    if (this.generation !== config) { this.cache.clear(); this.generation = config; }
  }
  private readonly slack: MembershipSlack;
  private readonly now: () => number;
  constructor(slack: MembershipSlack, now = Date.now) { this.slack = slack; this.now = now; }
  validUntil(channelId: string, userId?: string): number | undefined { const until = this.cache.get(`${channelId}:${userId ?? ""}`)?.until; return until === undefined ? undefined : Date.now() + Math.max(0, until - this.now()); }
  async canRead(channelId: string, userId?: string): Promise<boolean> {
    // Cache keys include identity; workspace is isolated by the authenticated client instance.
    const key = `${channelId}:${userId ?? ""}`;
    const hit = this.cache.get(key);
    if (hit && this.now() < hit.until) return hit.allowed;
    const started = this.now();
    const generation = this.generation;
    let allowed = false;
    try {
      const auth = await this.slack.auth.test();
      if (!auth.ok || !auth.team_id) return false;
      const info = await this.slack.conversations.info({ channel: channelId });
      const channel = info.channel;
      if (!info.ok || channel?.id !== channelId || typeof channel.is_private !== "boolean"
        || channel.is_im || channel.is_mpim || channelId.startsWith("D")
        || (channel.context_team_id && channel.context_team_id !== auth.team_id)) return false;
      if (!channel.is_private) allowed = true;
      else if (userId) {
        const person = await this.slack.users.info({ user: userId });
        if (!person.ok || person.user?.id !== userId || person.user.deleted || person.user.team_id !== auth.team_id) return false;
        const cursors = new Set<string>();
        let cursor: string | undefined;
        do {
          const page = await this.slack.conversations.members({ channel: channelId, limit: 200, ...(cursor ? { cursor } : {}) });
          if (!page.ok || !Array.isArray(page.members)) return false;
          if (page.members.includes(userId)) { allowed = true; break; }
          cursor = page.response_metadata?.next_cursor?.trim() || undefined;
          if (cursor && (cursors.has(cursor) || cursors.size >= 1000)) return false;
          if (cursor) cursors.add(cursor);
        } while (cursor);
      }
    } catch { return false; } // Missing scopes, timeouts and API failures disclose nothing and never grant access.
    const until = started + MEMBERSHIP_TTL_MS;
    if (this.now() >= until || generation !== this.generation) return false;
    // Bounded memory; eviction only causes fresh verification.
    if (this.cache.size >= 10_000) this.cache.clear();
    this.cache.set(key, { until, allowed });
    return allowed;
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
export async function authorizedSource(source: Console2Source, identity?: AccessIdentity): Promise<Console2Source> {
  const userId = mappedSlackUser(source, identity);
  const revision = () => createHash("sha256").update(JSON.stringify(source.config())).digest("hex");
  const initialRevision = revision();
  const access = source.channelAccess;
  access?.configuration?.(initialRevision);
  const started = Date.now();
  const visible = new Set<string>();
  let expiresAt = started + MEMBERSHIP_TTL_MS;
  await Promise.all(listChannels(source).map(async channel => {
    if (channel.linkable && !channel.isDm && await access?.canRead(channel.id, userId)) {
      visible.add(channel.id);
      expiresAt = Math.min(expiresAt, access?.validUntil?.(channel.id, userId) ?? expiresAt);
    }
  }));
  // A mapping/config reload while Slack was in flight invalidates this snapshot.
  if (revision() !== initialRevision || mappedSlackUser(source, identity) !== userId || Date.now() - started >= MEMBERSHIP_TTL_MS) visible.clear();
  const valid = () => Date.now() < expiresAt && revision() === initialRevision;
  const permitted = (id: string) => valid() && visible.has(id);
  return { ...source, authorizationExpiresAt: expiresAt, authorizationValid: valid, visibleChannel: permitted, channels: () => source.channels().filter(c => permitted(c.id)),
    resolve: channel => permitted(channel.id) ? source.resolve(channel) : undefined,
    runtime: id => permitted(id) ? source.runtime(id) : undefined };
}
