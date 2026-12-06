import { defineDoc, defineDocFamily, type Cursor } from "@earendil-works/pi-durable";

export const MAX_THREAD_TITLE = 120;
export type ThreadTitle = { text: string; source: "auto" | "explicit" | "manual"; revision: number };
export type TitleRecord = { text: string; source: "" | ThreadTitle["source"]; revision: number; checked: string };
export const emptyTitle = (): TitleRecord => ({ text: "", source: "", revision: 0, checked: "" });
/** Channel-local, session-scoped metadata: never inherited by a fork or changed by a reset. */
export const ThreadTitleFamily = defineDocFamily<TitleRecord, TitleRecord>({
  kind: "slack.thread-title", version: 1, scope: "session", checkpointWhen: () => false,
  family: true, initial: seed => ({ ...seed }),
});
export const TitleBackfillDoc = defineDoc<{ cursor: Cursor | null; done: boolean }>({
  kind: "slack.title-backfill", version: 1, scope: "session", checkpointWhen: () => false,
  initial: () => ({ cursor: null, done: false }),
});
/** Round-robin progress over route keys, so old/hidden threads cannot starve behind the newest 150. */
export const TitleSweepDoc = defineDoc<{ after: string }>({
  kind: "slack.title-sweep", version: 1, scope: "session", checkpointWhen: () => false,
  initial: () => ({ after: "" }),
});
export const titleThread = (key: string): boolean => !!key && key !== "main" && !/^(coordinator(?:-|$)|sub-|scheduled-|dream(?:-|$))/.test(key);

/** Strict single-line plain text. No markup, control/bidi characters or invisible-only names. */
export function validTitle(value: unknown): value is string {
  return typeof value === "string" && value === value.trim() && value.length > 0 && value.length <= MAX_THREAD_TITLE
    && /[\p{L}\p{N}]/u.test(value) && !/[<>\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
}

export function shortTitle(text: string): string | undefined {
  const clean = text.replace(/[<>\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim();
  const bounded = clean.length <= MAX_THREAD_TITLE ? clean : clean.slice(0, MAX_THREAD_TITLE - 1).replace(/\s+\S*$/, "") + "…";
  return validTitle(bounded) ? bounded : undefined;
}

/** Extractive, not an LLM: only the opening user's own words, never tools or assistant reasoning. */
export function openingTitle(text: string): string | undefined {
  // Real Slack inputs can include a one-time history preamble. Only the attributed live message belongs to this turn.
  const framed = [...text.matchAll(/(?:^|\r?\n\r?\n)<@[^>\r\n]+> says:\r?\n\r?\n/g)].at(-1);
  if (framed) text = text.slice(framed.index! + framed[0].length);
  text = text.trimStart();
  // FactoryPresence adds a multiline context paragraph INSIDE the live speaker frame.
  // Its state is JSON-stringified (newlines escaped), so the blank line separates the
  // complete internal paragraph from the person's words. Never stop at a ']' inside JSON.
  if (text.startsWith("[From the harness, not from the person:")) {
    const boundary = /\r?\n\r?\n/.exec(text);
    if (!boundary || !text.slice(0, boundary.index).endsWith("]")) return undefined;
    text = text.slice(boundary.index + boundary[0].length).trimStart();
  }
  // Unknown/incomplete wrappers are unsafe even inside a speaker frame: skipping only
  // their first line would expose the rest of an internal preamble as a title source.
  if (/^(?:\[|<|# Context|Scheduled)/i.test(text)) return undefined;
  const lines = text.slice(0, 4000).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  for (let line of lines.slice(0, 6)) {
    if (/^(?:>|```|~~~|\[|https?:\/\/)/.test(line)) continue;
    line = line.replace(/^#+\s+/, "").replace(/^(?:hi|hello|hey)[!,.:]?\s+/i, "")
      .replace(/^(?:please\s+)?(?:(?:can|could|would) you\s+)?(?:please\s+)?/i, "");
    const sentence = line.split(/[.!?](?:\s|$)/)[0]!.trim();
    if (/^(?:hi|hello|hey|thanks|thank you|ok|okay|yes|no|help|go ahead|do it|continue)[!.?]*$/i.test(sentence)) continue;
    if ((sentence.match(/[\p{L}\p{N}]+/gu) ?? []).length < 3) continue;
    // An 80-character phrase fits navigation, with word-boundary truncation.
    const phrase = sentence.length <= 80 ? sentence : sentence.slice(0, 79).replace(/\s+\S*$/, "") + "…";
    return shortTitle(phrase);
  }
  return undefined;
}
