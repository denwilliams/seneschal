import { createHash } from "node:crypto";
import type { SubagentProgress } from "../agent/subagent-tools.ts";
import { redactTaskUrls } from "../tasks/store.ts";

export const MAX_PROGRESS = 100;
export const PROGRESS_CHARS = 800;
export const ACTIVITY_INTERVAL_MS = 10_000;
export type ProgressIdentity = { stage: string; attempt: number; runKey: string; agent: string };
export type ProgressEntry = ProgressIdentity & { seq: number; id: string; at: number; text: string; important: boolean };
export type ProgressJournal = {
  sequence: number;
  entries: ProgressEntry[];
  activity?: ProgressIdentity & { at: number };
  /** Reserved BEFORE a Slack send. An uncertain send is not repeated after restart. */
  slack?: { claimed: number; sent: number; after: number; uncertain?: boolean };
}
export type ProgressHolder = { progress?: ProgressJournal };
export type ProgressObservation = { kind: "activity" } | { kind: "commentary"; text: string; id?: string };

/** Share priority between queue admission/eviction and durable Slack coalescing. */
function isImportantProgress(text: string): boolean {
  return /\b(blocked|blocker|fail(?:s|ed|ing|ures?)?|time-?outs?|tim(?:e[ds]?|ing)[ -]+out|error|passed|results?|fixed|repaired)\b/i.test(text);
}

/** Only completed public commentary enters this record. No prompts, reasoning, tool arguments or output. */
export function appendProgress(holder: ProgressHolder, identity: ProgressIdentity, observation: ProgressObservation, at: number): void {
  const journal = holder.progress ??= { sequence: 0, entries: [] };
  if (observation.kind === "activity") {
    if (journal.activity?.runKey !== identity.runKey || at - journal.activity.at >= ACTIVITY_INTERVAL_MS) journal.activity = { ...identity, at };
    return;
  }
  const text = redactTaskUrls(observation.text).replace(/[\u0000-\u0008\u000b-\u001f]/g, "").trim().slice(0, PROGRESS_CHARS);
  if (!text) return;
  const id = createHash("sha256").update(identity.runKey + ":" + (observation.id ?? text)).digest("hex").slice(0, 32);
  if (journal.entries.some((entry) => entry.id === id)) return;
  // Repeated narration is not new work. Keep the first observation within the recent window.
  if (journal.entries.slice(-5).some((entry) => entry.runKey === identity.runKey && entry.text === text)) return;
  const important = isImportantProgress(text);
  journal.entries.push({ ...identity, seq: ++journal.sequence, id, at, text, important });
  journal.entries = journal.entries.slice(-MAX_PROGRESS);
  journal.activity = { ...identity, at };
}

/** Bounded, serialized persistence; observers and delivery never propagate errors into a worker. */
export function progressRecorder(persist: (observation: ProgressObservation) => Promise<void>, warn: (error: unknown) => void) {
  let closed = false;
  let activityAt = 0;
  let running: Promise<void> | undefined;
  const pending: ProgressObservation[] = [];
  const important = (value: ProgressObservation) => value.kind === "commentary" && isImportantProgress(value.text);
  const start = () => {
    if (running || !pending.length) return;
    running = Promise.resolve().then(async () => {
      while (pending.length) {
        try { await persist(pending.shift()!); } catch (error) { try { warn(error); } catch { /* observers are never authority */ } }
      }
    }).finally(() => { running = undefined; start(); });
  };
  const enqueue = (observation: ProgressObservation) => {
    if (closed) return;
    if (pending.length >= MAX_PROGRESS) {
      if (!important(observation)) return;
      const ordinary = pending.findIndex((value) => !important(value));
      pending.splice(ordinary < 0 ? 0 : ordinary, 1);
    }
    pending.push(observation);
    start();
  };
  return {
    activity: () => { const now = Date.now(); if (now - activityAt >= ACTIVITY_INTERVAL_MS) { activityAt = now; enqueue({ kind: "activity" }); } },
    progress: (update: SubagentProgress) => { if (update.kind === "update") enqueue({ kind: "commentary", text: redactTaskUrls(update.text).slice(0, PROGRESS_CHARS), id: update.observationId }); },
    close: async () => { closed = true; while (running) await running; },
  };
}

/** Same bounded catch-up snapshot for web/native; callers already enforce project access. */
export function progressView(holder: ProgressHolder, direct: boolean) {
  const journal = holder.progress;
  if (!journal) return undefined;
  return {
    firstSequence: journal.entries[0]?.seq ?? journal.sequence + 1,
    lastSequence: journal.sequence,
    truncated: (journal.entries[0]?.seq ?? 1) > 1,
    ...(journal.activity ? { lastActivity: { stage: direct ? "Worker" : journal.activity.stage, attempt: journal.activity.attempt, at: new Date(journal.activity.at).toISOString() } } : {}),
    entries: journal.entries.slice(-MAX_PROGRESS).map((entry) => ({
      sequence: entry.seq, at: new Date(entry.at).toISOString(), stage: direct ? "Worker" : entry.stage, attempt: entry.attempt,
      ...(!direct ? { agent: entry.agent, text: entry.text } : {}), important: entry.important,
    })),
    ...(journal.slack && (journal.slack.uncertain || journal.slack.claimed > journal.slack.sent) ? { deliveryUncertain: true } : {}),
  };
}
