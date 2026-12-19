import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { sessionKey } from "../dist/log.js";

const project = path.resolve(import.meta.dirname, "..");
const cli = path.join(project, "dist/cli.js");

function fixture(t) {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), "ratchet stats ")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cwd = path.join(home, "repo");
  const dir = path.join(home, "vibe-ratchet");
  mkdirSync(cwd);
  mkdirSync(dir);
  const env = {
    ...process.env, HOME: home, XDG_STATE_HOME: home, GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"), VIBE_RATCHET_LOG: "1",
  };
  assert.equal(spawnSync("git", ["init", "-q"], { cwd, env }).status, 0);
  function run(args, expected = 0) {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: "utf8" });
    assert.equal(result.status, expected, result.stderr + result.stdout);
    return result.stdout + result.stderr;
  }
  const today = Date.now();
  function log(events, daysAgo = 0) {
    const time = new Date(today - daysAgo * 86400000).toISOString();
    const file = path.join(dir, "events-" + time.slice(0, 10) + ".jsonl");
    const fields = {
      time, project: "repo", projectId: sessionKey(cwd), agent: "codex", stage: "stop", outcome: "pass",
      scope: "project", version: "0.3.0", files: [], violations: 0, warnings: 0, requested: 0,
    };
    writeFileSync(file, events.map(event => JSON.stringify({ ...fields, ...event }) + "\n").join(""));
  }
  return { run, log, cwd, dir, env };
}

test("stats links requests across days, ignores orphans and keeps missing evidence unknown", t => {
  const { run, log } = fixture(t);
  const request = repairId => ({ outcome: "repair-requested", repairId, requested: 1 });
  log([request("old")], 7);
  log([request("a"), request("b"), request("c"), request("d"), request()], 6);
  log([
    { outcome: "fixed", repairId: "old" },
    { outcome: "fixed", repairId: "a", durationMs: 10 },
    { outcome: "unknown", repairId: "c", durationMs: 0 },
    { outcome: "unresolved", repairId: "b", durationMs: 8 },
    { outcome: "recheck-passed", scope: undefined, version: undefined },
    { outcome: "fixed", repairId: "d", verification: true, durationMs: 1000 },
    { outcome: "fail", stage: "staged", scope: "global", durationMs: 2 },
    { outcome: "fail", stage: "staged", scope: "cli" },
    { outcome: "warn", warnings: 3 },
    { outcome: "error", projectId: "other" },
  ]);
  const stats = JSON.parse(run(["stats", "--json"]));
  assert.equal(stats.days, 7);
  assert.equal(stats.checks, 13);
  assert.equal(stats.legacyEvents, 1);
  assert.equal(stats.verificationEvents, 1);
  assert.deepEqual(stats.repairs, { requested: 5, fixed: 1, unresolved: 1, unknown: 3 });
  assert.deepEqual(stats.fixedFiles, {
    formatOnlySuspected: 0, contentChanged: 0, unknown: 1,
    longLines: { comparedFiles: 0, affectedFiles: 0, added: 0 },
  });
  assert.equal(stats.gitBlocked, 1);
  assert.equal(stats.warnings, 3);
  assert.equal(stats.errors, 1);
  assert.deepEqual(stats.durationMs, { samples: 4, median: 5, p95: 10 });
  const local = JSON.parse(run(["stats", "--json", "--days", "30", "--cwd", "."]));
  assert.equal(local.errors, 0);
  assert.equal(local.repairs.fixed, 2);
  assert.match(run(["stats"]), /Unknown\s+3/);
});

test("file comparisons count only the paired fixed result and leave old observations unknown", t => {
  const { run, log } = fixture(t);
  const files = ["a.ts", "b.ts"].map(path => ({ path, requested: true }));
  const request = { outcome: "repair-requested", repairId: "mixed", requested: 2, files };
  const result = { outcome: "fixed", repairId: "mixed", observations: [
    { path: "a.ts", formatOnlySuspected: true }, { path: "b.ts" },
  ] };
  log([request, { ...result, observations: [] }, result, { ...result, repairId: "orphan" },
    { ...request, repairId: "partial" }, { ...result, repairId: "partial", outcome: "unknown" }]);
  const stats = JSON.parse(run(["stats", "--json"]));
  assert.deepEqual(stats.fixedFiles, {
    formatOnlySuspected: 1, contentChanged: 0, unknown: 1,
    longLines: { comparedFiles: 0, affectedFiles: 0, added: 0 },
  });
  assert.match(run(["logs"]), /comparison unavailable/);
});

test("stats handles empty logs, validates days and reads beyond the logs display limit", t => {
  const { run, log } = fixture(t);
  const empty = JSON.parse(run(["stats", "--json"]));
  assert.deepEqual(empty.durationMs, { samples: 0, median: null, p95: null });
  for (const days of ["0", "31", "1.5"]) assert.match(run(["stats", "--days", days], 2), /--days/);
  log(Array.from({ length: 501 }, (_, index) => ({ durationMs: index })));
  const stats = JSON.parse(run(["stats", "--days", "1", "--json"]));
  assert.equal(stats.checks, 501);
  assert.deepEqual(stats.durationMs, { samples: 501, median: 250, p95: 475 });
});

test("doctor scopes evidence to the hook and project, and survives inaccessible history", t => {
  const { cwd, run, log, dir } = fixture(t);
  mkdirSync(path.join(cwd, "node_modules"));
  symlinkSync(project, path.join(cwd, "node_modules/vibe-ratchet"), "junction");
  const local = ["--agent", "codex,claude", "--git"];
  run(["init", ...local]);
  run(["init", "--global", "--agent", "codex"]);
  log([
    { outcome: "pass" },
    { stage: "staged", outcome: "fail" },
    { stage: "staged", outcome: "pass", scope: "cli" },
    { outcome: "unknown", scope: "global" },
    { outcome: "error", projectId: "other" },
    { outcome: "error", verification: true },
    { outcome: "error", agent: "claude", scope: undefined },
  ]);
  const report = run(["doctor", ...local]);
  assert.match(report, /codex .*Last observed: .*\(pass\)/);
  assert.match(report, /git .*Last observed: .*\(fail\)/);
  assert.match(report, /claude .*Last observed: none in 30 days/);
  assert.match(run(["doctor", "--global", "--agent", "codex"]), /Last observed: .*\(unknown\)/);
  rmSync(dir, { recursive: true });
  writeFileSync(dir, "invalid log directory");
  assert.match(run(["doctor", ...local]), /Last observed: unavailable/);
});

test("marked CLI activity stays visible in logs and is excluded from statistics", t => {
  const { run, env } = fixture(t);
  env.VIBE_RATCHET_VERIFICATION = "1";
  run(["--staged"]);
  assert.equal(JSON.parse(run(["logs", "--json"]))[0].verification, true);
  const report = JSON.parse(run(["stats", "--json"]));
  assert.equal(report.checks, 0);
  assert.equal(report.verificationEvents, 1);
});

test("temporary checkouts stay inspectable without inflating everyday activity", t => {
  const { log, run } = fixture(t);
  log([
    { environment: "temporary", stage: "staged", scope: "global", outcome: "fail" },
    { environment: "workspace", project: "checkout", changed: 2,
      coverage: { paths: 3, checked: 1, crossRepo: true } },
    { environment: "workspace", verification: true },
    { project: "checkout" },
  ]);
  const stats = JSON.parse(run(["stats", "--json"]));
  assert.equal(stats.checks, 2);
  assert.equal(stats.workspaceEvents, 1);
  assert.equal(stats.unclassifiedEvents, 1);
  assert.equal(stats.temporaryEvents, 1);
  assert.equal(stats.gitBlocked, 0);
  assert.equal(stats.coverage.checked, 1);
  assert.equal(stats.coverage.unchangedOrIgnored, 1);
  assert.equal(stats.coverage.excluded, 1);
  assert.equal(stats.coverage.crossRepoPaths, 3);
  assert.equal(JSON.parse(run(["stats", "--cwd", ".", "--json"])).gitBlocked, 1);
  assert.equal(JSON.parse(run(["logs", "--json"])).length, 4);
});
