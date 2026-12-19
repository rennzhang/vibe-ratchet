import { readFileSync } from "node:fs";
import path from "node:path";
import { gitRead, isRegularFile, treeFiles, type ChangeSet } from "./git-diff.js";
import { policy, type Mode, type RatchetOptions } from "./config.js";

export { selectedFiles, changedFiles, gitRead, InvalidBaseError, resolveRepoRoot, type Change, type ChangeSet } from "./git-diff.js";
export {
  DEFAULT_LINE_LIMIT, DEFAULT_MODE, type Mode, DEFAULT_EXTENSIONS, DEFAULT_EXCLUDED_DIRS, InvalidRatchetConfigError,
  loadRatchetConfig, type RatchetConfig, type RatchetOptions,
} from "./config.js";

export const RATCHET_GUIDANCE = [
  "Keep new files within their limit. Existing oversized files may stay the same size or shrink.",
] as const;

export type RatchetViolation = {
  path: string;
  old_path?: string;
  lines: number;
  baseline_lines: number | null;
  allowed_lines: number;
  file_limit?: number;
};
export type RatchetResult = {
  ok: boolean;
  checked: number;
  limit: number;
  mode: Mode;
  modeSource: string;
  warnings: RatchetViolation[];
  violations: RatchetViolation[];
  guidance?: readonly string[];
};

export function lineCount(source: string): number {
  return source === "" ? 0 : source.split(/\r\n|\n|\r/).length - Number(/[\n\r]$/.test(source));
}

export function lineRatchet(scope: ChangeSet, root: string, options: RatchetOptions = {}): RatchetResult {
  const worktree = scope.target === "worktree";
  const { limit, budget, mode, modeSource } = policy(root, worktree ? undefined : scope.baseline, options);
  const current = scope.changes.flatMap(change => {
    if (change.status === "D") return [];
    const cap = budget(change.path);
    return cap === undefined ? [] : [{ change, cap }];
  });
  const blobs = worktree ? undefined : treeFiles(root, scope.target === "index" ? ":index" : "HEAD",
    current.map(item => item.change.path));
  let checked = 0;
  const oversized = current.flatMap(({ change, cap }) => {
    const file = path.join(root, change.path);
    const hash = blobs?.get(change.path);
    if (!hash && (!worktree || !isRegularFile(file))) return [];
    const lines = lineCount(hash ? gitRead(root, ["cat-file", "blob", hash]) : readFileSync(file, "utf8"));
    checked++;
    if (lines <= cap) return [];
    const original = change.old_path ?? change.path;
    const previousCap = /^[AC?]/.test(change.status) ? undefined : budget(original);
    return [{ change, lines, cap, original, previousCap }];
  });
  const base = treeFiles(root, scope.baseline, oversized.filter(item => item.previousCap !== undefined)
    .map(item => item.original));
  const violations: RatchetViolation[] = [];
  const warnings: RatchetViolation[] = [];
  for (const { change, lines, cap, original, previousCap } of oversized) {
    const hash = previousCap === undefined ? undefined : base.get(original);
    const before = hash ? lineCount(gitRead(root, ["cat-file", "blob", hash])) : null;
    const legacy = before !== null && previousCap !== undefined && before > previousCap;
    const allowed = legacy ? Math.max(before, cap) : cap;
    if (lines <= allowed) continue;
    const findings = legacy && mode === "safe" ? warnings : violations;
    findings.push({
      path: change.path, ...(change.old_path ? { old_path: change.old_path } : {}),
      lines, baseline_lines: before, allowed_lines: allowed, ...(cap !== limit ? { file_limit: cap } : {}),
    });
  }
  const ok = violations.length === 0;
  const guidance = mode === "safe"
    ? ["Keep new and previously compliant files within their limit. Legacy growth is advisory."]
    : RATCHET_GUIDANCE;
  return { ok, checked, limit, mode, modeSource, warnings, violations, ...(ok ? {} : { guidance }) };
}

export function formatRatchetGuidance(indent = "  "): string[] {
  return RATCHET_GUIDANCE.map(line => indent + line);
}

export function formatRatchetHuman(result: RatchetResult, meta?: { changedCount?: number; target?: string }): string {
  const count = meta?.changedCount === undefined ? "" : meta.changedCount + " changed paths, ";
  const status = !result.ok ? "FAIL" : result.warnings.length ? "WARN" : "OK";
  const header = "vibe-ratchet " + status + " (" + (meta?.target ?? "check") +
    ", " + result.mode + ", " + count + "default limit " + result.limit + ")";
  return [
    header,
    ...result.violations.map(item => {
      const name = JSON.stringify(item.path);
      const origin = item.old_path ? " from " + JSON.stringify(item.old_path) : "";
      const before = item.baseline_lines ?? "new";
      return "  " + name + origin + ": " + before + " → " + item.lines + " lines, allowed " +
        item.allowed_lines + ". Reduce by at least " + (item.lines - item.allowed_lines) + ".";
    }),
    ...result.warnings.map(item => "  Warning: " + JSON.stringify(item.path) + ": " +
      item.baseline_lines + " → " + item.lines + " lines (limit " + (item.file_limit ?? result.limit) +
      "). Consider refactoring separately."),
    ...(result.guidance ?? []).map(line => "  " + line),
  ].join("\n");
}
