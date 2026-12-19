import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { extract as codexTurn } from "../dist/adapters/codex.js";
import { extract as claudeTurn } from "../dist/adapters/claude.js";
import { extract as agyTurn } from "../dist/adapters/antigravity.js";

const codex = event => codexTurn(event).edits;
const claude = event => claudeTurn(event).edits;
const agy = event => agyTurn(event).edits;

function transcript(t, rows) {
  const dir = mkdtempSync(path.join(tmpdir(), "ratchet-adapter-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "session.jsonl");
  writeFileSync(file, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  return file;
}

test("Codex only accepts completed FileChange items from this turn and thread", t => {
  function fileChange(turn_id, thread_id, status, changes) {
    const item = { type: "FileChange", status, changes };
    return { type: "event_msg", payload: { type: "item_completed", thread_id, turn_id, item } };
  }
  const added = { "new.ts": { type: "add", content: "source\n" } };
  const file = transcript(t, [
    fileChange("old", "current", "completed", added),
    fileChange("now", "fork", "completed", added),
    fileChange("now", "current", "failed", added),
    { type: "compacted" },
    fileChange("now", "current", "completed", {
      ...added, "deleted.ts": { type: "delete" },
      "old.ts": { type: "update", move_path: "renamed.ts", unified_diff: "patch" },
    }),
  ]);
  const event = { session_id: "current", transcript_path: file };
  assert.throws(() => codex(event), /turn ID/);
  assert.deepEqual(codex({ ...event, turn_id: "now" }), [
    { path: "new.ts", added: true, before: null, after: "source\n" },
    { path: "renamed.ts", diff: "patch" },
  ]);
});

function tool(id, name, input) {
  return { type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } };
}

function result(id, toolUseResult, is_error = false) {
  const block = { type: "tool_result", tool_use_id: id, is_error };
  return { type: "user", message: { content: [block] }, toolUseResult };
}

test("Claude distinguishes user prompts from results and compaction, and joins successful edits by ID", t => {
  const file = transcript(t, [
    { type: "user", message: { content: "old" } },
    tool("old", "Write", { file_path: "old.ts" }),
    result("old", { type: "create" }),
    { type: "user", message: { content: [{ type: "text", text: "now" }] } },
    tool("bad", "Edit", { file_path: "failed.ts" }),
    tool("create", "Write", { file_path: "created.ts", content: "new" }),
    { type: "user", isMeta: true, message: { content: "meta" } },
    result("create", { type: "create" }),
    result("bad", null, true),
    { type: "user", isCompactSummary: true, message: { content: "summary" } },
    tool("change", "Edit", { file_path: "file.ts", old_string: "x", new_string: "$&", replace_all: true }),
    result("change", { originalFile: "x x", filePath: "file.ts" }),
    tool("partial", "Write", { file_path: "partial.ts" }),
  ]);
  assert.deepEqual(claude({ transcript_path: file }), [
    { path: "created.ts", before: null, added: true, after: "new" },
    { path: "file.ts", before: "x x", after: "$& $&" },
  ]);
});

test("Claude flags user-modified actions as uncertain", t => {
  const file = transcript(t, [
    { type: "user", message: { content: "now" } },
    tool("a", "Edit", { file_path: "shared.ts" }),
    result("a", { userModified: true }),
  ]);
  assert.deepEqual(claude({ transcript_path: file }), [{ path: "shared.ts", uncertain: true }]);
});

test("Claude can account for changes when a large original file was omitted", t => {
  const file = transcript(t, [
    { type: "user", message: { content: "now" } },
    tool("a", "Edit", { file_path: "legacy.ts" }),
    result("a", { structuredPatch: [{ oldLines: 3, newLines: 8 }, { oldLines: 8, newLines: 7 }] }),
  ]);
  assert.deepEqual(claude({ transcript_path: file }), [{ path: "legacy.ts", delta: 4 }]);
});

function step(step_index, type, extra) {
  return { step_index, type, status: "DONE", ...extra };
}

test("Antigravity pairs mixed batches by step index and excludes unsuccessful edits", t => {
  const edit = name => ({ name: "edit_file", args: { Path: JSON.stringify(name) } });
  const file = transcript(t, [
    step(0, "USER_INPUT"),
    step(1, "PLANNER_RESPONSE", { tool_calls: [edit("old.ts")] }),
    step(2, "GENERIC"),
    step(3, "USER_INPUT"),
    step(4, "PLANNER_RESPONSE", { tool_calls: [
      { name: "read_file" }, edit("failed.ts"), edit("ok.ts"),
      { name: "write_file", args: { Path: '"new file.ts"', Content: '"new"' } },
      edit("pending.ts"), edit("missing.ts"),
    ] }),
    step(5, "GENERIC"),
    step(7, "GENERIC"),
    step(6, "GENERIC", { status: "ERROR" }),
    step(8, "GENERIC", { content: "Created file." }),
    step(9, "GENERIC", { status: "RUNNING" }),
    step(11, "SYSTEM_MESSAGE"),
  ]);
  assert.deepEqual(agy({ transcriptPath: file }), [
    { path: "ok.ts" }, { path: "new file.ts", before: null, added: true, after: "new" },
  ]);
});

test("Antigravity never treats a missing prompt as a complete turn", t => {
  const file = transcript(t, [step(0, "SYSTEM_MESSAGE"), step(1, "CHECKPOINT")]);
  assert.throws(() => agy({ transcriptPath: file }), /current Antigravity prompt/);
});

test("Antigravity handles raw and JSON arguments, omitting ambiguous or truncated deltas", t => {
  const args = { Path: "/file.ts", Target: "old", Replacement: "new\nline" };
  const encoded = Object.fromEntries(Object.entries(args).map(([k, v]) => [k, JSON.stringify(v)]));
  const calls = [args, encoded, { ...encoded, Target: '"clipped' }, args];
  const file = transcript(t, [
    step(0, "USER_INPUT"),
    step(1, "PLANNER_RESPONSE", { tool_calls: calls.map(args => ({ name: "edit_file", args })) }),
    ...[2, 3, 4].map(index => step(index, "GENERIC", { content: "Made 1 replacement in /file.ts" })),
    step(5, "GENERIC", { content: "Made 2 replacements in /file.ts" }),
  ]);
  assert.deepEqual(agy({ transcriptPath: file }).map(edit => edit.delta), [1, 1, undefined, undefined]);
});

test("agy recovers clipped batch arguments only from the same native call", t => {
  const Edits = [{ Target: "old", Replacement: "新\n值" }];
  const json = JSON.stringify(Edits);
  const prefix = json.slice(0, 18);
  const clipped = prefix + "\n<truncated " + Buffer.byteLength(json.slice(18)) + " bytes>";
  const planner = args => step(1, "PLANNER_RESPONSE", {
    created_at: "time", tool_calls: [{ name: "edit_file", args }],
  });
  const dir = path.dirname(transcript(t, []));
  const event = { transcriptPath: path.join(dir, "transcript.jsonl") };
  const compact = planner({ Path: '"file.ts"', Edits: clipped });
  const receipt = step(2, "GENERIC", { content: "Applied 1 edit (1 replacement) in file.ts" });
  writeFileSync(event.transcriptPath, [step(0, "USER_INPUT"), compact, receipt].map(row => JSON.stringify(row)).join("\n"));
  const full = path.join(dir, "transcript_full.jsonl");
  assert.equal(agy(event)[0].evidenceGap, "truncated");
  const row = planner({ Path: "file.ts", Edits });
  for (const mismatch of [
    { ...row, created_at: "other" }, planner({ Path: "other.ts", Edits }),
    planner({ Path: "file.ts", Edits: [{ Target: "two", Replacement: "different" }] }),
  ]) {
    writeFileSync(full, JSON.stringify(mismatch));
    assert.equal(agy(event)[0].evidenceGap, "truncated");
  }
  writeFileSync(full, JSON.stringify(row));
  const [edit] = agy(event);
  assert.deepEqual(edit.applyPatch(["old"]), ["新", "值"]);
  assert.equal(edit.applyPatch(["old", "old"]), undefined);
});
