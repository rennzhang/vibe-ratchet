import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { lineCount, lineRatchet, resolveRepoRoot, selectedFiles, type RatchetViolation } from "../index.js";
import * as codex from "../adapters/codex.js";
import * as claude from "../adapters/claude.js";
import * as antigravity from "../adapters/antigravity.js";
import { agentStage, type Agent } from "../setup/agents.js";
import { gitRead, treeFiles } from "../git-diff.js";
import { compareFingerprint, fingerprint } from "./fingerprint.js";
import { feedback } from "./feedback.js";
import { readEvents, record, sessionKey, type Observation } from "../log.js";
import type { Edit, HookEvent, Turn } from "./types.js";

function groupEdits(edits: Edit[], cwd: string, root: string) {
  const groups = new Map<string, Edit[]>();
  for (const edit of edits) {
    const file = path.resolve(cwd, edit.path);
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
    const relative = path.relative(root, realpathSync(file));
    if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) continue;
    const key = relative.split(path.sep).join("/");
    const history = groups.get(key) ?? [];
    history.push(edit);
    groups.set(key, history);
  }
  return groups;
}

function growth(edit: Edit): number | undefined {
  if (edit.delta !== undefined) return edit.delta;
  if (edit.diff && /^@@ /m.test(edit.diff)) {
    const body = edit.diff.slice(edit.diff.indexOf("@@ "));
    return (body.match(/^\+/gm)?.length ?? 0) - (body.match(/^-/gm)?.length ?? 0);
  }
  return undefined;
}

function matchesDeltas(before: number, history: Edit[], current: number): boolean {
  let expected = before;
  for (const edit of history) {
    const delta = growth(edit);
    if (delta === undefined) return false;
    expected += delta;
  }
  return expected === current;
}

// Check the final snapshot or account for patches since the last known snapshot.
function matchesHistory(history: Edit[], currentLines: number, file: string, current?: string): boolean {
  const snapshot = history.findLastIndex(edit => edit.after !== undefined);
  if (snapshot < 0) return true;
  const content = history[snapshot].after!;
  if (snapshot === history.length - 1) return (current ?? readFileSync(file, "utf8")) === content;
  return matchesDeltas(lineCount(content), history.slice(snapshot + 1), currentLines);
}

function sourceLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split(/\r\n|\n|\r/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

// Only replay when the host omitted snapshots. Require the whole series to explain the working file.
function verifiedHistory(root: string, baseline: string, file: string, edits: Edit[], current?: string): Edit[] {
  if (!edits.some(edit => edit.applyPatch)) return edits;
  const uncertain = [{ path: file, uncertain: true }];
  if (edits.some(edit => edit.uncertain)) return uncertain;
  const blob = treeFiles(root, baseline, [file]).get(file);
  if (!blob && !edits[0].added && !edits[0].fullWrite) return uncertain;
  const before = blob ? gitRead(root, ["cat-file", "blob", blob]) : "";
  let lines = sourceLines(before);
  for (const edit of edits) {
    if (typeof edit.before === "string" && sourceLines(edit.before).join("\n") !== lines.join("\n")) return uncertain;
    if (edit.applyPatch) {
      const next = edit.applyPatch(lines);
      if (!next) return uncertain;
      lines = next;
    } else if (edit.after !== undefined && (edit.before !== undefined || (!blob && edit === edits[0]))) {
      lines = sourceLines(edit.after);
    } else {
      return uncertain;
    }
  }
  const after = current ?? readFileSync(path.join(root, file), "utf8");
  const actual = sourceLines(after);
  if (lines.length !== actual.length || lines.some((line, index) => line !== actual[index])) return uncertain;
  return [{ path: file, before, after }];
}

function attributable(v: RatchetViolation, history: Edit[], root: string): boolean {
  if (history.some(edit => edit.uncertain)) return false;
  const first = history[0];
  if (!matchesHistory(history, v.lines, path.join(root, v.path))) return false;
  for (let i = 1; i < history.length; i++) {
    const previous = history[i - 1].after;
    if (previous !== undefined && history[i].before !== undefined && previous !== history[i].before) return false;
  }
  if (typeof first.before === "string") return lineCount(first.before) <= v.allowed_lines;
  if (v.baseline_lines === null) return first.added === true || first.fullWrite === true;
  return matchesDeltas(v.baseline_lines, history, v.lines);
}

function requestFingerprint(root: string, file: RatchetViolation, history: Edit[], repairId: string) {
  try {
    // A final native snapshot has already been checked against the working tree.
    let content = history.at(-1)?.after;
    if (content === undefined) {
      const target = path.join(root, file.path);
      if (!lstatSync(target).isFile() || realpathSync(target) !== target) return;
      content = readFileSync(target, "utf8");
    }
    if (lineCount(content) !== file.lines) return;
    return fingerprint(content, repairId);
  } catch {
    // Losing optional comparison evidence must not suppress the repair request.
    return undefined;
  }
}

type Source = {
  agent: string;
  session?: string;
  turn?: string;
  started: number;
  scope: "global" | "project";
};

function previousRequest(root: string, source: Source) {
  if (!source.turn || !source.session || process.env.VIBE_RATCHET_LOG === "0") return;
  const verification = process.env.VIBE_RATCHET_VERIFICATION === "1";
  // A continuation can cross midnight. Never pair by session or time alone.
  for (const event of readEvents(root, 2)) {
    if (event.stage !== "stop" || event.agent !== source.agent || event.scope !== source.scope ||
        event.session !== source.session || event.turn !== source.turn || event.verification !== verification) continue;
    if (event.outcome === "repair-requested" && event.repairId) return event;
    return;
  }
}

type Recheck = {
  outcome: "unknown" | "unresolved" | "fixed";
  repairId?: string;
  observations?: Observation[];
  reason?: string;
};

// Only paths independently resolved from native edits are eligible for file reads.
function recheck(root: string, source: Source, groups: Map<string, Edit[]>, violations: RatchetViolation[], baseline?: string): Recheck {
  try {
    const request = previousRequest(root, source);
    if (!request) return { outcome: "unknown", reason: "no-matching-request" };
    const { repairId } = request;
    const observations: Observation[] = [];
    let incomplete = false;
    let overBudget = false;
    for (const file of request.files.filter(item => item.requested)) {
      const item: Observation = { path: file.path, before: file.lines, allowed: file.allowed };
      observations.push(item);
      const edits = groups.get(file.path);
      if (!baseline || !edits || edits.some(edit => edit.uncertain)) {
        incomplete = true;
        continue;
      }
      const target = path.join(root, file.path);
      const content = readFileSync(target, "utf8");
      const history = verifiedHistory(root, baseline, file.path, edits, content);
      const lines = lineCount(content);
      item.after = lines;
      if (lines > file.allowed) overBudget = true;
      const verified = history.some(edit => edit.after !== undefined)
        ? matchesHistory(history, lines, target, content)
        : matchesDeltas(file.baseline ?? 0, history, lines);
      if (!verified) incomplete = true;
      if (verified && lines <= file.allowed && repairId) {
        Object.assign(item, compareFingerprint(file, content, repairId));
      }
    }
    const details = { repairId, observations };
    if (overBudget) return { ...details, outcome: "unresolved", reason: "over-budget" };
    if (incomplete || !observations.length || observations.length !== request.requested) {
      return { ...details, outcome: "unknown", reason: "incomplete-evidence" };
    }
    if (violations.length) return { ...details, outcome: "unresolved", reason: "new-violation" };
    return { ...details, outcome: "fixed" };
  } catch {
    return { outcome: "unknown", reason: "evidence-unavailable" };
  }
}

export function review(edits: Edit[], cwd: string, retry: boolean, source?: Source): string | undefined {
  const context = { stage: "stop" as const, retry };
  if (!edits.length && !retry) {
    if (source) record(cwd, { ...source, ...context, outcome: "no-edits",
      reason: "no-native-edits", changed: 0 });
    return;
  }
  const root = resolveRepoRoot(cwd);
  const groups = groupEdits(edits, cwd, root);
  if (!groups.size) {
    if (source) {
      const result = retry ? recheck(root, source, groups, []) : { outcome: "no-edits" as const, reason: "no-regular-paths" };
      record(root, { ...source, ...context, ...result, changed: 0 }, true);
    }
    return;
  }
  const scope = selectedFiles([...groups.keys()], root);
  const { violations, warnings, mode, modeSource } = lineRatchet(scope, root, { userDefaults: true });
  const eligible = retry ? [] : violations.filter(v => {
    const history = verifiedHistory(root, scope.baseline, v.path, groups.get(v.path)!);
    groups.set(v.path, history);
    return attributable(v, history, root);
  });
  if (source) {
    const check = { ...source, ...context, mode, modeSource, changed: scope.changes.length, violations, warnings };
    if (retry) {
      record(root, { ...check, ...recheck(root, source, groups, violations, scope.baseline) }, true);
    } else if (eligible.length) {
      const repairId = randomUUID();
      record(root, {
        ...check, outcome: "repair-requested", requested: eligible, repairId,
        fingerprint: file => requestFingerprint(root, file, groups.get(file.path)!, repairId),
      }, true);
    } else {
      const outcome = violations.length ? "uncertain" : warnings.length ? "warn" : "pass";
      record(root, { ...check, outcome, reason: violations.length ? "ownership-unclear" : undefined }, true);
    }
  }
  if (eligible.length !== violations.length) {
    const remaining = violations.filter(v => !eligible.includes(v));
    console.error("Vibe Ratchet: " + (retry ? "still over limit" : "ownership unclear") + ": " +
      remaining.map(v => JSON.stringify(v.path) + " (" + v.lines + "/" + v.allowed_lines + ")").join(", "));
  }
  for (const item of warnings) {
    console.error("Vibe Ratchet: " + JSON.stringify(item.path) + " grew from " + item.baseline_lines +
      " to " + item.lines + " lines. Consider a separate refactor.");
  }
  if (eligible.length) return feedback(eligible, mode);
}

const adapters = { codex, claude, antigravity };

export function checkStop(agent: Agent, cwd: string, session: unknown, retry: boolean, extract: () => Turn, global = false) {
  const started = performance.now();
  if (global) {
    let root: string;
    try {
      root = resolveRepoRoot(cwd);
    } catch {
      // User-level hooks also receive Stops outside Git repositories.
      return;
    }
    try {
      const entry = agent === "omp" ? "adapters/omp-extension.js" : "cli.js";
      if (existsSync(path.join(root, "node_modules/vibe-ratchet/dist", entry)) &&
          agentStage(root, agent).status === "installed") return;
    } catch (error) {
      console.error("Vibe Ratchet could not inspect the project hook:", (error as Error).message);
    }
  }
  const source: Source = { agent, session: sessionKey(session), started, scope: global ? "global" : "project" };
  let error: "transcript" | "check" = "transcript";
  try {
    const { edits, id } = extract();
    source.turn = sessionKey(id);
    error = "check";
    return review(edits, cwd, retry, source);
  } catch (cause) {
    record(cwd, { stage: "stop", ...source, retry, outcome: "error", error });
    console.error("Vibe Ratchet skipped the Stop check:", (cause as Error).message);
  }
}

export function runHook(args: string[]): number {
  const started = performance.now();
  const agent = args[0] === "agy" ? "antigravity" : args[0];
  const global = args.length === 2 && args[1] === "--global";
  if ((!global && args.length !== 1) || !Object.hasOwn(adapters, agent)) {
    throw new Error("Expected hook codex, claude or antigravity");
  }
  try {
    const event: HookEvent = JSON.parse(readFileSync(0, "utf8"));
    const adapter = adapters[agent as keyof typeof adapters];
    const stop = adapter.stop(event);
    if (!stop) return 0;
    const session = event.session_id ?? event.transcriptPath ?? event.transcript_path;
    const reason = checkStop(agent as Agent, event.cwd || process.cwd(), session, stop.retry,
      () => adapter.extract(event), global);
    if (reason) console.log(JSON.stringify({ decision: stop.decision, reason }));
  } catch (error) {
    record(process.cwd(), { stage: "stop", agent, scope: global ? "global" : "project", started, outcome: "error", error: "input" });
    console.error("Vibe Ratchet skipped the Stop check:", (error as Error).message);
  }
  return 0;
}
