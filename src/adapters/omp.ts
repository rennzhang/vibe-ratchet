import type { Edit, HookEvent, Turn } from "../hooks/types.js";

// Numbered OMP diffs use old positions for context/deletions and new positions for additions.
// Gaps are unchanged source lines. A blank separator can surround a scope heading.
function applyNumberedDiff(diff: string, before: string[]): string[] | undefined {
  const after: string[] = [];
  let cursor = 0;
  let changed = false;
  for (const row of diff.split(/\r?\n/)) {
    if (!row) continue;
    const match = /^([ +\-])([1-9]\d*)\|(.*)$/su.exec(row);
    if (!match) return;
    const [, sign, number, text] = match;
    const gap = Number(number) - 1 - (sign === "+" ? after.length : cursor);
    if (gap < 0 || gap > before.length - cursor) return;
    for (let i = 0; i < gap; i++) after.push(before[cursor++]);
    if (sign !== "+") {
      if (before[cursor] !== text) return;
      cursor++;
    }
    if (sign !== "-") after.push(text);
    if (sign !== " ") changed = true;
  }
  if (!changed) return;
  return after.concat(before.slice(cursor));
}

// Nested calls are emitted as tool_result events but omitted from Stop messages.
export function toolEdits(result: HookEvent, content?: string): Edit[] {
  const details = result.details;
  if (result.isError || !details || details.touchesNoFiles || details.xdev) return [];
  if (result.toolName === "write" && details.resolvedPath) {
    // OMP reports the destination but not the prior contents.
    const after = typeof content === "string" ? content : undefined;
    return [{ path: details.resolvedPath, after, fullWrite: after !== undefined }];
  }
  if (result.toolName !== "edit") return [];
  const edits: Edit[] = [];
  for (const file of details.perFileResults ?? [details]) {
    if (file.path && file.op !== "delete" && !file.isError) {
      const edit: Edit = {
        path: file.path, added: file.op === "create", before: file.oldText,
        after: file.newText, diff: file.diff,
      };
      const diff = file.diff;
      if (edit.after === undefined && typeof diff === "string" && /^[ +\-]\d+\|/.test(diff)) {
        edit.applyPatch = before => applyNumberedDiff(diff, before);
      }
      edits.push(edit);
    }
  }
  return edits;
}

export function extract(event: HookEvent, nested?: ReadonlyMap<string, Edit[]>): Turn {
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
    if (message.toolName === "eval") {
      const children = nested?.get(message.toolCallId);
      if (children) edits.push(...children);
    } else {
      edits.push(...toolEdits(message, writes.get(message.toolCallId)));
    }
  }
  return { edits, id: messages.slice(start + 1).find(message => message.role === "toolResult")?.toolCallId };
}
