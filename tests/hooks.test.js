import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { extract } from "../dist/adapters/omp.js";
import register from "../dist/adapters/omp-extension.js";
import { review } from "../dist/hooks/runner.js";

const source = "a\nb\nc\n";
process.env.VIBE_RATCHET_LOG = "0";
function fixture(t) {
  const cwd = mkdtempSync(path.join(tmpdir(), "ratchet-stop-"));
  const state = path.join(cwd, ".git", "state");
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const write = (name, data) => writeFileSync(path.join(cwd, name), data);
  const git = (...args) => {
    const p = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false",
      "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd });
    assert.equal(p.status, 0, p.stderr.toString());
  };
  // A global named hook still runs when a fixture redirects core.hooksPath.
  process.env.GIT_CONFIG_GLOBAL = path.join(cwd, ".git", "test-global-config");
  process.env.XDG_CONFIG_HOME = path.join(cwd, ".git", "test-config");
  git("init", "-q");
  mkdirSync(state);
  const env = { ...process.env, XDG_STATE_HOME: state, VIBE_RATCHET_LOG: "1" };
  write(".ratchet.json", '{"limit":2,"mode":"refactor"}');
  write("old.ts", "a\nb\n");
  write("legacy.ts", source);
  git("add", ".");
  git("commit", "-qm", "baseline");
  write("old.ts", source);
  write("unrelated.ts", source);
  write("new.ts", source);
  const cli = path.resolve(import.meta.dirname, "../dist/cli.js");
  const hook = (agent, event) => spawnSync(process.execPath, [cli, "hook", agent], {
    input: JSON.stringify({ cwd, ...event }), cwd, env, encoding: "utf8",
  });
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: "utf8" });
  return { cwd, write, hook, run, state };
}

test("logs correlate Stop and recheck without storing edit contents or raw session IDs", t => {
  const { cwd, write, hook, run } = fixture(t);
  const data = "private source\nb\nc\n";
  const changes = { "new.ts": { type: "add", content: data } };
  const item = { type: "FileChange", status: "completed", changes };
  const event = { session_id: "private_session", turn_id: "A", transcript_path: path.join(cwd, "log.jsonl") };
  write("new.ts", data);
  write("log.jsonl", JSON.stringify({ type: "event_msg", payload: { type: "item_completed", turn_id: "A", item } }));
  assert.equal(JSON.parse(hook("codex", { ...event, stop_hook_active: false }).stdout).decision, "block");
  hook("codex", { ...event, stop_hook_active: true });
  write("new.ts", "done\n");
  hook("codex", { ...event, stop_hook_active: true });
  write("log.jsonl", "{");
  hook("codex", event);
  assert.equal(run("--staged").status, 0);
  assert.equal(run("--base", "missing").status, 2);
  const raw = run("logs", "--json").stdout;
  assert.doesNotMatch(raw, /private_session|private source|log\.jsonl/);
  const entries = JSON.parse(raw);
  assert.deepEqual(entries.map(e => e.outcome),
    ["error", "pass", "error", "unknown", "unresolved", "repair-requested"]);
  assert.equal(entries[2].error, "transcript");
  assert.equal(entries[3].reason, "no-matching-request");
  assert.equal(entries[4].repairId, entries[5].repairId);
  assert.equal(entries[5].scope, "project");
  assert.ok(entries[5].durationMs >= 0);
  assert.ok(entries[5].version);
  assert.equal(entries[3].session, entries[5].session);
  assert.equal(entries[5].files[0].requested, true);
  assert.equal(entries[5].files[0].allowed, 2);
  assert.equal(JSON.parse(run("logs", "--limit", "1", "--json").stdout).length, 1);
  assert.equal(run("logs", "--limit", "0").status, 2);
  assert.match(run("logs").stdout, /codex .*repair-requested/);
});

test("one local history can be filtered by exact worktree", t => {
  const { cwd, run } = fixture(t);
  const other = fixture(t);
  run("--staged");
  run("--cwd", other.cwd, "--files", "new.ts");
  assert.equal(JSON.parse(run("logs", "--json").stdout).length, 2);
  const scoped = JSON.parse(run("logs", "--cwd", cwd, "--json").stdout);
  assert.deepEqual(scoped.map(entry => entry.stage), ["staged"]);
  assert.equal(scoped[0].project, path.basename(cwd));
});

test("a non-writable log target cannot suppress a check or redirect the log", t => {
  const { cwd, run, state } = fixture(t);
  symlinkSync(cwd, path.join(state, "vibe-ratchet"), "junction");
  const result = run("--files", "new.ts", "--json");
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).violations.length, 1);
  assert.match(result.stderr, /local check log/);
});

test("the Stop decision only covers attributable growth, with at most one request to continue", t => {
  const { cwd, write, hook } = fixture(t);
  const file = path.join(cwd, "log.jsonl");
  const changes = { "new.ts": { type: "add", content: source } };
  const item = { type: "FileChange", status: "completed", changes };
  write("log.jsonl", JSON.stringify({ type: "event_msg", payload: { type: "item_completed", turn_id: "A", item } }));
  const event = { turn_id: "A", transcript_path: file, stop_hook_active: false };
  const first = hook("codex", event);
  const response = JSON.parse(first.stdout);
  assert.equal(response.decision, "block");
  assert.match(response.reason, /new\.ts.*allowed 2/);
  assert.doesNotMatch(response.reason, /old\.ts|unrelated\.ts/);
  assert.match(response.reason, /natural boundary/);
  const second = hook("codex", { ...event, stop_hook_active: true });
  assert.equal(second.stdout, "");
  assert.match(second.stderr, /still over limit/);
  write("new.ts", "done");
  assert.equal(hook("codex", event).stdout, "");
  write("log.jsonl", "{");
  const broken = hook("codex", event);
  assert.equal(broken.status, 0);
  assert.equal(broken.stdout, "");
  assert.match(broken.stderr, /skipped/);
});

test("a legacy file can shrink and only growth beyond its committed size needs repair", t => {
  const { cwd, write } = fixture(t);
  const check = after => {
    write("legacy.ts", after);
    return review([{ path: "legacy.ts", before: source, after }], cwd, false);
  };
  assert.match(check(source + "d\n"), /3 → 4 lines \(allowed 3\)/);
  assert.equal(check("a\nb\nd\n"), undefined);
  assert.equal(check("a\nb\n"), undefined);
});

test("existing violations, concurrent writes, and uncertain histories cannot cause automatic refactors", t => {
  const { cwd } = fixture(t);
  for (const edit of [
    { before: source, after: source }, { uncertain: true }, { before: "a", after: "different" }, { delta: 2 }, {},
  ]) assert.equal(review([{ path: "old.ts", ...edit }], cwd, false), undefined);
  const patch = "@@ -1,2 +1,3 @@\n a\n b\n+c\n";
  assert.match(review([{ path: "old.ts", diff: patch }], cwd, false), /old\.ts/);
  const added = { path: "new.ts", added: true, after: "a\nb\n" };
  assert.match(review([added, { path: "new.ts", diff: patch }], cwd, false), /new\.ts/);
  assert.equal(review([added, { path: "new.ts", delta: 0 }], cwd, false), undefined);
  assert.equal(review([{ path: "new.ts", after: source }], cwd, false), undefined);
  assert.equal(review([{ path: "old.ts", before: "", after: "x" },
    { path: "old.ts", before: "y", after: source }], cwd, false), undefined);
});

test("OMP checks the latest user request and handles multi-file results and failed calls", t => {
  const { cwd } = fixture(t);
  const result = { role: "toolResult", toolName: "edit",
    details: { perFileResults: [{ path: "new.ts", op: "create" }, { path: "old.ts", oldText: "", newText: source }] } };
  const messages = [
    { role: "user" }, { role: "toolResult", toolName: "write", details: { resolvedPath: "unrelated.ts" } },
    { role: "user" }, { ...result, isError: true }, result,
  ];
  assert.deepEqual(extract({ messages }).edits.map(e => e.path), ["new.ts", "old.ts"]);
  let stop;
  register({ on(name, fn) { assert.equal(name, "session_stop"); stop = fn; } });
  const reply = stop({ messages, stop_hook_active: false }, { cwd });
  assert.equal(reply.continue, true);
  assert.doesNotMatch(reply.additionalContext, /unrelated\.ts/);
  assert.equal(stop({ messages, stop_hook_active: true }, { cwd }), undefined);
});

test("Antigravity requires a fully idle normal Stop before continuing", t => {
  const { cwd, write, hook } = fixture(t);
  const event = { hookEventName: "Stop", transcriptPath: path.join(cwd, "log.jsonl"), fullyIdle: true,
    terminationReason: "NO_TOOL_CALL", continuationActive: false, executionNum: 0 };
  write("log.jsonl", [
    { type: "USER_INPUT", step_index: 1 },
    { type: "PLANNER_RESPONSE", step_index: 2, status: "DONE",
      tool_calls: [{ name: "write_file", args: { Path: "new.ts", Content: source } }] },
    { type: "GENERIC", step_index: 3, status: "DONE", content: "Created file." },
  ].map(row => JSON.stringify(row)).join("\n"));
  assert.equal(JSON.parse(hook("antigravity", event).stdout).decision, "continue");
  for (const update of [{ executionNum: 1 }, { continuationActive: true }, { fullyIdle: false },
    { terminationReason: "CANCELLED" }]) {
    assert.equal(hook("antigravity", { ...event, ...update }).stdout, "");
  }
});

test("rechecks only confirm every original path with matching native edit evidence", t => {
  const { cwd, hook, run, write } = fixture(t);
  const transcript_path = path.join(cwd, "turn.jsonl");
  const stop = (turn_id, retry, files) => {
    const changes = {};
    for (const [file, content] of Object.entries(files)) {
      changes[file] = { type: "add", content };
      write(file, content);
    }
    const item = { type: "FileChange", status: "completed", changes };
    write("turn.jsonl", JSON.stringify({ type: "event_msg", payload: { type: "item_completed", turn_id, item } }));
    const result = hook("codex", { transcript_path, session_id: "one", turn_id, stop_hook_active: retry });
    assert.equal(result.status, 0);
    if (retry) assert.equal(result.stdout, "");
    else assert.equal(JSON.parse(result.stdout).decision, "block");
    return JSON.parse(run("logs", "--limit", "1", "--json").stdout)[0];
  };
  const a = stop("A", false, { "new.ts": source });
  const b = stop("B", false, { "new.ts": source, "other.ts": source });
  assert.equal(stop("C", true, { "new.ts": "ok" }).outcome, "unknown");
  const partial = stop("B", true, { "new.ts": "fixed" });
  assert.equal(partial.repairId, b.repairId);
  assert.equal(partial.outcome, "unknown");
  const unrelated = stop("A", true, { "other.ts": "ok" });
  assert.equal(unrelated.outcome, "unknown");
  assert.equal(unrelated.repairId, a.repairId);
  stop("D", false, { "new.ts": source });
  const fixed = stop("D", true, { "new.ts": "ok" });
  assert.equal(fixed.outcome, "fixed");
  assert.deepEqual(fixed.observations, [{ path: "new.ts", before: 3, allowed: 2, after: 1 }]);
  stop("E", false, { "new.ts": source });
  write(".ratchet.json", '{"limit":20}');
  assert.equal(stop("E", true, { "new.ts": source }).outcome, "unresolved");
  const { repairs } = JSON.parse(run("stats", "--json").stdout);
  assert.deepEqual(repairs, { requested: 4, fixed: 1, unresolved: 1, unknown: 2 });
});
