import type { ProgressEntry, ProgressJournal } from "../workflows/progress.ts";

export interface ProgressDeliveryStore {
  changeWorkflowProgress?(kind: "factory" | "task", id: string, change: (journal: ProgressJournal) => void): Promise<void>;
}
const INTERVAL = 10_000;
const MIN_IMPORTANT_INTERVAL = 1_000;

/** Reserve before sending: unknown outcomes are never replayed. Known rate-limit rejections can safely retry.
 * Ordinary narration coalesces to the latest in each batch; results/blockers retain order. No lifetime quota.
 * Returns the next reconciliation delay, never dispatches work or changes execution state. */
export async function deliverWorkflowProgress(args: {
  store: ProgressDeliveryStore; kind: "factory" | "task"; id: string; now: number;
  post: (text: string) => Promise<unknown>;
  onMissing?: () => void;
}): Promise<number | undefined> {
  const mutate = args.store.changeWorkflowProgress?.bind(args.store);
  if (!mutate) return;
  let selected: ProgressEntry[] = [];
  let through = 0, before = 0, delay: number | undefined;
  await mutate(args.kind, args.id, (journal) => {
    const cursor = journal.slack ??= { claimed: 0, sent: 0, after: 0 };
    const pending = journal.entries.filter((entry) => entry.seq > cursor.claimed);
    if (!pending.length) return;
    if (args.now < cursor.after) { delay = cursor.after - args.now; return; }
    // Three bounded entries fit a Slack plain-text section even with attribution.
    let ordinary: ProgressEntry | undefined;
    for (const entry of pending) {
      if (entry.important) {
        if (selected.length === 2) break;
        selected.push(entry);
      } else ordinary = entry;
      through = entry.seq;
    }
    if (ordinary) selected.push(ordinary);
    selected.sort((a, b) => a.seq - b.seq);
    selected = selected.map((entry) => ({ ...entry })); // never retain durable transaction overlays
    before = cursor.claimed;
    if (cursor.claimed > cursor.sent) cursor.uncertain = true;
    cursor.claimed = through;
    cursor.after = args.now + INTERVAL;
    if (pending.some((entry) => entry.seq > through)) delay = INTERVAL;
  });
  if (!selected.length) return delay;
  const text = "Worker progress (recorded commentary, not a stage result):\n" + selected.map((entry) =>
    `${entry.stage.slice(0, 40)} · attempt ${entry.attempt} · ${entry.agent.slice(0, 40)} · ${new Date(entry.at).toISOString()}\n${entry.text}`
  ).join("\n\n");
  try {
    await args.post(text);
    await mutate(args.kind, args.id, (journal) => {
      if (journal.slack?.claimed === through) {
        journal.slack.sent = through;
        // Important updates arriving within the ordinary interval can be delivered sooner, not lost.
        if (journal.entries.some((entry) => entry.seq > through && entry.important)) {
          journal.slack.after = args.now + MIN_IMPORTANT_INTERVAL; delay = MIN_IMPORTANT_INTERVAL;
        }
      }
    });
  } catch (error) {
    const err = error as { retryAfter?: number; code?: string; data?: { retry_after?: number; error?: string } };
    const seconds = Number(err.retryAfter ?? err.data?.retry_after);
    const limited = Number.isFinite(seconds) && seconds > 0 || err.code === "slack_webapi_rate_limited_error" || err.data?.error === "ratelimited";
    const missing = err.data?.error === "message_not_found" || err.data?.error === "thread_not_found";
    await mutate(args.kind, args.id, (journal) => {
      if (journal.slack?.claimed !== through) return;
      if (limited || missing && args.onMissing) {
        journal.slack.claimed = before;
        delay = limited ? Math.max(30_000, Number.isFinite(seconds) ? seconds * 1000 : 0) : INTERVAL;
        journal.slack.after = args.now + delay;
      } else {
        // Network timeout / uncertain acceptance: retain in API, disclose uncertainty, do not duplicate in Slack.
        journal.slack.uncertain = true;
      }
    });
    if (missing) args.onMissing?.();
  }
  return delay;
}
