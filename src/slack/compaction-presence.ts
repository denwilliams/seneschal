import type { WebClient } from "@slack/web-api";
import type { DurableChannelStore } from "../agent/durable/channel-store.ts";
import type { CompactionNoticeState } from "../agent/durable/compaction-notices.ts";
import { findReply, REPLY_EVENT_TYPE } from "./delivery.ts";
import { logger } from "../util/log.ts";

type Store = Pick<DurableChannelStore, "compactionNotices" | "compactionNoticeState" | "recordCompactionNotice">;
const textFor: Record<CompactionNoticeState, string> = {
  running: "⏳ Summarising earlier conversation…",
  completed: "✅ Conversation compacted.",
  failed: "⚠️ Conversation compaction failed.",
  aborted: "⚠️ Conversation compaction stopped.",
  unchanged: "ℹ️ Compaction finished without changing context.",
  unverified: "⚠️ Compaction outcome could not be verified.",
};

/** Independent of response streaming and its lossy event adapter. Durable task IDs own notice identities. */
export class CompactionPresence {
  private readonly channels = new Map<string, { store: Store; chain: Promise<void>; busy: boolean }>();
  private readonly client: Pick<WebClient, "chat" | "conversations">;
  constructor(client: Pick<WebClient, "chat" | "conversations">) { this.client = client; }

  watch(channel: string, store: Store): () => Promise<void> {
    const state = { store, chain: Promise.resolve(), busy: false };
    this.channels.set(channel, state);
    const timer = setInterval(() => { void this.sync(channel); }, 1000);
    timer.unref();
    void this.sync(channel);
    return async () => {
      clearInterval(timer);
      if (this.channels.get(channel) === state) this.channels.delete(channel);
      await state.chain;
    };
  }

  sync(channel: string): Promise<void> {
    const state = this.channels.get(channel);
    if (!state) return Promise.resolve();
    if (state.busy) return state.chain;
    state.busy = true;
    // Notification and polling may race, but a send/update never overtakes another for this store.
    state.chain = state.chain.then(async () => {
      for (const notice of await state.store.compactionNotices()) {
        try {
          const requestId = `compaction:${notice.conversationId}:${notice.taskId}`;
          let ts = notice.ts;
          if (!ts && notice.intended) ts = await findReply(this.client, channel, notice.threadTs, requestId, 0, true) ?? "";
          if (!ts) {
            await state.store.recordCompactionNotice(notice.taskId, { intended: true });
            const sent = await this.client.chat.postMessage({
              channel, ...(notice.threadTs ? { thread_ts: notice.threadTs } : {}), text: textFor.running,
              metadata: { event_type: REPLY_EVENT_TYPE, event_payload: { request_id: requestId, part: 0 } },
              unfurl_links: false, unfurl_media: false,
            });
            if (!sent.ts) throw new Error("Slack returned no notice timestamp");
            ts = sent.ts;
          }
          if (ts !== notice.ts) await state.store.recordCompactionNotice(notice.taskId, { ts });
          const outcome = await state.store.compactionNoticeState(notice);
          const text = textFor[outcome];
          if (notice.rendered !== text) {
            await this.client.chat.update({ channel, ts, text });
            await state.store.recordCompactionNotice(notice.taskId, { rendered: text, done: outcome !== "running" });
          }
        } catch (error) {
          // Keep intent and retry/reconcile later. No error here can fail a generation or claim success.
          logger.warn(`compaction notice in ${channel} failed: ${error}`);
        }
      }
    }).catch(error => { logger.warn(`compaction presence in ${channel} failed: ${error}`); }).finally(() => { state.busy = false; });
    return state.chain;
  }
}
