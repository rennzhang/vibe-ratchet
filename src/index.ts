import type { ChangeSet } from "./git-diff.js";
import type { RatchetOptions } from "./config.js";
import { inspectChanges, RATCHET_GUIDANCE, warningMessage, type RatchetResult } from "./check.js";

export { lineCount, RATCHET_GUIDANCE, type RatchetResult, type RatchetViolation } from "./check.js";
export { selectedFiles, changedFiles, gitRead, InvalidBaseError, resolveRepoRoot, type Change, type ChangeSet } from "./git-diff.js";
export {
  DEFAULT_LINE_LIMIT, DEFAULT_MODE, type Mode, DEFAULT_EXTENSIONS, DEFAULT_EXCLUDED_DIRS, InvalidRatchetConfigError,
  loadRatchetConfig, type RatchetConfig, type RatchetOptions,
} from "./config.js";

export function lineRatchet(scope: ChangeSet, root: string, options: RatchetOptions = {}): RatchetResult {
  return inspectChanges(scope, root, options).result;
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
    ...result.warnings.map(item => "  Warning: " + warningMessage(item)),
    ...(result.guidance ?? []).map(line => "  " + line),
  ].join("\n");
}
