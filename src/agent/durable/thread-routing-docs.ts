import { defineDoc, defineDocFamily, type ConversationId } from "@earendil-works/pi-durable";

export const isCoordinatorKey = (key: string): boolean => key === "coordinator" || key.startsWith("coordinator-");
export const CoordinatorDoc = defineDoc<{ key: string }>({
  kind: "slack.coordinator", version: 1, scope: "session", checkpointWhen: () => false,
  initial: () => ({ key: "coordinator" }),
});
export type PostRoute = { key: string; continued: boolean; requestId?: string };
export const PostRouteFamily = defineDocFamily<PostRoute, PostRoute>({
  kind: "slack.post-route", version: 1, scope: "session", checkpointWhen: () => false,
  family: true, initial: (seed) => ({ ...seed }),
});
/** Ordinary top-level response parts, immutable even when a later turn owns the coordinator. */
export type ReplyPost = { key: string; requestId: string; conversationId: ConversationId };
export const ReplyPostFamily = defineDocFamily<ReplyPost, ReplyPost>({
  kind: "slack.reply-post", version: 1, scope: "session", checkpointWhen: () => false,
  family: true, initial: (seed) => ({ ...seed }),
});
/** Input received under an answer is durable before waiting for its source to settle. */
export type ReplyInput = { requestId: string; messageJson: string; done: boolean };
export const ReplyInputFamily = defineDocFamily<ReplyInput, ReplyInput>({
  kind: "slack.reply-input", version: 1, scope: "session", checkpointWhen: () => false,
  family: true, initial: (seed) => ({ ...seed }),
});
export type TurnOrigin = { sourceTs: string; requestId: string; userId: string; boundary: number; threadTs: string };
export const TurnOriginFamily = defineDocFamily<TurnOrigin, TurnOrigin>({
  kind: "slack.turn-origin", version: 1, scope: "session", checkpointWhen: () => false,
  family: true, initial: (seed) => ({ ...seed }),
});
export const DestinationFamily = defineDocFamily<{ threadTs: string }, { threadTs: string }>({
  kind: "slack.destination", version: 1, scope: "session", checkpointWhen: () => false,
  family: true, initial: (seed) => ({ ...seed }),
});
export type ThreadTransition = {
  id: string; kind: "spawn" | "continue"; sourceKey: string; sourceTs: string; sourceRequestId: string;
  userId: string; boundary: number; forkAt: number; rootTs: string; rootAttempted: boolean; childKey: string;
  summary: string; prompt: string; state: "intended" | "ready";
};
export const ThreadTransitionFamily = defineDocFamily<ThreadTransition, ThreadTransition>({
  kind: "slack.thread-transition", version: 1, scope: "session", checkpointWhen: () => false,
  family: true, initial: (seed) => ({ ...seed }),
});
