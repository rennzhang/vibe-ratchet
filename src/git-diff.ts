import { lstatSync, readFileSync, realpathSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

export type Change = { status: string; path: string; old_path?: string };
export type ChangeSet = { baseline: string; mergeParents?: string[]; autoMerge?: string; target: "worktree" | "index" | "HEAD"; changes: Change[] };

export class InvalidBaseError extends Error {}

export function gitRead(root: string, args: string[], env: NodeJS.ProcessEnv = {}, input?: string): string {
  const output = spawnSync("git", ["--literal-pathspecs", ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, ...env, GIT_OPTIONAL_LOCKS: "0" },
    maxBuffer: 32 * 1024 * 1024,
    input,
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (output.error) throw output.error;
  if (output.status !== 0) {
    const detail = (output.stderr || output.stdout || "").trim();
    throw new Error(detail ? `git ${args[0]} failed: ${detail}` : `git ${args[0]} failed`);
  }
  return output.stdout;
}

export function resolveRepoRoot(cwd: string): string {
  const top = gitRead(cwd, ["rev-parse", "--show-toplevel"]).replace(/\r?\n$/, "");
  return realpathSync(top);
}

function comparisonBase(root: string, ref: string | undefined): string {
  if (ref === undefined) {
    try {
      return gitRead(root, ["rev-parse", "--verify", "HEAD"]).trim();
    } catch {
      // Only an unborn branch has an empty baseline. A broken HEAD must fail.
      const branch = gitRead(root, ["symbolic-ref", "HEAD"]).trim();
      if (!branch.startsWith("refs/heads/") || gitRead(root, ["for-each-ref", "--format=%(refname)", branch]).trim()) {
        throw new InvalidBaseError("Cannot resolve HEAD");
      }
      return gitRead(root, ["hash-object", "-t", "tree", "--stdin"], {}, "").trim();
    }
  }
  try {
    const commit = gitRead(root, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).trim();
    return gitRead(root, ["merge-base", commit, "HEAD"]).trim();
  } catch {
    throw new InvalidBaseError(`--base has no merge base with HEAD: ${ref}`);
  }
}

function parseChanges(output: string): Change[] {
  const fields = output.split("\0").slice(0, -1);
  const changes: Change[] = [];
  for (let index = 0; index < fields.length;) {
    const status = fields[index++];
    const file = fields[index++];
    if (status.startsWith("R") || status.startsWith("C")) {
      changes.push({ status, old_path: file, path: fields[index++] });
    } else {
      changes.push({ status, path: file });
    }
  }
  return changes;
}

export function isRegularFile(file: string): boolean {
  return lstatSync(file, { throwIfNoEntry: false })?.isFile() === true;
}

export function treeFiles(root: string, revision: string, files: string[]): Map<string, string> {
  if (!files.length) return new Map();
  const args = revision === ":index"
    ? ["ls-files", "--stage", "-z", "--"]
    : ["ls-tree", "-r", "-z", "--full-tree", revision, "--"];
  const entries: string[] = [];
  for (let offset = 0; offset < files.length; offset += 128) {
    entries.push(...gitRead(root, [...args, ...files.slice(offset, offset + 128)]).split("\0"));
  }
  const matches = entries.flatMap((entry) => {
    const tab = entry.indexOf("\t");
    const blob = /^100(?:644|755) (?:blob )?([a-f0-9]+)(?: 0)?$/.exec(entry.slice(0, tab));
    return blob ? [[entry.slice(tab + 1), blob[1]] as const] : [];
  });
  return new Map(matches);
}

const diff = ["diff", "--name-status", "-z", "--find-renames=50%", "--no-ext-diff", "--no-textconv"];

function unstagedMoves(root: string, baseline: string, changes: Map<string, Change>, untracked: string[]) {
  const removed = [...changes.values()].filter(change => change.status === "D").map(change => change.path);
  if (!removed.length || !untracked.length) return;
  const candidates = untracked.filter(file => !changes.has(file) && isRegularFile(path.join(root, file)));
  if (!candidates.length) return;
  const scratch = mkdtempSync(path.join(tmpdir(), "vibe-ratchet-"));
  const env = { GIT_INDEX_FILE: path.join(scratch, "index") };
  const run = (args: string[], input?: string) =>
    gitRead(root, ["-c", "core.hooksPath=" + scratch, "-c", "core.splitIndex=false", ...args], env, input);
  try {
    run(["read-tree", baseline]);
    run(["add", "-N", "-f", "--pathspec-from-file=-", "--pathspec-file-nul"], candidates.join("\0") + "\0");
    for (const change of parseChanges(run([...diff, baseline, "--"]))) {
      if (!change.status.startsWith("R") || !change.old_path) continue;
      if (changes.get(change.old_path)?.status !== "D" || !candidates.includes(change.path)) continue;
      changes.delete(change.old_path);
      changes.set(change.path, change);
    }
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
}

function readMergeParents(root: string): string[] {
  const mergeHeadPath = gitRead(root, ["rev-parse", "--git-path", "MERGE_HEAD"]).trim();
  const full = path.resolve(root, mergeHeadPath);
  if (!isRegularFile(full)) return [];
  return readFileSync(full, "utf8")
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => /^[a-f0-9]{40,64}$/i.test(line));
}

function readAutoMerge(root: string): string | undefined {
  const autoMergePath = gitRead(root, ["rev-parse", "--git-path", "AUTO_MERGE"]).trim();
  if (!isRegularFile(path.resolve(root, autoMergePath))) return undefined;
  try {
    return gitRead(root, ["rev-parse", "--verify", "AUTO_MERGE^{tree}"]).trim();
  } catch {
    return undefined;
  }
}

function filterVerbatimMergeChanges(root: string, changes: Change[], parents: string[]): Change[] {
  if (!parents.length || !changes.length) return changes;
  const nonDeleted = changes.filter(change => change.status !== "D").map(change => change.path);
  if (!nonDeleted.length) return changes;
  const indexBlobs = treeFiles(root, ":index", nonDeleted);
  const parentMaps = parents.map(parent => treeFiles(root, parent, nonDeleted));
  return changes.filter(change => {
    if (change.status === "D") return true;
    const blob = indexBlobs.get(change.path);
    if (!blob) return true;
    return !parentMaps.some(map => map.get(change.path) === blob);
  });
}

export function changedFiles(base: string | undefined, root: string, staged = false): ChangeSet {
  if (staged && base !== undefined) throw new InvalidBaseError("Choose --staged or --base, not both");
  const baseline = comparisonBase(root, base);
  if (base !== undefined) {
    return { baseline, target: "HEAD", changes: parseChanges(gitRead(root, [...diff, baseline, "HEAD", "--"])) };
  }
  if (gitRead(root, ["ls-files", "--unmerged", "-z"])) {
    throw new InvalidBaseError("Resolve Git conflicts before running the check");
  }
  const parents = readMergeParents(root);
  if (staged) {
    const raw = parseChanges(gitRead(root, [...diff, "--cached", baseline, "--"]));
    const changes = filterVerbatimMergeChanges(root, raw, parents);
    const autoMerge = parents.length ? readAutoMerge(root) : undefined;
    return {
      baseline,
      ...(parents.length ? { mergeParents: parents } : {}),
      ...(autoMerge ? { autoMerge } : {}),
      target: "index",
      changes,
    };
  }
  const changes = new Map(parseChanges(gitRead(root, [...diff, baseline, "--"])).map(item => [item.path, item]));
  const untracked = gitRead(root, ["ls-files", "--others", "--exclude-standard", "-z"]).split("\0").slice(0, -1);
  unstagedMoves(root, baseline, changes, untracked);
  for (const file of untracked) {
    const current = changes.get(file);
    if (!current || current.status === "D") changes.set(file, { status: current ? "M" : "?", path: file });
  }
  return {
    baseline,
    ...(parents.length ? { mergeParents: parents } : {}),
    target: "worktree",
    changes: [...changes.values()].sort((left, right) => left.path.localeCompare(right.path)),
  };
}

// Keep pathspecs literal. Only a possible move needs the other side of the repository diff.
export function selectedFiles(files: readonly string[], root: string): ChangeSet {
  const baseline = comparisonBase(root, undefined);
  const selected = new Set<string>();
  for (const file of files) {
    const relative = path.relative(root, path.resolve(root, file)).split(path.sep).join("/");
    if (!relative || relative === ".." || relative.startsWith("../") || path.isAbsolute(relative)) {
      throw new Error("Expected a file inside the repository: " + JSON.stringify(file));
    }
    if (lstatSync(path.join(root, relative), { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error("Expected a file, got a directory: " + JSON.stringify(file));
    }
    selected.add(relative);
  }
  const names = [...selected];
  const changes = new Map<string, Change>();
  for (let offset = 0; offset < names.length; offset += 128) {
    const paths = names.slice(offset, offset + 128);
    if (gitRead(root, ["ls-files", "--unmerged", "-z", "--", ...paths])) {
      throw new InvalidBaseError("Resolve Git conflicts before running the check");
    }
    const tracked = gitRead(root, [...diff, "--no-renames", baseline, "--", ...paths]);
    for (const change of parseChanges(tracked)) changes.set(change.path, change);
    const untracked = gitRead(root, ["ls-files", "--others", "--exclude-standard", "-z", "--", ...paths]);
    for (const file of untracked.split("\0").slice(0, -1)) {
      if (changes.get(file)?.status === "D" || !changes.has(file)) {
        changes.set(file, { status: changes.has(file) ? "M" : "?", path: file });
      }
    }
  }
  const additions = [...changes.values()].some(change => change.status === "A" || change.status === "?");
  if (additions && gitRead(root, [...diff, "--no-renames", "--diff-filter=D", baseline, "--"])) {
    const full = changedFiles(undefined, root);
    return { ...full, changes: full.changes.filter(change => selected.has(change.path)) };
  }
  return { baseline, target: "worktree", changes: [...changes.values()].sort((a, b) => a.path.localeCompare(b.path)) };
}
