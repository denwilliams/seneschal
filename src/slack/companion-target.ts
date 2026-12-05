import { isCoordinatorKey } from "../agent/durable/thread-routing-docs.ts";
import { CompanionRefusal } from "../console2/source.ts";

export interface CompanionTargetStore {
  coordinatorKey(): Promise<string>;
  hasThread(threadKey: string): Promise<boolean>;
  threadDestination(threadKey: string): Promise<string>;
}

/**
 * Where in Slack a companion app message for `threadKey` goes. `main` and the current coordinator are a channel-root
 * message. Any other conversation must already exist and have a Slack thread a person could reply in: the app never
 * creates a thread, and scheduled runs, subagent runs and dreams take no replies.
 */
export async function companionTarget(store: CompanionTargetStore, threadKey: string): Promise<{ key: string; threadTs: string }> {
  const front = await store.coordinatorKey();
  if (threadKey === "main" || threadKey === front) return { key: front, threadTs: "" };
  if (isCoordinatorKey(threadKey)) throw new CompanionRefusal(409, "That conversation has been replaced. Send to the main conversation instead.");
  if (!(await store.hasThread(threadKey))) throw new CompanionRefusal(404, "No such conversation.");
  const threadTs = await store.threadDestination(threadKey);
  if (!/^\d+\.\d+$/.test(threadTs)) throw new CompanionRefusal(409, "That conversation cannot take messages.");
  return { key: threadKey, threadTs };
}
