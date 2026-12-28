import { createHash } from "node:crypto";
import { closeSync, constants, lstatSync, mkdirSync, openSync, realpathSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { homedir, tmpdir } from "node:os";
import { resolveRepoRoot } from "./git-diff.js";
import type { Fingerprint } from "./hooks/fingerprint.js";
import type { Mode, RatchetViolation } from "./index.js";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

type Outcome = "warn" | "pass" | "fail" | "error" | "no-edits" | "uncertain" | "repair-requested" | "fixed" | "unknown" | "unresolved" | "approved";
export type Observation = {
  path: string; before: number; after?: number; allowed: number;
  formatOnlySuspected?: boolean;
  addedLongLines?: number;
};
type Check = {
  scope: "global" | "project" | "cli";
  started: number;
  turn?: string;
  repairId?: string;
  observations?: Observation[];
  reason?: string;
  stage: "stop" | "staged" | "base" | "files" | "worktree" | "approval";
  outcome: Outcome;
  agent?: string;
  session?: string;
  retry?: boolean;
  changed?: number;
  coverage?: {
    paths: number;
    checked: number;
    crossRepo?: boolean;
    skipped?: { notRegular: number; outsideGit: number; inaccessible: number };
    gaps?: Record<string, number>;
  };
  mode?: Mode;
  modeSource?: string;
  warnings?: RatchetViolation[];
  exceptions?: RatchetViolation[];
  violations?: RatchetViolation[];
  requested?: RatchetViolation[];
  fingerprint?: (file: RatchetViolation) => Fingerprint | undefined;
  error?: "input" | "transcript" | "check";
};

type Finding = Fingerprint & {
  path: string; baseline: number | null; lines: number; allowed: number; warning: boolean; requested: boolean; exception?: boolean;
  generated?: RatchetViolation["generated"];
  autoMerged?: boolean;
};
export type LogEntry = Omit<Check, "started" | "fingerprint" | "warnings" | "exceptions" | "violations" | "requested" | "scope" | "outcome"> & {
  time: string;
  version?: string;
  verification?: boolean;
  environment?: "temporary" | "workspace";
  scope?: Check["scope"];
  outcome: Outcome | "recheck-passed";
  project: string;
  projectId: string;
  warnings?: number;
  exceptions?: number;
  violations: number;
  requested: number;
  files: Finding[];
  durationMs?: number;
};

export function sessionKey(id: unknown) {
  if (typeof id === "string" && id) return createHash("sha256").update(id).digest("hex").slice(0, 12);
}

export function stateDirectory() {
  const state = process.env.XDG_STATE_HOME || path.join(homedir(), ".local", "state");
  const dir = path.join(state, "vibe-ratchet");
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error("Invalid log directory");
  return dir;
}

const daily = /^events-\d{4}-\d{2}-\d{2}\.jsonl$/;
const day = (date: Date) => date.toISOString().slice(0, 10);

// Classify by location at write time. The directory may be gone by the time stats run.
function temporaryRoot(root: string) {
  const dirs = process.platform === "win32" ? [tmpdir()] : [tmpdir(), "/tmp", "/var/tmp"];
  return dirs.some(dir => {
    try {
      const base = realpathSync(dir);
      return root === base || root.startsWith(base + path.sep);
    } catch {
      return false;
    }
  });
}

export function record(cwd: string, check: Check, resolved = false) {
  if (process.env.VIBE_RATCHET_LOG === "0") return;
  try {
    const root = resolved ? cwd : resolveRepoRoot(cwd);
    const dir = stateDirectory();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const now = new Date();
    const file = path.join(dir, "events-" + day(now) + ".jsonl");
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("Invalid log file");
    const { started, violations = [], warnings = [], exceptions = [], requested = [], fingerprint, modeSource, ...fields } = check;
    const requestedSet = new Set(requested);
    const entry = {
      version, durationMs: Math.round(performance.now() - started),
      verification: process.env.VIBE_RATCHET_VERIFICATION === "1",
      environment: temporaryRoot(root) ? "temporary" : "workspace",
      time: now.toISOString(), project: path.basename(root), projectId: sessionKey(root), ...fields,
      modeSource: modeSource && path.isAbsolute(modeSource) ? "global" : modeSource,
      violations: violations.length, warnings: warnings.length, requested: requested.length,
      ...(exceptions.length ? { exceptions: exceptions.length } : {}),
      files: [...requested, ...exceptions, ...violations.filter(v => !requestedSet.has(v)), ...warnings].slice(0, 20).map(v => ({
        warning: warnings.includes(v),
        ...(v.generated ? { generated: v.generated } : {}),
        ...(v.auto_merged ? { autoMerged: true } : {}),
        path: v.path, baseline: v.baseline_lines, lines: v.lines, allowed: v.allowed_lines,
        requested: requestedSet.has(v),
        ...(exceptions.includes(v) ? { exception: true } : {}),
        ...(requestedSet.has(v) ? fingerprint?.(v) : undefined),
      })),
    };
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW;
    const fd = openSync(file, flags, 0o600);
    try {
      writeFileSync(fd, JSON.stringify(entry) + "\n");
    } finally {
      closeSync(fd);
    }
    if (!stat) {
      const cutoff = "events-" + day(new Date(now.getTime() - 29 * 86400000)) + ".jsonl";
      for (const name of readdirSync(dir)) {
        if (daily.test(name) && name < cutoff) unlinkSync(path.join(dir, name));
      }
    }
  } catch {
    // A full disk or a read-only checkout must not change a hook decision.
    console.error("Vibe Ratchet: could not write the local check log.");
  }
}

// Read newest first. A concurrent append may leave the last line incomplete.
export function* readEvents(cwd?: string, days = 30): Iterable<LogEntry> {
  const project = cwd ? sessionKey(resolveRepoRoot(cwd)) : undefined;
  const dir = stateDirectory();
  if (!lstatSync(dir, { throwIfNoEntry: false })) return;
  const first = day(new Date(Date.now() - (days - 1) * 86400000));
  const today = day(new Date());
  const names = readdirSync(dir).filter(name => daily.test(name) &&
    name >= "events-" + first && name <= "events-" + today + ".jsonl");
  for (const name of names.sort().reverse()) {
    const file = path.join(dir, name);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("Invalid log file");
    const lines = readFileSync(file, "utf8").split("\n");
    for (let i = lines.length - 2; i >= 0; i--) {
      if (!lines[i]) continue;
      let entry: LogEntry;
      try {
        entry = JSON.parse(lines[i]);
        if (typeof entry?.time !== "string" || typeof entry.outcome !== "string" ||
            typeof entry.stage !== "string") throw new Error("Invalid log entry");
      } catch {
        console.error("Vibe Ratchet: skipped malformed event in " + name + " at line " + (i + 1));
        continue;
      }
      if (!project || entry.projectId === project) yield entry;
    }
  }
}

export function printLogs(cwd?: string, limit = 20, json = false) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new Error("Use --limit 1 to 500");
  const entries = [];
  for (const entry of readEvents(cwd)) {
    entries.push(entry);
    if (entries.length === limit) break;
  }
  if (json) return console.log(JSON.stringify(entries, null, 2));
  if (!entries.length) return console.log("No local Vibe Ratchet checks recorded.");
  for (const entry of entries) {
    const context = [entry.agent, entry.session, entry.stage, entry.outcome, entry.mode, entry.error, entry.scope,
      entry.version, entry.durationMs === undefined ? undefined : entry.durationMs + "ms",
      entry.verification ? "verification" : undefined, entry.environment, entry.reason].filter(Boolean);
    console.log(entry.time, JSON.stringify(entry.project), ...context, "changed=" + (entry.changed ?? "?"), "violations=" + entry.violations, "warnings=" + (entry.warnings ?? 0));
    if (entry.coverage) {
      const { paths, checked, crossRepo, skipped, gaps } = entry.coverage;
      const reasons = Object.entries({ ...skipped, ...gaps }).filter(([, count]) => count);
      console.log("  Checked " + checked + "/" + paths + " paths" + (crossRepo ? " across repositories" : ""),
        ...reasons.map(([reason, count]) => reason + "=" + count));
    }
    for (const item of entry.observations ?? []) {
      let signal = "";
      if (item.formatOnlySuspected === true) signal = " (suspected whitespace-only)";
      else if (item.formatOnlySuspected === false) signal = " (non-whitespace changed)";
      else if (entry.outcome === "fixed") signal = " (comparison unavailable)";
      if (item.addedLongLines) signal += " (new lines over 120 chars: " + item.addedLongLines + ")";
      console.log("  " + JSON.stringify(item.path), item.before, "→", item.after ?? "?", "(allowed " + item.allowed + ")" + signal);
    }
    for (const file of entry.files ?? []) {
      const label = file.generated ? "generated output (" + file.generated + ")" :
        file.autoMerged ? "auto-merged" :
        file.exception ? "one-time exception" : file.warning ? "advisory" : file.requested ? "repair requested" : "";
      console.log("  " + JSON.stringify(file.path), file.baseline ?? "new", "→", file.lines,
        "(allowed " + file.allowed + ")", label);
    }
  }
}
