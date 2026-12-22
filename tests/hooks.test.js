import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
  assert.match(entries[5].files[0].nonWhitespaceHash, /^[a-f0-9]{64}$/);
  assert.equal(entries[4].observations[0].formatOnlySuspected, undefined);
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

test("Stop logs generated output without requesting a repair", t => {
  const { cwd, write, hook, run } = fixture(t);
  const content = "/* Code generated by catalog. DO NOT EDIT. */\na\nb\n";
  write("new.ts", content);
  const changes = { "new.ts": { type: "add", content } };
  const item = { type: "FileChange", status: "completed", changes };
  write("log.jsonl", JSON.stringify({ type: "event_msg", payload: { type: "item_completed", turn_id: "A", item } }));
  const result = hook("codex", { turn_id: "A", stop_hook_active: false, transcript_path: path.join(cwd, "log.jsonl") });
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /Generated output.*Do not hand-edit/);
  const [event] = JSON.parse(run("logs", "--json").stdout);
  assert.equal(event.outcome, "warn");
  assert.equal(event.requested, 0);
  assert.equal(event.files[0].generated, "header");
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
  assert.match(response.reason, /New file, 1 over/);
  assert.match(response.reason, /simplify the new logic/);
  assert.doesNotMatch(response.reason, /For legacy growth/);
  assert.match(response.reason, /generated or bundled output/);
  assert.match(response.reason, /Ask the user before any exception/);
  assert.doesNotMatch(response.reason, /old\.ts|unrelated\.ts/);
  assert.match(response.reason, /natural boundary/);
  assert.match(response.reason, /Do not join lines, delete useful comments or split files mechanically/);
  assert.match(response.reason, /keep the readable version and briefly explain/);
  assert.match(response.reason, /normal spacing between functions/);
  assert.match(response.reason, /dense one-liners/);
  assert.match(response.reason, /check how callers load and bundle it/);
  assert.match(response.reason, /existing tests after the last edit/);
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
  const prompt = check(source + "d\n");
  assert.match(prompt, /3 → 4 lines \(allowed 3\).*Legacy growth \(\+1\)/);
  assert.match(prompt, /small, safe simplification near the edit/);
  assert.doesNotMatch(prompt, /For new files/);
  assert.equal(check("a\nb\nd\n"), undefined);
  assert.equal(check("a\nb\n"), undefined);
});

test("a file at its exact override limit gets first-crossing advice alongside legacy growth", t => {
  const { cwd, write } = fixture(t);
  write(".ratchet.json", '{"limit":1,"overrides":[{"files":["old.ts"],"limit":2}]}');
  write("legacy.ts", source + "d\n");
  const prompt = review([
    { path: "old.ts", before: "a\nb\n", after: source },
    { path: "legacy.ts", before: source, after: source + "d\n" },
  ], cwd, false);
  assert.match(prompt, /old\.ts.*First crossing \(\+1\)/);
  assert.match(prompt, /legacy\.ts.*Legacy growth/);
  assert.equal(prompt.match(/Ask the user/g).length, 1);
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
  register({ on(name, fn) { if (name === "session_stop") stop = fn; } });
  const reply = stop({ messages, stop_hook_active: false }, { cwd });
  assert.equal(reply.continue, true);
  assert.doesNotMatch(reply.additionalContext, /unrelated\.ts/);
  assert.equal(stop({ messages, stop_hook_active: true }, { cwd }), undefined);
});

test("OMP joins nested native writes and edits only to their own session and current eval", t => {
  const { cwd, write } = fixture(t);
  const handlers = {};
  register({ on(name, fn) { handlers[name] = fn; } });
  const context = id => ({ cwd, sessionManager: { getSessionId: () => id } });
  const result = {
    toolName: "write", parentToolCallId: "parent", toolCallId: "child",
    input: { content: source }, details: { resolvedPath: path.join(cwd, "new.ts") },
  };
  const parent = { role: "toolResult", toolName: "eval", toolCallId: "parent" };
  const stop = (id, messages = [{ role: "user" }, parent]) =>
    handlers.session_stop({ messages, session_id: id }, context(id))?.additionalContext;

  handlers.tool_result(result, context("a"));
  handlers.tool_result({ ...result, toolName: "edit", details: {
    perFileResults: [{ path: "old.ts", oldText: "a\nb\n", newText: source }],
  } }, context("a"));
  assert.equal(stop("b"), undefined);
  const reason = stop("a");
  assert.match(reason, /new\.ts/);
  assert.match(reason, /old\.ts/);
  assert.equal(stop("a"), undefined);

  for (const fields of [{ isError: true }, { parentToolCallId: "other" }, { parentToolCallId: undefined }]) {
    handlers.tool_result({ ...result, ...fields }, context("a"));
    assert.equal(stop("a"), undefined);
  }
  handlers.tool_result(result, context("a"));
  assert.equal(stop("a", [parent, { role: "user" }]), undefined);
  handlers.tool_result(result, context("a"));
  handlers.before_agent_start({}, context("a"));
  assert.equal(stop("a"), undefined);

  handlers.tool_result(result, context("a"));
  write("new.ts", "x\ny\nz\n");
  assert.equal(stop("a"), undefined);
  handlers.tool_result({ ...result, input: { content: "x\ny\nz\n" } }, context("a"));
  assert.equal(stop("a", [{ role: "user" }, { ...parent, isError: true }]), undefined);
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

test("Antigravity replays a prior full write before the current edit", t => {
  const { cwd, write, hook, run } = fixture(t);
  write(".ratchet.json", '{"limit":3,"mode":"refactor"}');
  const event = { hookEventName: "Stop", transcriptPath: path.join(cwd, "agy.jsonl"), fullyIdle: true,
    terminationReason: "NO_TOOL_CALL", executionNum: 0 };
  write("old.ts", "a\nb\nc\nd\n");
  const rows = [
    { type: "USER_INPUT", step_index: 0 },
    { type: "PLANNER_RESPONSE", step_index: 1, status: "DONE",
      tool_calls: [{ name: "write_file", args: { Path: "old.ts", Overwrite: "true", Content: "a\nb\nc\n" } }] },
    { type: "GENERIC", step_index: 2, status: "DONE", content: "Created file." },
    { type: "USER_INPUT", step_index: 3 },
    { type: "PLANNER_RESPONSE", step_index: 4, status: "DONE",
      tool_calls: [{ name: "edit_file", args: { Path: "old.ts", Target: "c", Replacement: "c\nd" } }] },
    { type: "GENERIC", step_index: 5, status: "DONE", content: "Made 1 replacement in old.ts" },
  ];
  write("agy.jsonl", rows.map(row => JSON.stringify(row)).join("\n"));
  assert.equal(JSON.parse(hook("antigravity", event).stdout).decision, "continue");
  const [logged] = JSON.parse(run("logs", "--limit", "1", "--json").stdout);
  assert.equal(logged.outcome, "repair-requested");
  assert.deepEqual(logged.coverage.gaps, {});
  const appendRows = [
    { type: "USER_INPUT", step_index: 0 },
    { type: "PLANNER_RESPONSE", step_index: 1, status: "DONE",
      tool_calls: [{ name: "write_file", args: { Path: "old.ts", Append: "true", Content: "a\nb\nc\n" } }] },
    { type: "GENERIC", step_index: 2, status: "DONE", content: "Created file." },
    { type: "USER_INPUT", step_index: 3 },
    { type: "PLANNER_RESPONSE", step_index: 4, status: "DONE",
      tool_calls: [{ name: "edit_file", args: { Path: "old.ts", Target: "c", Replacement: "c\nd" } }] },
    { type: "GENERIC", step_index: 5, status: "DONE", content: "Made 1 replacement in old.ts" },
  ];
  write("agy.jsonl", appendRows.map(row => JSON.stringify(row)).join("\n"));
  assert.equal(hook("antigravity", event).stdout, "");
  write("agy.jsonl", JSON.stringify({ type: "SYSTEM_MESSAGE", source: "SYSTEM", step_index: 0, status: "DONE" }));
  assert.equal(hook("antigravity", event).stdout, "");
  const [sysEvent] = JSON.parse(run("logs", "--limit", "1", "--json").stdout);
  assert.equal(sysEvent.outcome, "no-edits");
  assert.equal(sysEvent.reason, "no-native-edits");
});

function codexStop({ cwd, hook, run, write }) {
  const transcript_path = path.join(cwd, "turn.jsonl");
  return (turn_id, retry, files) => {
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
}

test("rechecks only confirm every original path with matching native edit evidence", t => {
  const repo = fixture(t);
  const { run, write } = repo;
  const stop = codexStop(repo);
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
  assert.deepEqual(fixed.observations, [{ path: "new.ts", before: 3, allowed: 2, after: 1, formatOnlySuspected: false, addedLongLines: 0 }]);
  stop("E", false, { "new.ts": source });
  write(".ratchet.json", '{"limit":20}');
  assert.equal(stop("E", true, { "new.ts": source }).outcome, "unresolved");
  const { repairs } = JSON.parse(run("stats", "--cwd", ".", "--json").stdout);
  assert.deepEqual(repairs, { requested: 4, fixed: 1, unresolved: 1, unknown: 2 });
});

test("Stop flags whitespace-only repairs per file without another continuation", t => {
  const repo = fixture(t);
  const stop = codexStop(repo);
  const initial = { "new.ts": source, "other.ts": source };
  const first = stop("one", false, initial);
  const fixed = stop("one", true, { "new.ts": "a\tb \r\nc\n", "other.ts": "done\n" });
  assert.equal(fixed.outcome, "fixed");
  const signals = Object.fromEntries(fixed.observations.map(item => [item.path, item.formatOnlySuspected]));
  assert.deepEqual(signals, { "new.ts": true, "other.ts": false });
  const { fixedFiles } = JSON.parse(repo.run("stats", "--cwd", ".", "--json").stdout);
  assert.deepEqual(fixedFiles, {
    formatOnlySuspected: 1, contentChanged: 1, unknown: 0,
    longLines: { comparedFiles: 2, affectedFiles: 0, added: 0 },
  });
  assert.match(repo.run("logs").stdout, /new\.ts.*suspected whitespace-only/);
  assert.match(repo.run("stats", "--cwd", ".").stdout, /Suspected whitespace-only\s+1/);
  const next = stop("two", false, initial);
  assert.notEqual(next.files[0].nonWhitespaceHash, first.files[0].nonWhitespaceHash);
});

test("diff-only Stop evidence compares the worktree at each check", t => {
  const { cwd, hook, run, write } = fixture(t);
  const event = { session_id: "patch", turn_id: "one", transcript_path: path.join(cwd, "patch.jsonl") };
  const patch = unified_diff => JSON.stringify({ type: "event_msg", payload: {
    type: "item_completed", turn_id: "one", item: { type: "FileChange", status: "completed",
      changes: { "old.ts": { type: "update", unified_diff } } },
  } });
  const first = patch("@@ -1,2 +1,3 @@\n a\n b\n+c\n");
  write("patch.jsonl", first);
  assert.equal(JSON.parse(hook("codex", { ...event, stop_hook_active: false }).stdout).decision, "block");
  write("old.ts", "a b c\n");
  write("patch.jsonl", first + "\n" + patch("@@ -1,3 +1 @@\n-a\n-b\n-c\n+a b c\n"));
  assert.equal(hook("codex", { ...event, stop_hook_active: true }).stdout, "");
  const [result] = JSON.parse(run("logs", "--json").stdout);
  assert.equal(result.outcome, "fixed");
  assert.equal(result.observations[0].formatOnlySuspected, true);
});

test("a recheck without a valid request fingerprint still passes with an unknown comparison", t => {
  const repo = fixture(t);
  const stop = codexStop(repo);
  for (const hash of [undefined, "truncated"]) {
    const id = hash ?? "legacy";
    const request = stop(id, false, { "new.ts": source });
    const file = path.join(repo.state, "vibe-ratchet", "events-" + request.time.slice(0, 10) + ".jsonl");
    const events = readFileSync(file, "utf8").trimEnd().split("\n");
    request.files[0].nonWhitespaceHash = hash;
    events[events.length - 1] = JSON.stringify(request);
    writeFileSync(file, events.join("\n") + "\n");
    const result = stop(id, true, { "new.ts": "abc" });
    assert.equal(result.outcome, "fixed");
    assert.equal(result.observations[0].formatOnlySuspected, undefined);
  }
  const stats = JSON.parse(repo.run("stats", "--cwd", ".", "--json").stdout);
  assert.deepEqual(stats.fixedFiles, {
    formatOnlySuspected: 0, contentChanged: 0, unknown: 2,
    longLines: { comparedFiles: 0, affectedFiles: 0, added: 0 },
  });
});

test("OMP replays pruned numbered edits across gaps, replacements and successive tool calls", t => {
  const { cwd, write } = fixture(t);
  const handlers = {};
  register({ on(name, fn) { handlers[name] = fn; } });
  const context = { cwd, sessionManager: { getSessionId: () => "pruned" } };
  const first = {
    role: "toolResult", toolName: "edit", toolCallId: "first",
    details: { path: "old.ts", op: "update", snapshotsPruned: true, diff: "-1|a\n+1|x\n+2|y\n 2|b" },
  };
  const second = {
    role: "toolResult", toolName: "edit", toolCallId: "second",
    details: { perFileResults: [{ path: "old.ts", diff: " 1|x\n\n-3|b\n+3|b|c\n+4|d" }] },
  };
  const stop = messages => handlers.session_stop({ session_id: "pruned", messages: [{ role: "user" }, ...messages] }, context);
  write("old.ts", "x\ny\nb|c\nd\n");
  assert.match(stop([first, second]).additionalContext, /old\.ts.*4 lines/);
  handlers.tool_result({ ...first, parentToolCallId: "outer" }, context);
  handlers.tool_result({ ...second, parentToolCallId: "outer" }, context);
  assert.match(stop([{ role: "toolResult", toolName: "eval", toolCallId: "outer" }]).additionalContext, /old\.ts/);

  const multi = { ...first, details: { path: "old.ts", diff: "-1|a\n+1|x\n+2|y\n-2|b\n+3|b|c\n+4|d" } };
  assert.match(stop([multi]).additionalContext, /old\.ts/);
  write("old.ts", "x\ny\nthird-party\nd\n");
  assert.equal(stop([multi]), undefined);
});

test("OMP refuses incomplete, ambiguous or stale numbered evidence even when growth matches", t => {
  const { cwd, write } = fixture(t);
  const check = diff => {
    const messages = [{ role: "user" }, { role: "toolResult", toolName: "edit",
      details: { path: "old.ts", snapshotsPruned: true, diff } }];
    return review(extract({ messages }).edits, cwd, false);
  };
  for (const diff of [
    " 1|a\n 2|wrong\n+3|c", "-2|wrong\n+2|b\n+3|c", "+4|c", "+0|c",
    " 1|a\n 1|a\n+3|c", " 2|b\n+3|c\n... truncated", " 2|b\n+3|wrong", " 2|b\n+3|c\n+3|c",
    " 3|c\n+3|c", "+99999999999999999999|c", " 1|a\n 2|b", " 2|b\n+3|c\n@@ -1 +1 @@",
  ]) assert.equal(check(diff), undefined, diff);
  assert.match(check(" 1|a\n 2|b\n+3|c"), /old\.ts/);
  write("old.ts", "other\nb\nc\n");
  assert.equal(check(" 2|b\n+3|c"), undefined);
});

test("long lines compare occurrences, not just net growth, and never block the retry", t => {
  const repo = fixture(t);
  const stop = codexStop(repo);
  const long = "x".repeat(121);
  const replaced = "y".repeat(123);
  const edge = "😀".repeat(120);
  const request = stop("density", false, {
    "new.ts": [long, replaced, edge, "ok"].join("\n"),
    "other.ts": [edge, long, "short"].join("\n"),
  });
  assert.equal(request.files.find(file => file.path === "new.ts").longLineHashes.length, 2);
  assert.ok(!JSON.stringify(request).includes(long));
  const result = stop("density", true, { "new.ts": long + "\n" + long, "other.ts": long + "  \n" + edge });
  assert.equal(result.outcome, "fixed");
  assert.deepEqual(Object.fromEntries(result.observations.map(item => [item.path, item.addedLongLines])),
    { "new.ts": 1, "other.ts": 0 });
  const stats = JSON.parse(repo.run("stats", "--cwd", ".", "--json").stdout);
  assert.deepEqual(stats.fixedFiles.longLines, { comparedFiles: 2, affectedFiles: 1, added: 1 });
  assert.match(repo.run("logs").stdout, /new lines over 120 chars: 1/);
  assert.match(repo.run("stats", "--cwd", ".").stdout, /1 of 2 compared files/);
  stop("large", false, { "new.ts": (long + "\n").repeat(257) });
  const missing = stop("large", true, { "new.ts": long });
  assert.equal(missing.outcome, "fixed");
  assert.equal(missing.observations[0].addedLongLines, undefined);
});

test("agy replays raw and encoded batches and protects unrelated edits of the same size", t => {
  const { cwd, write, hook, run } = fixture(t);
  const pathName = path.join(cwd, "old.ts");
  const edits = [{ Target: "a", Replacement: "first\nsecond" }, { Target: "b", Replacement: "last" }];
  const event = { hookEventName: "Stop", fullyIdle: true, terminationReason: "NO_TOOL_CALL",
    transcriptPath: path.join(cwd, "agy.jsonl"), executionNum: 0 };
  const receipt = "Applied 2 edits (2 replacements) in " + pathName;
  function check(args, content = receipt) {
    const steps = [
      { type: "USER_INPUT", step_index: 0 },
      { type: "PLANNER_RESPONSE", step_index: 1, status: "DONE", tool_calls: [{ name: "edit_file", args }] },
      { type: "GENERIC", step_index: 2, status: "DONE", content },
    ];
    write("agy.jsonl", steps.map(step => JSON.stringify(step)).join("\n"));
    return hook("antigravity", event).stdout;
  }
  const raw = { Path: pathName, Edits: edits };
  const compact = { Path: JSON.stringify(pathName), Edits: JSON.stringify(edits) };
  write("old.ts", "first\nsecond\nlast\n");
  assert.equal(JSON.parse(check(raw)).decision, "continue");
  assert.equal(JSON.parse(check(compact)).decision, "continue");
  assert.equal(check({ ...compact, Edits: compact.Edits.slice(0, -1) }), "");
  assert.equal(check(raw, "Applied 2 edits (3 replacements) in file"), "");
  write("old.ts", "first\nsecond\nanother\n");
  assert.equal(check(raw), "");
  const { coverage } = JSON.parse(run("stats", "--cwd", ".", "--json").stdout);
  assert.equal(coverage.checked, 5);
  assert.deepEqual(coverage.gaps, { truncated: 1, "batch-unconfirmed": 1, "replay-mismatch": 1 });
});

test("agy can prove a later crossing without taking ownership of earlier overgrowth", t => {
  const { cwd, write, hook, run } = fixture(t);
  const event = { hookEventName: "Stop", fullyIdle: true, terminationReason: "NO_TOOL_CALL",
    transcriptPath: path.join(cwd, "agy.jsonl"), executionNum: 0 };
  const rows = [];
  function turn(Target, Replacement) {
    const step = rows.length;
    rows.push({ type: "USER_INPUT", step_index: step },
      { type: "PLANNER_RESPONSE", step_index: step + 1, status: "DONE",
        tool_calls: [{ name: "edit_file", args: { Path: "old.ts", Edits: [{ Target, Replacement }] } }] },
      { type: "GENERIC", step_index: step + 2, status: "DONE", content: "Applied 1 edit (1 replacement) in old.ts" });
    write("agy.jsonl", rows.map(row => JSON.stringify(row)).join("\n"));
  }
  turn("prior revision", "already committed");
  turn("a", "one");
  turn("b", "two\nthree");
  write("old.ts", "one\ntwo\nthree\n");
  assert.equal(JSON.parse(hook("antigravity", event).stdout).decision, "continue");
  turn("three", "three\nfour");
  write("old.ts", "one\ntwo\nthree\nfour\n");
  assert.equal(hook("antigravity", event).stdout, "");
  const [entry] = JSON.parse(run("logs", "--limit", "1", "--json").stdout);
  assert.deepEqual(entry.coverage.gaps, { "already-over-budget": 1 });
});
