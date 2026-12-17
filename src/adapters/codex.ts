import type { Edit, HookEvent, Turn } from "../hooks/types.js";
import { readTranscript } from "../hooks/transcript.js";

export function stop(event: HookEvent) {
  if (event.hook_event_name && event.hook_event_name !== "Stop") return;
  return { decision: "block", retry: event.stop_hook_active !== false };
}

export function extract(event: HookEvent): Turn {
  if (!event.turn_id) throw new Error("Codex Stop has no turn ID");
  const edits: Edit[] = [];
  for (const row of readTranscript(event.transcript_path)) {
    const data = row.payload;
    if (row.type !== "event_msg" || data?.type !== "item_completed" || data.turn_id !== event.turn_id) continue;
    if (data.thread_id && event.session_id && data.thread_id !== event.session_id) continue;
    const item = data.item;
    if (item?.type !== "FileChange" || item.status !== "completed") continue;

    for (const [path, change] of Object.entries<HookEvent>(item.changes)) {
      if (change.type === "add") {
        edits.push({ path, before: null, added: true, after: change.content });
      } else if (change.type === "update") {
        edits.push({ path: change.move_path || path, diff: change.unified_diff });
      }
    }
  }
  return { edits, id: event.turn_id };
}
