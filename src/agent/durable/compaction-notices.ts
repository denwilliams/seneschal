import { defineDoc, defineDocFamily, type ConversationId, type TaskId } from "@earendil-works/pi-durable";

/** Set only by a visible response's durable delivery intent, never a quiet session. */
export const CompactionAudienceDoc = defineDoc<{ visible: boolean; threadTs: string }>({
  kind: "slack.compaction-audience", version: 1, scope: "conversation", history: "latest", fork: "initial", checkpointWhen: () => false,
  initial: () => ({ visible: false, threadTs: "" }),
});
export const CompactionAttemptDoc = defineDoc<{ firstKept: number; taskId: number }>({
  kind: "slack.compaction-attempt", version: 1, scope: "conversation", history: "latest", fork: "initial", checkpointWhen: () => false,
  initial: () => ({ firstKept: 0, taskId: 0 }),
});
export type CompactionNotice = {
  taskId: TaskId; conversationId: ConversationId; threadTs: string;
  ts: string; intended: boolean; rendered: string; done: boolean;
};
export type CompactionNoticeState = "running" | "completed" | "failed" | "aborted" | "unchanged" | "unverified";
export const CompactionNoticeFamily = defineDocFamily<CompactionNotice, CompactionNotice>({
  kind: "slack.compaction-notice", version: 1, scope: "session", family: true, checkpointWhen: () => false,
  initial: seed => ({ ...seed }),
});
