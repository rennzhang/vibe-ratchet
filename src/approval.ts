import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { changedFiles, resolveRepoRoot } from "./git-diff.js";
import { inspectChanges, type RatchetViolation } from "./check.js";
import { record, stateDirectory } from "./log.js";
import { ask } from "./prompt.js";

const lifetime = 10 * 60_000;
const pauseForApproval = [
  "Leave the changes staged and stop. Ask the user to confirm the exception in an interactive terminal.",
  "Never bypass Git hooks or change policy to get past this check.",
].join("\n");

function digest(parts: unknown[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function pendingFile(root: string) {
  const key = digest([root, process.env.VIBE_RATCHET_VERIFICATION === "1"]);
  return path.join(stateDirectory(), "allow-once-" + key + ".json");
}

function snapshots(root: string, baseline: string, files: RatchetViolation[], blobs: Map<string, string> | undefined) {
  return files.map(file => {
    const blob = blobs?.get(file.path);
    if (!blob) throw new Error("Staged file changed. Check the index again.");
    return { file, blob, key: digest([root, baseline, file.path, blob, file.allowed_lines]) };
  });
}

export async function allowOnce(args: string[]) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true, options: { cwd: { type: "string" } },
  });
  if (!positionals.length) throw new Error("Specify the exact staged file paths to allow once.");
  const root = resolveRepoRoot(values.cwd ?? process.cwd());
  const scope = changedFiles(undefined, root, true);
  const { result, blobs } = inspectChanges(scope, root, { userDefaults: true });
  const files = [...new Set(positionals)].map(name => {
    const file = result.violations.find(item => item.path === name);
    if (!file) throw new Error("Expected a blocked, repository-relative staged path: " + JSON.stringify(name));
    return file;
  });
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(pauseForApproval);
  }
  const entries = snapshots(root, scope.baseline, files, blobs);
  console.log("Worktree: " + JSON.stringify(root) + " at " + scope.baseline.slice(0, 12));
  for (const { file, blob } of entries) {
    console.log(JSON.stringify(file.path), file.lines + "/" + file.allowed_lines + " lines, staged " + blob.slice(0, 12));
  }
  const answer = await ask("Allow only these staged versions once within 10 minutes, replacing any pending approval? [y/N] ");
  if (!/^y(es)?$/i.test(answer)) {
    console.log("Cancelled.");
    return 1;
  }

  const started = performance.now();
  const pending = pendingFile(root);
  mkdirSync(path.dirname(pending), { recursive: true, mode: 0o700 });
  const data = { expires: Date.now() + lifetime, keys: entries.map(entry => entry.key) };
  const temp = pending + "." + randomUUID();
  try {
    writeFileSync(temp, JSON.stringify(data), { flag: "wx", mode: 0o600 });
    renameSync(temp, pending);
  } finally {
    rmSync(temp, { force: true });
  }
  record(root, { scope: "cli", started, stage: "approval", outcome: "approved", exceptions: files }, true);
  console.log("Approved once. Run your normal git commit.");
  return 0;
}

// Rename before reading so two concurrent commits cannot use the same approval.
function claimApproval(root: string): Set<string> | undefined {
  const pending = pendingFile(root);
  const stat = lstatSync(pending, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1) throw new Error("Invalid approval file");
  const claimed = pending + "." + randomUUID();
  try {
    renameSync(pending, claimed);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  try {
    const stat = lstatSync(claimed);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("Invalid approval file");
    const { expires, keys } = JSON.parse(readFileSync(claimed, "utf8"));
    const remaining = expires - Date.now();
    if (!Number.isSafeInteger(expires) || remaining <= 0 || remaining > lifetime || !Array.isArray(keys) ||
        !keys.every(key => typeof key === "string" && /^[a-f0-9]{64}$/.test(key))) {
      console.error("Vibe Ratchet: expired or invalid approval. Checking all staged files.");
      return;
    }
    return new Set(keys);
  } finally {
    rmSync(claimed, { force: true });
  }
}

export function preCommit(root: string, origin: "global" | "project" = "project") {
  let approved: Set<string> | undefined;
  try {
    approved = claimApproval(root);
  } catch {
    console.error("Vibe Ratchet could not read the approval. Checking all staged files.");
  }
  const scope = changedFiles(undefined, root, true);
  const { result, blobs } = inspectChanges(scope, root, { userDefaults: true });
  const exceptions: RatchetViolation[] = [];
  if (approved) {
    for (const { file, key } of snapshots(root, scope.baseline, result.violations, blobs)) {
      if (approved.has(key)) exceptions.push(file);
    }
    if (exceptions.length !== approved.size) {
      console.error("Vibe Ratchet: an approved snapshot no longer matches. Its exception was discarded.");
    }
    result.violations = result.violations.filter(file => !exceptions.includes(file));
    result.ok = result.violations.length === 0;
  }
  result.guidance = result.ok ? undefined : [
    "Simplify hand-written code. For suspected build output, verify the generator and explain the growth. Do not edit or compact the output to pass.",
    "If an exception is needed: " + pauseForApproval,
    "Only the user should run vibe-ratchet allow-once -- <path> for the blocked file. Retry normally after confirmation.",
    ...(origin === "global"
      ? ["Global Git hook is active. To scope it to specific directories, use Git includeIf; to disable in one repo or isolate test fixtures, the user can set hook.vibe-ratchet.enabled=false or GIT_CONFIG_GLOBAL=/dev/null."]
      : []),
  ];
  return { scope, result, exceptions };
}
