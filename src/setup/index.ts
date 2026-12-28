import { existsSync, lstatSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { ask } from "../prompt.js";
import { parseArgs } from "node:util";
import { gitRead } from "../git-diff.js";
import { readEvents } from "../log.js";
import { agents, agentStage, detected, type Agent } from "./agents.js";
import { globalGitStage, namedHooksSupported } from "./global-git.js";
import { gitStage } from "./git.js";
import { ciStage } from "./ci.js";
import { readFile, replaceFile } from "./files.js";

type Action = "init" | "doctor" | "uninstall";
const providers = ["github", "gitlab"] as const;
const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
type Target = Agent | "git" | typeof providers[number];
const targets: Target[] = [...agents, "git", ...providers];

function detect(root: string, global: boolean, includeGit = true): Target[] {
  const result: Target[] = [...agents.filter(detected), ...(includeGit ? ["git" as const] : [])];
  if (global) return result;
  const origin = gitRead(root, ["remote", "-v"]).split("\n").find(line => line.startsWith("origin\t")) ?? "";
  if (existsSync(path.join(root, ".github/workflows")) || /github\.com[:/]/i.test(origin)) result.push("github");
  if (existsSync(path.join(root, ".gitlab-ci.yml")) || /gitlab[.:/]/i.test(origin)) result.push("gitlab");
  return result;
}

async function select(action: Action, root: string, args: string[], global: boolean): Promise<Target[]> {
  const { values } = parseArgs({ args, options: {
    agents: { type: "boolean" }, all: { type: "boolean" }, git: { type: "boolean" },
    agent: { type: "string", multiple: true }, ci: { type: "string", multiple: true },
  } });
  const selection = new Set<Target>();
  for (const value of values.agent ?? []) {
    for (const agent of value.split(",")) {
      const name = agent === "agy" ? "antigravity" : agent;
      if (!agents.includes(name as Agent)) throw new Error("Unknown agent: " + agent);
      selection.add(name as Agent);
    }
  }
  if (values.agents) {
    if (values.agent) throw new Error("Choose --agents or --agent <name>");
    for (const agent of agents) if (action !== "init" || detected(agent)) selection.add(agent);
    if (!selection.size) throw new Error("No supported agents found on PATH");
  }
  if (global && values.ci) throw new Error("CI integrations require project setup");
  if (values.git) selection.add("git");
  for (const value of values.ci ?? []) {
    for (const ci of value.split(",")) {
      if (ci !== "github" && ci !== "gitlab") throw new Error("Unknown CI provider: " + ci);
      selection.add(ci);
    }
  }
  if (values.all && selection.size) throw new Error("Choose --all or individual stages");
  if (selection.size) return [...selection];
  if (global) {
    if (action === "init") {
      const defaults = detect(root, true, Boolean(values.all));
      if (!defaults.length) throw new Error("No supported agents found on PATH. Add --git for global Git.");
      return defaults;
    }
    return action === "doctor" && values.all ? detect(root, true) : [...agents, "git"];
  }
  if (action === "uninstall" || (action === "doctor" && !values.all)) return targets;
  if (values.all) return detect(root, false);
  if (!process.stdin.isTTY) throw new Error("Choose --all, --agent <name>, --git or --ci <provider>");
  const defaults = detect(root, false);
  const list = targets.map((name, i) => "  " + (i + 1) + ". " + name + (defaults.includes(name) ? " *" : ""));
  console.log(["Choose integrations (* detected)", ...list].join("\n"));
  const answer = await ask("Numbers separated by commas [Enter for *]: ");
  if (!answer) return defaults;
  for (const number of answer.split(",")) {
    const name = targets[Number(number.trim()) - 1];
    if (!name) throw new Error("Invalid selection: " + number);
    selection.add(name);
  }
  return [...selection];
}

function stage(root: string, name: Target, discover: boolean, global: boolean) {
  if (name === "git" && global) return globalGitStage(root);
  if (name === "git") return gitStage(root, discover);
  if (name === "github" || name === "gitlab") return ciStage(root, name);
  return agentStage(root, name, global);
}

type Stage = NonNullable<ReturnType<typeof stage>>;

function lastObserved(root: string, global: boolean, names: Target[]) {
  const pending = new Set<string>(names.filter(name => name !== "github" && name !== "gitlab"));
  const observed = new Map<string, string>();
  if (!pending.size) return observed;
  try {
    for (const event of readEvents(global ? undefined : root)) {
      if (event.verification || (global && event.environment === "temporary") || event.scope !== (global ? "global" : "project")) continue;
      const name = event.stage === "staged" ? "git" : event.stage === "stop" ? event.agent : undefined;
      if (!name || !pending.delete(name)) continue;
      observed.set(name, event.time + " (" + event.outcome + ")");
      if (!pending.size) break;
    }
    for (const name of pending) observed.set(name, "none in 30 days");
  } catch (error) {
    console.error("Cannot read local hook history:", (error as Error).message);
    for (const name of pending) observed.set(name, "unavailable");
  }
  return observed;
}

function apply(root: string, action: "init" | "uninstall", stages: Stage[], git?: Stage) {
  const undo: Array<() => void> = [];
  try {
    for (const item of stages) {
      if (item.status === (action === "init" ? "installed" : "absent")) continue;
      const before = readFile(root, item.path);
      const mode = lstatSync(item.path, { throwIfNoEntry: false })?.mode;
      if (action === "init") item.install();
      else item.uninstall();
      const after = readFile(root, item.path);
      undo.push(() => replaceFile(item.path, after, before, mode));
    }
    // The Git config transaction runs last, after all reversible file edits.
    if (action === "init") git?.install();
    else git?.uninstall();
  } catch (error) {
    const failures = [];
    for (const revert of undo.reverse()) {
      try { revert(); } catch (rollback) { failures.push(String(rollback)); }
    }
    if (failures.length) throw new Error(String(error) + "\nRollback failed: " + failures.join(", "));
    throw error;
  }
}

function runtimeReady(root: string, selected: Target[]) {
  const dir = path.join(root, "node_modules/vibe-ratchet");
  const manifest = path.join(dir, "package.json");
  if (!existsSync(manifest) || !existsSync(path.join(dir, "dist/cli.js"))) return false;
  const pkg = JSON.parse(readFileSync(manifest, "utf8"));
  return pkg.name === "vibe-ratchet" && pkg.version === version &&
    (!selected.includes("omp") || existsSync(path.join(dir, "dist/adapters/omp-extension.js")));
}

async function ensureRuntime(root: string, interactive: boolean) {
  const spec = "vibe-ratchet@" + version;
  const command = "npm install --save-dev --save-exact " + spec;
  if (!interactive || !/^y(es)?$/i.test(await ask("Run " + command + "? [y/N] "))) {
    throw new Error("Local CLI required. Run: " + command);
  }
  const result = spawnSync("npm", ["install", "--save-dev", "--save-exact", spec],
    { cwd: root, stdio: "inherit", shell: process.platform === "win32" });
  if (result.status !== 0) throw new Error("Could not install " + spec);
}

export async function setup(action: Action, args: string[], root: string, global = false): Promise<number> {
  const selected = await select(action, root, args, global);
  if (global && selected.includes("git") && action !== "uninstall" && !namedHooksSupported(root)) {
    const message = gitRead(root, ["--version"]).trim() + " lacks named hooks. Use project init --git or upgrade to Git 2.54+.";
    if (args.includes("--git") || args.includes("--all")) throw new Error(message);
    console.error("Skipping global Git setup. " + message);
    selected.splice(selected.indexOf("git"), 1);
    if (action === "init" && !selected.length) throw new Error("No supported global integrations detected");
  }
  const discover = action !== "init" && (!args.length || (action === "uninstall" && args.includes("--all")));
  const configured = selected.flatMap(name => {
    const item = stage(root, name, discover, global);
    return item ? [{ name, item }] : [];
  });
  const stages = configured.filter(({ item }) =>
    action === "init" || item.status !== "absent" || (action === "doctor" && args.length));
  if (!stages.length) {
    console.log("No Vibe Ratchet integrations found.");
    return action === "doctor" ? 1 : 0;
  }
  const location = (item: Stage) => path.isAbsolute(item.path) ? path.relative(root, item.path) : item.path;
  const needsCLI = !global && stages.some(({ name }) => name !== "github" && name !== "gitlab");
  const drift = stages.find(({ item }) => item.status === "drift");
  if (action === "doctor") {
    const names = stages.map(stage => stage.name);
    const observed = lastObserved(root, global, names);
    for (const { name, item } of stages) {
      const last = observed.get(name);
      const info = last ? "  Last observed: " + last : "";
      console.log(name + "  " + item.status + "  " + location(item) + info);
    }
    const ready = !needsCLI || runtimeReady(root, names);
    if (!ready) console.error("Missing or incompatible local CLI. Install vibe-ratchet@" + version);
    return stages.every(({ item }) => item.status === "installed") && ready ? 0 : 1;
  }
  if (drift) throw new Error("Review manually modified integration: " + drift.item.path);
  if (action === "init" && needsCLI && !runtimeReady(root, selected)) {
    await ensureRuntime(root, !args.length && process.stdin.isTTY);
    if (!runtimeReady(root, selected)) throw new Error("Missing local CLI: vibe-ratchet@" + version);
  }
  const git = global ? stages.find(stage => stage.name === "git")?.item : undefined;
  apply(root, action, stages.map(({ item }) => item).filter(item => item !== git), git);
  for (const { name, item } of stages) {
    const external = "external" in item && item.external;
    const status = action === "init" ? "installed" : external ? "manual" : "removed";
    console.log(name + "  " + status + "  " + location(item));
  }
  if (action === "init" && selected.includes("codex")) console.log("Review and trust the new hook in Codex /hooks.");
  if (action === "init" && global && selected.includes("git")) {
    if (git && "external" in git && git.external) {
      console.log("Global Git hook is already configured via includeIf; top-level ~/.gitconfig was not modified.");
    } else {
      console.log("Global Git hook applies to every repository. Scope with Git includeIf, or disable per repo with: git config hook.vibe-ratchet.enabled false");
    }
  }
  if (action === "uninstall" && global && git && "external" in git && git.external) {
    console.log("Skipped manually configured includeIf Git hook. Remove it from your Git config file if you want to disable it.");
  }
  return 0;
}
