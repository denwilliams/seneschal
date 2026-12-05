import type { WebClient } from "@slack/web-api";
import type { DurableChannelStore } from "../agent/durable/channel-store.ts";
import type { ThreadTransition } from "../agent/durable/thread-routing-docs.ts";
import { digest } from "../agent/durable/identity.ts";
import { findReply, REPLY_EVENT_TYPE } from "./delivery.ts";

export const spawnedRequestId = (id: string): string => `spawn:${id}`;

const creatingRoots = new WeakMap<DurableChannelStore, Map<string, Promise<void>>>();

/** One external send per receipt even if equivalent calls arrive concurrently in this process. */
export function ensureThreadRoot(store: DurableChannelStore, client: Pick<WebClient, "chat" | "conversations">, channel: string, record: ThreadTransition): Promise<void> {
  let pending = creatingRoots.get(store);
  if (!pending) { pending = new Map(); creatingRoots.set(store, pending); }
  const existing = pending.get(record.id);
  if (existing) return existing;
  const operation = reconcileThreadRoot(store, client, channel, record).finally(() => pending!.delete(record.id));
  pending.set(record.id, operation);
  return operation;
}

/** Reconcile the external effect before making any conversation or worker active. */
async function reconcileThreadRoot(store: DurableChannelStore, client: Pick<WebClient, "chat" | "conversations">, channel: string, record: ThreadTransition): Promise<void> {
  record = (await store.threadTransition(record.id)) ?? record;
  if (record.rootTs) return;
  const requestId = `thread-root:${record.id}`;
  // Fail closed on missing history access or truncated pagination. An uncertain send is never blindly retried.
  let rootTs = record.rootAttempted ? await findReply(client, channel, "", requestId, 0, true) : undefined;
  if (!rootTs) {
    await store.recordRootAttempt(record.id);
    const hash = digest(requestId);
    const clientMsgId = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
    const sent = await client.chat.postMessage({
      channel, text: record.summary,
      ...({ client_msg_id: clientMsgId } as {}),
      metadata: { event_type: REPLY_EVENT_TYPE, event_payload: { request_id: requestId, part: 0 } },
      unfurl_links: false, unfurl_media: false,
    });
    rootTs = sent.ts;
    if (!rootTs) throw new Error("Slack did not confirm the thread root");
  }
  await store.recordThreadRoot(record.id, rootTs);
}
