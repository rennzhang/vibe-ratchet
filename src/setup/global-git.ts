import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { gitRead } from "../git-diff.js";
import { globalCommand } from "./runtime.js";

const section = "hook.vibe-ratchet";
const event = "pre-commit";
const command = globalCommand + " hook git --global";

type Status = "absent" | "installed" | "drift";
type IncludedHook = { display: string; status: Exclude<Status, "absent">; conditions: string[] };

export function namedHooksSupported(root: string) {
  return gitRead(root, ["help", "--config"]).includes("hook.<friendly-name>.event");
}

function inspectConfig(root: string, args: string[]): Status {
  const result = spawnSync("git", ["config", ...args, "--null", "--get-regexp", "^hook\\.vibe-ratchet\\."],
    { cwd: root, encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status === 1 && !result.stderr) return "absent";
  if (result.status !== 0) throw new Error(result.stderr || "Cannot inspect global Git hooks");
  const items = result.stdout.split("\0").slice(0, -1);
  return items.length === 2 && items.includes(section + ".command\n" + command) &&
    items.includes(section + ".event\n" + event) ? "installed" : "drift";
}

function resolveIncludePath(raw: string, originFile: string, home: string): string {
  if (raw === "~") return home;
  if (raw.startsWith("~/") || (process.platform === "win32" && raw.startsWith("~\\"))) {
    return path.join(home, raw.slice(2));
  }
  return path.isAbsolute(raw) ? raw : path.resolve(path.dirname(originFile), raw);
}

function displayPath(file: string, home: string): string {
  try {
    const realHome = realpathSync(home);
    if (file.startsWith(realHome + path.sep)) return path.relative(realHome, file);
  } catch {
    // Fall back to the resolved path if home cannot be canonicalized.
  }
  return file;
}

function inspectIncluded(root: string): IncludedHook[] {
  const result = spawnSync(
    "git",
    ["config", "--global", "--includes", "--show-origin", "--null", "--get-regexp", "^include(if\\..+)?\\.path$"],
    { cwd: root, encoding: "utf8" },
  );
  if (result.error) throw result.error;
  if (result.status === 1 && !result.stderr) return [];
  if (result.status !== 0) throw new Error(result.stderr || "Cannot inspect global Git includes");
  const fields = result.stdout.split("\0").slice(0, -1);
  const byFile = new Map<string, string[]>();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const origin = fields[i];
    const entry = fields[i + 1];
    const nl = entry.indexOf("\n");
    if (!origin.startsWith("file:") || nl < 0) continue;
    const key = entry.slice(0, nl);
    const value = entry.slice(nl + 1);
    if (!value) continue;
    const resolved = resolveIncludePath(value, origin.slice(5), root);
    if (!statSync(resolved, { throwIfNoEntry: false })?.isFile()) continue;
    const real = realpathSync(resolved);
    const label = key === "include.path" ? "include" : key.slice("includeif.".length, -".path".length);
    const list = byFile.get(real) ?? [];
    if (!list.includes(label)) list.push(label);
    byFile.set(real, list);
  }
  const found: IncludedHook[] = [];
  for (const [real, conditions] of byFile) {
    const state = inspectConfig(root, ["--file", real, "--includes"]);
    if (state === "absent") continue;
    found.push({ display: displayPath(real, root), status: state, conditions });
  }
  return found;
}

function formatIncluded(item: IncludedHook): string {
  const scope = item.conditions.length === 1 && item.conditions[0] === "include"
    ? "include"
    : "includeIf: " + item.conditions.join(", ");
  return item.display + " (" + scope + ")";
}

function inspect(root: string): { status: Status; path: string; external: boolean } {
  const direct = inspectConfig(root, ["--global"]);
  const included = inspectIncluded(root);
  if (direct !== "absent" && included.length > 0) {
    return {
      status: "drift",
      path: "git config --global " + section + " (duplicates " + included.map(item => item.display).join(", ") + ")",
      external: false,
    };
  }
  if (direct !== "absent") {
    return { status: direct, path: "git config --global " + section, external: false };
  }
  if (!included.length) {
    return { status: "absent", path: "git config --global " + section, external: false };
  }
  if (included.every(item => item.status === "installed")) {
    return { status: "installed", path: included.map(formatIncluded).join("; "), external: true };
  }
  return {
    status: "drift",
    path: included.map(formatIncluded).join("; "),
    external: true,
  };
}

// Use Git's own config locks. Register the event last so a partially written
// command is never invoked. Never redirect a user's core.hooksPath.
export function globalGitStage(root: string) {
  const state = inspect(root);
  const config = (...args: string[]) => gitRead(root, ["config", "--global", ...args]);
  function verify() {
    const current = inspect(root);
    if (current.status !== state.status || current.external !== state.external) {
      throw new Error("Global Git hook changed during setup");
    }
  }
  return {
    path: state.path,
    status: state.status,
    external: state.external,
    install() {
      if (state.status !== "absent") return;
      verify();
      config("--add", section + ".command", command);
      try {
        config("--add", section + ".event", event);
      } catch (error) {
        config("--fixed-value", "--unset", section + ".command", command);
        throw error;
      }
    },
    uninstall() {
      if (state.status !== "installed" || state.external) return;
      verify();
      config("--remove-section", section);
    },
  };
}
