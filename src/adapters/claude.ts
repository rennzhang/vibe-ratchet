import type { Edit, HookEvent, Turn } from "../hooks/types.js";
import { readTranscript } from "../hooks/transcript.js";

export function stop(event: HookEvent) {
  if (event.hook_event_name && event.hook_event_name !== "Stop") return;
  return { decision: "block", retry: event.stop_hook_active !== false };
}

function userPrompt(row: HookEvent): boolean {
  if (row.type !== "user" || row.isMeta || row.isCompactSummary) return false;
  const content = row.message?.content;
  return typeof content === "string" ||
    (Array.isArray(content) && !content.some(part => part.type === "tool_result"));
}

function successfulEdit(tool: HookEvent, result: HookEvent): Edit {
  const input = tool.input;
  const path = input.file_path;
  if (result.userModified || (result.filePath && result.filePath !== path)) return { path, uncertain: true };
  const edit: Edit = { path };
  if (typeof result.originalFile === "string") edit.before = result.originalFile;
  // Claude can omit the original content while retaining the actual patch.
  const patch = result.structuredPatch;
  if (edit.before === undefined && Array.isArray(patch) && patch.length &&
      patch.every(hunk => Number.isSafeInteger(hunk.oldLines) && Number.isSafeInteger(hunk.newLines))) {
    edit.delta = patch.reduce((sum, hunk) => sum + hunk.newLines - hunk.oldLines, 0);
  }
  if (tool.name === "Write") {
    if (result.type === "create") {
      edit.added = true;
      edit.before = null;
    }
    edit.after = result.content ?? input.content;
  } else if (tool.name === "Edit" && edit.before && input.old_string && typeof input.new_string === "string") {
    const replace = () => input.new_string;
    edit.after = input.replace_all
      ? edit.before.replaceAll(input.old_string, replace)
      : edit.before.replace(input.old_string, replace);
  }
  return edit;
}

export function extract(event: HookEvent): Turn {
  const rows = readTranscript(event.transcript_path).filter(row =>
    !row.isSidechain && (!event.session_id || !row.sessionId || row.sessionId === event.session_id));
  // Tool results also use the user role. Compaction summaries continue the same task.
  const start = rows.findLastIndex(userPrompt);
  if (start < 0) throw new Error("Cannot identify the current Claude Code prompt");
  let firstTool: string | undefined;
  const pending = new Map<string, HookEvent>();
  const edits: Edit[] = [];
  for (const row of rows.slice(start + 1)) {
    const content = row.message?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (row.type === "assistant" && part.type === "tool_use" && part.id &&
          ["Write", "Edit", "MultiEdit"].includes(part.name) && typeof part.input?.file_path === "string") {
        firstTool ??= part.id;
        pending.set(part.id, part);
      }
      if (row.type !== "user" || part.type !== "tool_result") continue;
      const tool = pending.get(part.tool_use_id);
      if (!tool) continue;
      pending.delete(part.tool_use_id);
      if (!part.is_error) edits.push(successfulEdit(tool, row.toolUseResult ?? {}));
    }
  }
  return { edits, id: rows[start].uuid ?? firstTool };
}
