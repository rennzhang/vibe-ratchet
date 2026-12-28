#!/usr/bin/env node
import { homedir } from "node:os";
import { realpathSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { printLogs, record } from "./log.js";
import {
  changedFiles, formatRatchetHuman, lineRatchet, resolveRepoRoot, selectedFiles, type RatchetViolation,
} from "./index.js";

const usage = `Usage: vibe-ratchet [--files <path>... | --staged | --base <ref>] [--cwd <dir>] [--json]
  (default)       Compare the working tree, including untracked files, with HEAD
  --files         Check only the listed working files (relative to --cwd or the current directory)
  --staged        Compare the index with HEAD
  --base <ref>    Compare HEAD with its merge base with <ref>
  --limit <n>     Override all limits for a working tree check (default 800)
  --cwd <dir>     Run in another repository
  --json          Print structured results (also --format human|json)
  -h, --help      Show this help

  refactor (default) blocks growth of oversized files. safe warns on that growth.
  Both modes block new oversized source files and first crossings. Recognized generated output only warns.
  vibe-ratchet allow-once [--cwd <dir>] -- <path>...   Confirm exact blocked staged paths for the next managed pre-commit
  vibe-ratchet config [--global | --cwd <dir>]   Show effective policy and mode source
  vibe-ratchet config [--global] mode [safe|refactor]   Read or set your repository or user mode
  vibe-ratchet config [--global] --unset mode    Restore inherited mode
  vibe-ratchet stats [--cwd <dir>] [--days <1-30>] [--json]   Summarize local checks (default 7 UTC days)
  vibe-ratchet logs [--cwd <dir>] [--limit <1-500>] [--json]   Recent local checks, newest first
  vibe-ratchet init | doctor | uninstall [--global | --cwd <dir>] [--all | --agents | --agent <name> | --git | --ci <provider>]
  --global        Manage user integrations outside a project. Default init installs detected agents; add --git or --all for global Git (requires named hooks).
  --agents        Select detected agents for installation, all four for doctor or uninstall.
  Agents: codex, claude, antigravity, omp. CI: github, gitlab. Combine stages or repeat selectors.
  vibe-ratchet hook <codex|claude|antigravity>   Read a native Stop event from stdin`;

type Stage = "staged" | "base" | "files" | "worktree";

async function inspect(root: string, stage: Stage, origin: "cli" | "global" | "project", paths: string[], base?: string, limit?: number) {
  if (stage === "staged" && origin !== "cli" && base === undefined) {
    const { preCommit } = await import("./approval.js");
    return preCommit(root, origin);
  }
  const scope = stage === "files" ? selectedFiles(paths, root) : changedFiles(base, root, stage === "staged");
  const result = lineRatchet(scope, root, { limit, userDefaults: scope.target !== "HEAD" });
  return { scope, result, exceptions: [] as RatchetViolation[] };
}

async function run(argv: string[], origin: "cli" | "global" | "project" = "cli"): Promise<number> {
  const started = performance.now();
  let check: { root: string; stage: Stage } | undefined;
  let json = argv.includes("--json") || argv.includes("--format=json") || argv[argv.indexOf("--format") + 1] === "json";
  try {
    const action = argv[0];
    if (action === "allow-once") {
      const args = argv.slice(1);
      const flags = args.includes("--") ? args.slice(0, args.indexOf("--")) : args;
      if (flags.includes("--help") || flags.includes("-h")) {
        console.log(usage);
        return 0;
      }
      const { allowOnce } = await import("./approval.js");
      return await allowOnce(args);
    }
    if (action === "config" && !argv.includes("--help") && !argv.includes("-h")) {
      const { configure } = await import("./configure.js");
      configure(argv.slice(1));
      return 0;
    }
    if (action === "stats" && !argv.includes("--help") && !argv.includes("-h")) {
      const { values } = parseArgs({ args: argv.slice(1), options: {
        cwd: { type: "string" }, days: { type: "string" }, json: { type: "boolean" },
      } });
      const { printStats } = await import("./stats.js");
      printStats(values.cwd, Number(values.days ?? 7), values.json);
      return 0;
    }
    if (action === "logs" && !argv.includes("--help") && !argv.includes("-h")) {
      const { values } = parseArgs({ args: argv.slice(1), options: {
        cwd: { type: "string" }, limit: { type: "string" }, json: { type: "boolean" },
      } });
      printLogs(values.cwd, Number(values.limit ?? 20), values.json);
      return 0;
    }
    if (action === "hook" && !argv.includes("--help") && !argv.includes("-h")) {
      if (argv.length === 3 && argv[1] === "git" && argv[2] === "--global") {
        return run(["--staged"], "global");
      }
      const { runHook } = await import("./hooks/runner.js");
      return runHook(argv.slice(1));
    }
    if (action === "init" || action === "doctor" || action === "uninstall") {
      if (argv.includes("--help") || argv.includes("-h")) {
        console.log(usage);
        return 0;
      }
      const args = argv.slice(1);
      const global = args.includes("--global");
      if (global) args.splice(args.indexOf("--global"), 1);
      const index = args.findIndex(arg => arg === "--cwd" || arg.startsWith("--cwd="));
      let cwd = process.cwd();
      if (index >= 0) {
        if (global) throw new Error("Choose --global or --cwd");
        const flag = args.splice(index, 1)[0];
        const value = flag === "--cwd" ? args.splice(index, 1)[0] : flag.slice(6);
        if (!value) throw new Error("--cwd needs a directory");
        cwd = value;
      }
      const { setup } = await import("./setup/index.js");
      return await setup(action, args, global ? homedir() : resolveRepoRoot(cwd), global);
    }
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      args: argv,
      options: {
        files: { type: "boolean" }, cwd: { type: "string" }, base: { type: "string" }, staged: { type: "boolean" },
        limit: { type: "string" }, format: { type: "string" }, json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
    if (values.help) {
      console.log(usage);
      return 0;
    }
    if (values.format !== undefined && !["human", "json"].includes(values.format)) {
      throw new Error("Use --format human or --format json");
    }
    json = values.json === true || values.format === "json";
    const limit = values.limit === undefined ? undefined : Number(values.limit);
    if (limit !== undefined && (values.staged || values.base !== undefined)) {
      throw new Error("--limit is only available in working tree mode");
    }
    if (values.files && (values.staged || values.base !== undefined || !positionals.length)) {
      throw new Error("--files requires working file paths and cannot be combined with --staged or --base");
    }
    if (!values.files && positionals.length) throw new Error("Unexpected argument: " + positionals[0]);
    const cwd = realpathSync(values.cwd || process.cwd());
    const root = resolveRepoRoot(cwd);
    const stage = values.staged ? "staged" : values.base !== undefined ? "base" : values.files ? "files" : "worktree";
    if (stage === "staged" && origin === "cli" && process.env.VIBE_RATCHET_HOOK === "project") {
      origin = "project";
    }
    if (origin === "global") {
      const { hasProjectHook } = await import("./setup/git.js");
      try {
        if (hasProjectHook(root)) return 0;
      } catch (error) {
        console.error("Vibe Ratchet could not inspect the project hook:", (error as Error).message);
      }
    }
    check = { root, stage };
    const paths = positionals.map(file => path.resolve(cwd, file));
    const { scope, result, exceptions } = await inspect(root, stage, origin, paths, values.base, limit);
    const changedCount = scope.changes.length;
    const outcome = !result.ok ? "fail" : result.warnings.length ? "warn" : "pass";
    record(root, { scope: origin, started, stage, outcome, changed: changedCount, mode: result.mode, modeSource: result.modeSource,
      violations: result.violations, warnings: result.warnings, exceptions }, true);
    const payload = { ...result, root, baseline: scope.baseline, target: scope.target, changed_count: changedCount,
      ...(exceptions.length ? { exceptions } : {}) };
    if (!json) {
      for (const file of exceptions) console.log("Vibe Ratchet: one-time exception applied to " + JSON.stringify(file.path));
    }
    console.log(json ? JSON.stringify(payload, null, 2) : formatRatchetHuman(result, { changedCount, target: scope.target }));
    return result.ok ? 0 : 1;
  } catch (error) {
    if (check) record(check.root, { scope: origin, started, stage: check.stage, outcome: "error", error: "check" });
    const message = error instanceof Error ? error.message : String(error);
    if (json) console.log(JSON.stringify({ ok: false, error: { type: "check_error", message } }));
    else console.error("vibe-ratchet: " + message);
    return 2;
  }
}

process.exitCode = await run(process.argv.slice(2));
