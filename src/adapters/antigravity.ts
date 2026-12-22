import { lstatSync } from "node:fs";
import { basename, dirname, join } from "node:path";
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

type Replacement = { Target: string; Replacement: string };

// A complete batch must reproduce the on-disk file from the same Git baseline.
// Repeated targets or a partial receipt cannot establish who made the change.
function replay(replacements: Replacement[], before: string[]) {
  let text = before.join("\n");
  for (const change of replacements) {
    const target = change.Target.replace(/\r\n?/g, "\n");
    const index = text.indexOf(target);
    if (index < 0 || index !== text.lastIndexOf(target)) return;
    text = text.slice(0, index) + change.Replacement.replace(/\r\n?/g, "\n") + text.slice(index + target.length);
  }
  return text ? text.split("\n") : [];
}

// agy stores unabridged arguments next to its compact transcript. Only recover
// the same call, and never take a file path or a receipt from the second file.
function fullSteps(file: string) {
  const rows = new Map<number, HookEvent>();
  try {
    const full = join(dirname(file), "transcript_full.jsonl");
    if (!lstatSync(full, { throwIfNoEntry: false })?.isFile()) return rows;
    for (const row of readTranscript(full)) {
      if (rows.has(row.step_index)) return new Map<number, HookEvent>();
      rows.set(row.step_index, row);
    }
  } catch {
    // A missing or partially flushed companion leaves the compact call unverified.
    rows.clear();
  }
  return rows;
}

function recoverBatch(step: HookEvent, full: HookEvent | undefined, offset: number, file: string) {
  if (!step.created_at || full?.created_at !== step.created_at || full?.type !== step.type ||
      full?.status !== "DONE") return;
  const call = full.tool_calls?.[offset];
  if (call?.name !== "edit_file" || call.args?.Path !== file || !Array.isArray(call.args.Edits)) return;
  const compact = step.tool_calls[offset].args.Edits;
  const suffix = /\n<truncated (\d+) bytes>$/.exec(compact);
  if (!suffix?.index) return;
  const prefix = compact.slice(0, suffix.index);
  const text = JSON.stringify(call.args.Edits);
  if (text.startsWith(prefix) && Buffer.byteLength(text) - Buffer.byteLength(prefix) === Number(suffix[1])) {
    return call.args.Edits;
  }
}

function batch(changes: unknown, receipt: string): Partial<Edit> {
  if (typeof changes === "string") {
    try {
      changes = JSON.parse(changes);
    } catch {
      return { uncertain: true, evidenceGap: "truncated" };
    }
  }
  const match = /^Applied (\d+) edits? \((\d+) replacements?\) in /m.exec(receipt);
  if (!Array.isArray(changes) || !changes.length || !match ||
      Number(match[1]) !== changes.length || Number(match[2]) !== changes.length ||
      changes.some(item => typeof item?.Target !== "string" || !item.Target ||
        typeof item.Replacement !== "string" || item.ReplaceAll || item.AllowMultiple)) {
    return { uncertain: true, evidenceGap: "batch-unconfirmed" };
  }
  const replacements = changes;
  return { applyPatch: lines => replay(replacements, lines) };
}

function single(args: HookEvent, encoded: boolean, content: string): Partial<Edit> {
  if (!/^Made 1 replacement in /m.test(content)) return {};
  const target = stringArgument(args.Target, encoded);
  const replacement = stringArgument(args.Replacement, encoded);
  if (target === undefined || replacement === undefined) return { uncertain: true, evidenceGap: "truncated" };
  if (!target || /[\r\n]$/.test(target) !== /[\r\n]$/.test(replacement)) return {};
  const lines = (text: string) => text.split(/\r\n|\r|\n/).length;
  return {
    delta: lines(replacement) - lines(target),
    applyPatch: before => replay([{ Target: target, Replacement: replacement }], before),
  };
}

function collect(rows: HookEvent[], getFull: (index: number) => HookEvent | undefined, onlyPath?: string) {
  const steps = new Map<number, HookEvent>();
  for (const row of rows) {
    if (!Number.isSafeInteger(row.step_index) || steps.has(row.step_index)) {
      throw new Error("Ambiguous Antigravity step index");
    }
    steps.set(row.step_index, row);
  }

  const edits: Edit[] = [];
  for (const [index, step] of [...steps].sort(([a], [b]) => a - b)) {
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
      if (onlyPath && path !== onlyPath) continue;
      if (!path) throw new Error("Missing or truncated Antigravity edit path");
      const edit: Edit = { path };
      if (call.name === "edit_file") {
        const receipt = result.content ?? "";
        let changes = args.Edits;
        if (typeof changes === "string" && /\n<truncated \d+ bytes>$/.test(changes)) {
          changes = recoverBatch(step, getFull(index), offset, path) ?? changes;
        }
        Object.assign(edit, "Edits" in args ? batch(changes, receipt) : single(args, encoded, receipt));
      } else {
        const append = args.Append === true || args.Append === "true";
        const overwrite = args.Overwrite === true || args.Overwrite === "true";
        if (append) {
          edit.uncertain = true;
        } else {
          // write_file reports "Created file." even when overwriting an existing path.
          if (!overwrite && /^Created file(?:\.| file:\/\/[^\r\n]+)$/m.test(result.content ?? "")) {
            edit.added = true;
            edit.before = null;
          }
          edit.after = stringArgument(args.Content ?? args.CodeContent, encoded);
          if (edit.after !== undefined && !edit.added) edit.fullWrite = true;
        }
      }
      edits.push(edit);
    }
  }
  return edits;
}

export function extract(event: HookEvent): Turn {
  const rows = readTranscript(event.transcriptPath);
  const start = rows.findLastIndex(row => row.type === "USER_INPUT");
  if (start < 0) {
    // Subagent transcripts can start with a SYSTEM message and no USER_INPUT.
    // Keep failing closed when a CHECKPOINT suggests truncated history.
    if (rows[0]?.type === "SYSTEM_MESSAGE" && rows[0]?.source === "SYSTEM" &&
        !rows.some(row => row.type === "CHECKPOINT")) return { edits: [] };
    throw new Error("Cannot identify the current Antigravity prompt");
  }
  let full: Map<number, HookEvent> | undefined;
  function getFull(index: number) {
    if (basename(event.transcriptPath) !== "transcript.jsonl") return;
    full ??= fullSteps(event.transcriptPath);
    return full.get(index);
  }
  const edits = collect(rows.slice(start), getFull);
  if (start > 0) {
    for (const edit of edits) {
      if (edit.applyPatch) edit.priorPatches = () => collect(rows.slice(0, start), getFull, edit.path);
    }
  }
  return { edits, id: String(rows[start].step_index) };
}
