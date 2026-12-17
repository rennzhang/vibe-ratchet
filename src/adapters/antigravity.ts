import type { Edit, HookEvent, Turn } from "../hooks/types.js";
import { readTranscript } from "../hooks/transcript.js";

export function stop(event: HookEvent) {
  if (event.hookEventName !== "Stop" || !event.fullyIdle || event.terminationReason !== "NO_TOOL_CALL") return;
  return { decision: "continue", retry: Boolean(event.continuationActive || event.executionNum > 0) };
}

// The compact transcript JSON-encodes each argument. The full transcript
// uses native types. A truncated argument cannot serve as a snapshot.
function stringArgument(value: unknown, encoded: boolean): string | undefined {
  if (typeof value !== "string") return undefined;
  if (!encoded) return value;
  try {
    const parsed = JSON.parse(value);
    if (typeof parsed === "string") return parsed;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function editDelta(args: HookEvent, encoded: boolean, content: string): number | undefined {
  if (!/^Made 1 replacement in /m.test(content)) return;
  const target = stringArgument(args.Target, encoded);
  const replacement = stringArgument(args.Replacement, encoded);
  if (!target || !replacement || /[\r\n]$/.test(target) !== /[\r\n]$/.test(replacement)) return;
  const lines = (text: string) => text.split(/\r\n|\r|\n/).length;
  return lines(replacement) - lines(target);
}

export function extract(event: HookEvent): Turn {
  const rows = readTranscript(event.transcriptPath);
  const start = rows.findLastIndex(row => row.type === "USER_INPUT");
  if (start < 0) throw new Error("Cannot identify the current Antigravity prompt");
  const steps = new Map<number, HookEvent>();
  for (const row of rows.slice(start)) {
    if (!Number.isSafeInteger(row.step_index) || steps.has(row.step_index)) {
      throw new Error("Ambiguous Antigravity step index");
    }
    steps.set(row.step_index, row);
  }

  const edits: Edit[] = [];
  for (const [index, step] of steps) {
    if (step.type !== "PLANNER_RESPONSE" || step.status !== "DONE" || !Array.isArray(step.tool_calls)) continue;
    for (const [offset, call] of step.tool_calls.entries()) {
      if (!["write_file", "edit_file", "write_to_file"].includes(call.name)) continue;
      // Results occupy consecutive step indexes in the original batch order,
      // including non-edit calls. Physical JSONL line order may differ.
      const result = steps.get(index + offset + 1);
      const type = call.name === "write_to_file" ? "CODE_ACTION" : "GENERIC";
      if (result?.type !== type || result.status !== "DONE") continue;
      const args = call.args;
      const pathArg = args?.Path ?? args?.TargetFile;
      const encoded = typeof pathArg === "string" && pathArg.startsWith('"');
      const path = stringArgument(pathArg, encoded);
      if (!path) throw new Error("Missing or truncated Antigravity edit path");
      const edit: Edit = { path };
      if (call.name === "edit_file") {
        const delta = editDelta(args, encoded, result.content ?? "");
        if (delta !== undefined) edit.delta = delta;
      } else {
        if (/^Created file(?:\.| file:\/\/[^\r\n]+)$/m.test(result.content ?? "")) {
          edit.added = true;
          edit.before = null;
        }
        edit.after = stringArgument(args.Content ?? args.CodeContent, encoded);
      }
      edits.push(edit);
    }
  }
  return { edits, id: String(rows[start].step_index) };
}
