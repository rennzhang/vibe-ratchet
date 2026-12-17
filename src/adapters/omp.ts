import type { Edit, HookEvent, Turn } from "../hooks/types.js";

export function extract(event: HookEvent): Turn {
  const messages: HookEvent[] = event.messages;
  const start = messages.findLastIndex(message => message.role === "user");
  if (start < 0) throw new Error("Cannot identify the current OMP prompt");
  const writes = new Map<string, string>();
  const edits: Edit[] = [];
  for (const message of messages.slice(start + 1)) {
    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const call of message.content) {
        if (call.type === "toolCall" && call.name === "write" && typeof call.arguments?.content === "string") {
          writes.set(call.id, call.arguments.content);
        }
      }
    }
    if (message.role !== "toolResult" || message.isError) continue;
    const details = message.details;
    if (!details || details.touchesNoFiles || details.xdev) continue;
    if (message.toolName === "write" && details.resolvedPath) {
      const after = writes.get(message.toolCallId);
      // OMP write reports the resolved path but omits the prior contents.
      edits.push({ path: details.resolvedPath, after, fullWrite: after !== undefined });
    }
    if (message.toolName === "edit") {
      for (const file of details.perFileResults ?? [details]) {
        if (file.path && file.op !== "delete" && !file.isError) {
          edits.push({
            path: file.path, added: file.op === "create", before: file.oldText,
            after: file.newText, diff: file.diff,
          });
        }
      }
    }
  }
  return { edits, id: messages.slice(start + 1).find(message => message.role === "toolResult")?.toolCallId };
}
