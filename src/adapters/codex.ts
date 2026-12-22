import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Edit, HookEvent, Turn } from "../hooks/types.js";
import { readTranscript } from "../hooks/transcript.js";
import { stateDirectory } from "../log.js";

// A host can inherit a project command from the main checkout while the
// linked worktree has no such hook. Either command may be the only one run.
export function claimStop(root: string, session: string, turn: string, retry: boolean) {
  const key = JSON.stringify([root, session, turn, retry, process.env.VIBE_RATCHET_VERIFICATION === "1"]);
  const name = createHash("sha256").update(key).digest("hex");
  const dir = path.join(stateDirectory(), "codex-stops");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new Error("Invalid Codex Stop directory");

  // Cover two 15-second hook timeouts. Keep only empty, short-lived markers.
  const cutoff = Date.now() - 30_000;
  for (const entry of readdirSync(dir)) {
    if (!/^[a-f0-9]{64}$/.test(entry)) continue;
    const file = path.join(dir, entry);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat?.isFile() && stat.mtimeMs < cutoff) rmSync(file, { force: true });
  }
  try {
    writeFileSync(path.join(dir, name), "", { flag: "wx", mode: 0o600 });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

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
