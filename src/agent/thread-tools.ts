import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";

export type ThreadToolInput = { requestId?: string; id: string; kind: "spawn" | "continue"; sourceKey: string; userId: string; summary: string; prompt: string };
export interface ThreadConversationService {
  transition(input: ThreadToolInput): Promise<{ rootTs: string }>;
  currentThreadTs(key: string): string | undefined;
}

export function createThreadTools(service: ThreadConversationService, sourceKey: string, currentUserId: () => string): ToolDefinition[] {
  return [
    defineTool({
      name: "spawn_thread", label: "Start separate thread",
      description: "Start separate work in a new Slack root and its own conversation, inheriting relevant source context. Give a short public task summary and a self-contained work prompt. The channel coordinator remains available. Never use this to duplicate a factory run or bypass its approval gates; use the factory tools for factory work.",
      parameters: Type.Object({ summary: Type.String({ minLength: 1, maxLength: 500 }), prompt: Type.String({ minLength: 1 }) }),
      execute: async (id, input) => {
        if (!input.summary.trim() || !input.prompt.trim()) throw new Error("A summary and work prompt are required");
        const result = await service.transition({ id, kind: "spawn", sourceKey, userId: currentUserId(), summary: input.summary.trim(), prompt: input.prompt.trim() });
        return { content: [{ type: "text", text: "Separate work started in its own thread. Do not perform that work again here." }], details: result };
      },
    }),
    defineTool({
      name: "continue_in_thread", label: "Continue beneath source post",
      description: "Move the remaining output of this coordinator discussion beneath its originating user channel post. Prior Slack messages stay where they are. Context and the current work are retained without running it again; unrelated channel posts use an independent coordinator. Only valid in a channel coordinator discussion, not an existing thread or a scheduled/subagent run.",
      parameters: Type.Object({}),
      execute: async (id) => {
        const result = await service.transition({ id, kind: "continue", sourceKey, userId: currentUserId(), summary: "", prompt: "" });
        return { content: [{ type: "text", text: "This discussion now continues beneath the originating user post. All further normal output goes there; do not restart the work." }], details: result };
      },
    }),
  ] as ToolDefinition[];
}
