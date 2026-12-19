import { existsSync, lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { resolveRepoRoot } from "../git-diff.js";
import type { Edit } from "./types.js";

export type Histories = Map<string, Edit[]>;

// Cache only for this Stop. A nested repository or worktree has its own .git boundary.
export function repoLookup() {
  const roots = new Map<string, string | undefined>();
  function lookup(dir: string): string | undefined {
    if (roots.has(dir)) return roots.get(dir);
    const parent = path.dirname(dir);
    let root: string | undefined;
    if (existsSync(path.join(dir, ".git"))) {
      root = resolveRepoRoot(dir);
      if (root !== dir) throw new Error("Git worktree does not match the edit directory");
    } else if (parent !== dir) {
      root = lookup(parent);
    }
    roots.set(dir, root);
    return root;
  }
  return lookup;
}

export function groupEdits(edits: Edit[], cwd: string, lookup: ReturnType<typeof repoLookup>) {
  const repositories = new Map<string, Histories>();
  const skipped = { notRegular: 0, outsideGit: 0, inaccessible: 0 };
  const visited = new Map<string, Edit[] | undefined>();
  for (const edit of edits) {
    const file = path.resolve(cwd, edit.path);
    if (visited.has(file)) {
      visited.get(file)?.push(edit);
      continue;
    }
    visited.set(file, undefined);
    try {
      if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
        skipped.notRegular++;
        continue;
      }
      const actual = realpathSync(file);
      const root = lookup(path.dirname(actual));
      if (!root) {
        skipped.outsideGit++;
        continue;
      }
      const relative = path.relative(root, actual).split(path.sep).join("/");
      const groups = repositories.get(root) ?? new Map<string, Edit[]>();
      const history = groups.get(relative) ?? [];
      history.push(edit);
      visited.set(file, history);
      groups.set(relative, history);
      repositories.set(root, groups);
    } catch {
      skipped.inaccessible++;
    }
  }
  return { repositories, skipped };
}
