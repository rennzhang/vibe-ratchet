#!/usr/bin/env node
import { parseArgs } from "node:util";
import { changedFiles, formatRatchetHuman, lineRatchet, resolveRepoRoot } from "./index.js";

const usage = `Usage: vibe-ratchet [--staged | --base <ref>] [--cwd <dir>] [--json]
  (default)       Compare the working tree, including untracked files, with HEAD
  --staged        Compare the index with HEAD
  --base <ref>    Compare HEAD with its merge base with <ref>
  --limit <n>     Override all limits for a working tree check (default 800)
  --cwd <dir>     Run in another repository
  --json          Print structured results (also --format human|json)
  -h, --help      Show this help`;

function run(argv: string[]): number {
  let json = argv.includes("--json") || argv.includes("--format=json") || argv[argv.indexOf("--format") + 1] === "json";
  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        cwd: { type: "string" }, base: { type: "string" }, staged: { type: "boolean" },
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
    const root = resolveRepoRoot(values.cwd || process.cwd());
    const scope = changedFiles(values.base, root, values.staged);
    const result = lineRatchet(scope, root, { limit });
    const changedCount = scope.changes.length;
    const payload = { ...result, root, baseline: scope.baseline, target: scope.target, changed_count: changedCount };
    console.log(json ? JSON.stringify(payload, null, 2) : formatRatchetHuman(result, { changedCount, target: scope.target }));
    return result.ok ? 0 : 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (json) console.log(JSON.stringify({ ok: false, error: { type: "check_error", message } }));
    else console.error("vibe-ratchet: " + message);
    return 2;
  }
}

process.exitCode = run(process.argv.slice(2));
