import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";

const project = path.resolve(import.meta.dirname, "..");
const cli = path.join(project, "dist/cli.js");

function fixture(t) {
  const home = mkdtempSync(path.join(tmpdir(), "ratchet user's home "));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, "repo");
  mkdirSync(root);
  const env = {
    ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"),
    XDG_CONFIG_HOME: path.join(home, ".config"), XDG_STATE_HOME: path.join(home, "state"), VIBE_RATCHET_LOG: "1",
  };
  function run(command, args, status = 0, cwd = root, input) {
    const result = spawnSync(command, args, { cwd, input, env, encoding: "utf8" });
    assert.equal(result.status, status, result.stderr + result.stdout);
    return result.stdout + result.stderr;
  }
  function write(name, content, mode) {
    const file = path.join(home, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content, { mode });
    return file;
  }
  const read = name => JSON.parse(readFileSync(path.join(home, name), "utf8"));
  const global = (...args) => run(process.execPath, [cli, ...args, "--global"], 0, home);
  const local = (...args) => run(process.execPath, [cli, ...args]);
  const git = (...args) => run("git", args);
  git("init", "-q");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Test");
  function installLocal(...args) {
    mkdirSync(path.join(root, "node_modules"));
    symlinkSync(project, path.join(root, "node_modules/vibe-ratchet"), "junction");
    local("init", ...args);
  }
  return { home, root, run, read, write, global, local, git, installLocal, env };
}

test("global setup outside Git preserves other handlers, detects drift and removes selectively", t => {
  const { home, global, read, run, write } = fixture(t);
  const other = { hooks: { Stop: [{ hooks: [{ type: "command", command: "echo keep" }] }] } };
  write(".codex/hooks.json", JSON.stringify(other));
  const flags = ["--agent", "codex,claude,agy,omp"];
  global("init", ...flags);
  global("init", ...flags);
  global("doctor", ...flags);
  assert.equal(read(".codex/hooks.json").hooks.Stop.length, 2);
  assert.match(read(".claude/settings.json").hooks.Stop[0].hooks[0].command, /hook claude --global$/);
  assert.match(read(".gemini/config/hooks.json")["vibe-ratchet-global"].Stop[0].command, /hook antigravity --global$/);
  const omp = path.join(home, ".omp/agent/extensions/vibe-ratchet-global.ts");
  assert.match(readFileSync(omp, "utf8"), /registerGlobal/);
  global("uninstall", "--agent", "codex");
  assert.deepEqual(read(".codex/hooks.json"), other);
  const original = readFileSync(omp, "utf8");
  writeFileSync(omp, original + "// custom");
  assert.match(run(process.execPath, [cli, "uninstall", "--global"], 2), /modified/);
  assert.ok(read(".claude/settings.json").hooks.Stop.length);
  writeFileSync(omp, original);
  global("uninstall");
  assert.ok(!existsSync(omp));
  assert.deepEqual(read(".codex/hooks.json"), other);
  assert.match(run(process.execPath, [cli, "init", "--global", "--ci", "github"], 2), /project setup/);
});

test("global Stop uses personal settings and defers to an installed local handler", t => {
  const { global, read, run, write, root, home, installLocal, local } = fixture(t);
  write(".config/vibe-ratchet/config.json", '{"limit":2}');
  global("init", "--agent", "codex");
  const command = read(".codex/hooks.json").hooks.Stop[0].hooks[0].command;
  const content = "a\nb\nc\n";
  write("repo/new.ts", content);
  const changes = { "new.ts": { type: "add", content } };
  const item = { type: "FileChange", status: "completed", changes };
  const transcript_path = write("turn.jsonl", JSON.stringify({
    type: "event_msg", payload: { type: "item_completed", turn_id: "a", item },
  }));
  const stop = (cmd, cwd = root) => run("sh", ["-c", cmd], 0, cwd,
    JSON.stringify({ cwd, transcript_path, turn_id: "a", stop_hook_active: false }));
  assert.equal(stop(command, home), "");
  assert.equal(JSON.parse(stop(command)).decision, "block");
  installLocal("--agent", "codex");
  assert.equal(stop(command), "");
  const localCommand = read("repo/.codex/hooks.json").hooks.Stop[0].hooks[0].command;
  assert.equal(JSON.parse(stop(localCommand)).decision, "block");
  assert.equal(JSON.parse(local("logs", "--json")).length, 2);
  local("uninstall", "--agent", "codex");
  assert.equal(JSON.parse(stop(command)).decision, "block");
});

test("inherited Codex Stop and global Stop share a linked worktree check even when delivery order changes", async t => {
  const { home, root, git, installLocal, global, read, write, local, env } = fixture(t);
  git("commit", "--allow-empty", "-qm", "base");
  const cwd = path.join(home, "linked");
  git("worktree", "add", "-q", "--detach", cwd);
  global("init", "--agent", "codex");
  installLocal("--agent", "codex");
  symlinkSync(path.join(root, "node_modules"), path.join(cwd, "node_modules"), "junction");
  write("linked/.ratchet.json", '{"limit":2}');
  const inherited = read("repo/.codex/hooks.json").hooks.Stop[0].hooks[0].command;
  const personal = read(".codex/hooks.json").hooks.Stop[0].hooks[0].command;
  assert.equal(existsSync(path.join(cwd, ".codex/hooks.json")), false);

  function stop(turn, retry = false, session = "S") {
    const content = retry ? "ok\n" : "a\nb\nc\n";
    const file = write("linked/new.ts", content);
    const changes = { [file]: { type: "add", content } };
    const item = { type: "FileChange", status: "completed", changes };
    const transcript_path = write("turn.jsonl", JSON.stringify({ type: "event_msg",
      payload: { type: "item_completed", turn_id: turn, item } }));
    const input = JSON.stringify({ cwd, transcript_path, session_id: session, turn_id: turn, stop_hook_active: retry });
    return async command => {
      const result = promisify(execFile)("sh", ["-c", command], { cwd, env });
      result.child.stdin.end(input);
      return (await result).stdout;
    };
  }

  const first = stop("first");
  assert.equal(JSON.parse(await first(personal)).decision, "block");
  assert.equal(await first(inherited), "");
  const retry = stop("first", true);
  assert.equal(await retry(inherited), "");
  assert.equal(await retry(personal), "");
  const [fixed, request, ...others] = JSON.parse(local("logs", "--json"));
  assert.equal(others.length, 0);
  assert.equal(fixed.outcome, "fixed");
  assert.equal(fixed.repairId, request.repairId);
  assert.equal(JSON.parse(await stop("next")(inherited)).decision, "block");
  assert.equal(JSON.parse(await stop("next", false, "other")(personal)).decision, "block");

  const parallel = stop("parallel");
  const replies = await Promise.all([parallel(personal), parallel(inherited)]);
  assert.deepEqual(replies.filter(Boolean).map(reply => JSON.parse(reply).decision), ["block"]);
  assert.equal(JSON.parse(local("logs", "--json")).length, 5);

  env.VIBE_RATCHET_LOG = "0";
  const expired = write("state/vibe-ratchet/codex-stops/" + "a".repeat(64), "");
  utimesSync(expired, 1, 1);
  const silent = stop("no-log");
  assert.equal(JSON.parse(await silent(inherited)).decision, "block");
  assert.equal(await silent(personal), "");
  assert.equal(existsSync(expired), false);
  assert.equal(JSON.parse(local("logs", "--json")).length, 5);
});

test("project rules replace personal rules and branch checks ignore personal settings", t => {
  const { write, global, local, git, run } = fixture(t);
  write(".config/vibe-ratchet/config.json", '{"limit":2,"exclude":["ignored.ts"]}');
  assert.equal(JSON.parse(global("config")).config.limit, 2);
  write("repo/file.ts", "1\n2\n3\n");
  assert.match(run(process.execPath, [cli], 1), /allowed 2/);
  git("add", "file.ts");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD").trim();
  write("repo/file.ts", "1\n2\n3\n4\n");
  git("commit", "-qam", "grow");
  assert.match(local("--base", base), /default limit 800/);
  write("repo/package.json", '{"ratchet":{"limit":3}}');
  assert.equal(JSON.parse(local("config")).file, "package.json");
  write("repo/.ratchet.json", '{"limit":4,"mode":"safe"}');
  write("repo/ignored.ts", "1\n2\n3\n4\n5\n");
  assert.equal(JSON.parse(local("config")).file, ".ratchet.json");
  assert.match(run(process.execPath, [cli], 1), /ignored.ts.*allowed 4/);
  write(".config/vibe-ratchet/config.json", '{"limit":0}');
  assert.equal(JSON.parse(local("config")).config.limit, 4);
  assert.match(run(process.execPath, [cli, "config", "--global"], 2), /positive integer/);
});

test("named Git hook coexists with a custom hook, checks the first index, and yields to project setup", t => {
  const { run, git, global, local, write, installLocal } = fixture(t);
  git("config", "core.hooksPath", ".githooks");
  write("repo/.githooks/pre-commit", "#!/bin/sh\necho keep\n", 0o755);
  if (!git("help", "--config").includes("hook.<friendly-name>.event")) {
    assert.match(run(process.execPath, [cli, "init", "--global", "--git"], 2), /lacks named hooks/);
    assert.match(git("hook", "run", "pre-commit"), /keep/);
    return;
  }
  global("init", "--git");
  global("init", "--git");
  global("doctor", "--git");
  write("repo/first.ts", "a\n".repeat(801));
  git("add", "first.ts");
  write("repo/first.ts", "a\n");
  const blocked = run("git", ["commit", "-qm", "too large"], 1);
  assert.match(blocked, /801 lines/);
  assert.match(blocked, /includeIf/);
  assert.match(blocked, /hook\.vibe-ratchet\.enabled=false/);
  assert.match(blocked, /GIT_CONFIG_GLOBAL=\/dev\/null/);
  git("add", "first.ts");
  assert.match(git("commit", "-qm", "first"), /keep/);
  installLocal("--git");
  const before = JSON.parse(local("logs", "--json")).length;
  assert.match(git("hook", "run", "pre-commit"), /keep/);
  assert.equal(JSON.parse(local("logs", "--json")).length, before + 1);
  global("uninstall", "--git");
  assert.equal(git("config", "core.hooksPath").trim(), ".githooks");
  assert.doesNotMatch(git("hook", "list", "pre-commit"), /vibe-ratchet/);
  local("doctor", "--git");
});

test("bare init --global installs only detected agents and requires --git or --all for global Git", t => {
  const { home, write, git, run, env } = fixture(t);
  const binDir = path.join(home, "bin");
  mkdirSync(binDir, { recursive: true });
  write("bin/codex", "#!/bin/sh\nexit 0\n", 0o755);
  const isolatedEnv = { ...env, PATH: binDir + path.delimiter + env.PATH };
  const exec = (args, status = 0) => {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: home, env: isolatedEnv, encoding: "utf8" });
    assert.equal(result.status, status, result.stderr + result.stdout);
    return result.stdout + result.stderr;
  };
  const out = exec(["init", "--global"]);
  assert.match(out, /^codex\s+installed/m);
  assert.doesNotMatch(out, /^git\s+installed/m);
  run("git", ["config", "--global", "--get-regexp", "^hook\\.vibe-ratchet\\."], 1);
  if (git("help", "--config").includes("hook.<friendly-name>.event")) {
    const withAll = exec(["init", "--global", "--all"]);
    assert.match(withAll, /^git\s+installed/m);
    assert.match(withAll, /includeIf/);
    assert.match(git("hook", "list", "pre-commit"), /vibe-ratchet/);
  }
});

test("doctor --global recognizes includeIf Git hooks, flags drift or duplicates, and init/uninstall leave them intact", t => {
  const { home, write, git, global, run } = fixture(t);
  if (!git("help", "--config").includes("hook.<friendly-name>.event")) return;
  // Install top-level once to capture the exact canonical command line, then move it to an includeIf file.
  global("init", "--git");
  const cmd = git("config", "--global", "--get", "hook.vibe-ratchet.command").trim();
  global("uninstall", "--git");

  const hookFile = write(".config/vibe-ratchet/gitconfig", [
    '[hook "vibe-ratchet"]',
    "\tcommand = " + cmd,
    "\tevent = pre-commit",
    "",
  ].join("\n"));
  write(".gitconfig-work", "[user]\n\tname = Work\n");
  write(".gitconfig", [
    '[includeIf "gitdir:~/work/"]',
    "\tpath = ~/.gitconfig-work",
    '[includeIf "gitdir:~/missing/"]',
    "\tpath = ~/.gitconfig-does-not-exist",
    '[includeIf "gitdir:~/personal/"]',
    "\tpath = ~/.config/vibe-ratchet/gitconfig",
    '[includeIf "gitdir:~/work/"]',
    "\tpath = .config/vibe-ratchet/gitconfig",
    "",
  ].join("\n"));

  // 1. doctor --global and doctor --global --git report installed with deduplicated includeIf scopes.
  const docAll = global("doctor");
  assert.match(docAll, /^git\s+installed\s+\.config[\\/]vibe-ratchet[\\/]gitconfig \(includeIf: gitdir:~\/personal\/, gitdir:~\/work\/\)/m);
  const docGit = global("doctor", "--git");
  assert.match(docGit, /^git\s+installed\s+\.config[\\/]vibe-ratchet[\\/]gitconfig/m);

  // 2. init --global --git does not write a duplicate top-level hook into ~/.gitconfig.
  const initOut = global("init", "--git");
  assert.match(initOut, /already configured via includeIf/);
  run("git", ["config", "--global", "--get-regexp", "^hook\\.vibe-ratchet\\."], 1);

  // 3. uninstall --global skips manual includeIf without deleting the file.
  const uninstallOut = global("uninstall");
  assert.match(uninstallOut, /^git\s+manual\s+\.config[\\/]vibe-ratchet[\\/]gitconfig/m);
  assert.match(uninstallOut, /Skipped manually configured includeIf Git hook/);
  assert.ok(existsSync(hookFile));

  // 4. Stale command inside the includeIf target reports drift and blocks init.
  const validContent = readFileSync(hookFile, "utf8");
  writeFileSync(hookFile, validContent.replace("hook git --global", "hook git --stale"));
  assert.match(run(process.execPath, [cli, "doctor", "--global", "--git"], 1, home), /^git\s+drift\s+\.config[\\/]vibe-ratchet[\\/]gitconfig/m);
  assert.match(run(process.execPath, [cli, "init", "--global", "--git"], 2, home), /modified/);

  // 5. Restoring valid includeIf plus adding a top-level hook reports duplicate drift.
  writeFileSync(hookFile, validContent);
  git("config", "--global", "hook.vibe-ratchet.command", cmd);
  git("config", "--global", "hook.vibe-ratchet.event", "pre-commit");
  assert.match(run(process.execPath, [cli, "doctor", "--global", "--git"], 1, home), /^git\s+drift\s+git config --global hook\.vibe-ratchet \(duplicates /m);
});

// Exercise the real CLI prompt with terminal streams in an isolated child.
function confirmOnce(repo, names, answer = "yes") {
  const script = [
    'import { pathToFileURL } from "node:url";',
    'process.stdin.isTTY = process.stdout.isTTY = true;',
    'await import(pathToFileURL(process.argv[1]));',
  ].join("\n");
  return repo.run(process.execPath, ["--input-type=module", "-e", script, cli, "allow-once", "--", ...names],
    answer === "yes" ? 0 : 1, repo.root, answer + "\n");
}

test("one-time approval applies only to the chosen staged version at the next project hook", t => {
  const repo = fixture(t);
  const { run, root, write, local, git, installLocal } = repo;
  const name = "scripts/build output.js";
  write("repo/.ratchet.json", '{"limit":2}');
  git("add", ".ratchet.json");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD").trim();
  write("repo/.git/hooks/pre-commit", "#!/bin/sh\necho other-hook\n", 0o755);
  installLocal("--git");
  write("repo/" + name, "a\nb\nc\n");
  git("add", name);
  write("repo/" + name, "unstaged\n");
  assert.match(run(process.execPath, [cli, "allow-once", name], 2, root, "yes\n"), /interactive terminal/);
  assert.match(run(process.execPath, [cli, "allow-once", "*.js"], 2), /repository-relative/);
  assert.match(confirmOnce(repo, [name], ""), /Cancelled/);
  const blocked = run("git", ["commit", "-qm", "blocked"], 1);
  assert.match(blocked, /ask the user/i);
  assert.match(blocked, /Leave the changes staged and stop/);
  assert.match(blocked, /Never bypass Git hooks/);
  assert.match(blocked, /allow-once/);
  assert.match(confirmOnce(repo, [name]), /3\/2 lines/);
  assert.doesNotMatch(run(process.execPath, [cli, "--staged"], 1), /applied/);
  const output = git("commit", "-qm", "approved");
  assert.match(output, /other-hook/);
  assert.match(output, /one-time exception applied/);
  assert.equal(git("show", "HEAD:" + name), "a\nb\nc\n");
  assert.match(run(process.execPath, [cli, "--base", base], 1), /build output/);
  const stats = JSON.parse(local("stats", "--cwd", ".", "--json"));
  assert.equal(stats.approvedFiles, 1);
  assert.equal(stats.exemptedFiles, 1);
  assert.equal(stats.gitBlocked, 1);
  assert.equal(stats.checks, 4);
  const logs = JSON.parse(local("logs", "--json"));
  assert.equal(logs[1].files[0].exception, true);
  assert.equal(logs[1].violations, 0);
  assert.equal(logs[3].stage, "approval");
});

test("changing the staged bytes or baseline invalidates an approval, even with equal line counts", t => {
  const repo = fixture(t);
  const { run, write, git, installLocal } = repo;
  installLocal("--git");
  write(".config/vibe-ratchet/config.json", '{"limit":2}');
  write("repo/a.ts", "1\n2\n3\n");
  git("add", "a.ts");
  confirmOnce(repo, ["a.ts"]);
  write("repo/a.ts", "3\n2\n1\n");
  git("add", "a.ts");
  assert.match(run("git", ["commit", "-qm", "different"], 1), /no longer matches/);
  write("repo/a.ts", "1\n2\n3\n");
  git("add", "a.ts");
  assert.doesNotMatch(run("git", ["commit", "-qm", "replay"], 1), /applied/);
  confirmOnce(repo, ["a.ts"]);
  const tree = git("mktree").trim();
  const parent = git("commit-tree", tree, "-m", "new base").trim();
  git("update-ref", "HEAD", parent);
  assert.match(run("git", ["commit", "-qm", "new baseline"], 1), /no longer matches/);
});

test("approval never waives another file and cannot be replayed after a failed check", t => {
  const repo = fixture(t);
  const { run, write, git, global, installLocal } = repo;
  if (git("help", "--config").includes("hook.<friendly-name>.event")) global("init", "--git");
  else installLocal("--git");
  for (const file of ["a.ts", "b.ts"]) write("repo/" + file, "x\n".repeat(801));
  git("add", "a.ts", "b.ts");
  confirmOnce(repo, ["a.ts"]);
  const blocked = run("git", ["commit", "-qm", "mixed"], 1);
  assert.match(blocked, /exception applied to "a.ts"/);
  assert.match(blocked, /"b.ts": new/);
  assert.match(run("git", ["commit", "-qm", "retry"], 1), /"a.ts": new/);
  confirmOnce(repo, ["a.ts", "b.ts"]);
  assert.equal(git("commit", "-qm", "approved").match(/exception applied/g).length, 2);
});

test("expired approvals fail closed and concurrent pre-commit checks can only claim once", async t => {
  const repo = fixture(t);
  const { home, write, git, run, root, env, installLocal } = repo;
  installLocal("--git");
  write("repo/a.ts", "a\n".repeat(801));
  git("add", "a.ts");
  confirmOnce(repo, ["a.ts"]);
  const dir = path.join(home, "state/vibe-ratchet");
  const name = readdirSync(dir).find(name => name.startsWith("allow-once-"));
  const pending = path.join(dir, name);
  const approval = JSON.parse(readFileSync(pending, "utf8"));
  assert.doesNotMatch(JSON.stringify(approval), /a\.ts/);
  writeFileSync(pending, JSON.stringify({ ...approval, expires: Date.now() - 1 }));
  assert.match(run("git", ["hook", "run", "pre-commit"], 1), /expired/);
  assert.equal(existsSync(pending), false);
  confirmOnce(repo, ["a.ts"]);
  const invoke = () => promisify(execFile)("git", ["hook", "run", "pre-commit"], { cwd: root, env });
  const results = await Promise.allSettled([invoke(), invoke()]);
  const success = results.find(result => result.status === "fulfilled");
  const failure = results.find(result => result.status === "rejected");
  assert.match(success.value.stderr, /one-time exception applied/);
  assert.match(failure.reason.stderr, /vibe-ratchet FAIL/);
});

test("linked worktrees with shared project and global hooks use only their own approval once", t => {
  const repo = fixture(t);
  const { home, root, git, write, run, global, installLocal } = repo;
  git("commit", "--allow-empty", "-qm", "base");
  const cwd = path.join(home, "linked");
  git("worktree", "add", "-q", "--detach", cwd);
  if (git("help", "--config").includes("hook.<friendly-name>.event")) global("init", "--git");
  installLocal("--git");
  symlinkSync(path.join(root, "node_modules"), path.join(cwd, "node_modules"), "junction");
  for (const dir of [root, cwd]) {
    write(path.join(path.basename(dir), "a.ts"), "x\n".repeat(801));
    run("git", ["add", "a.ts"], 0, dir);
  }
  confirmOnce(repo, ["a.ts"]);
  assert.match(run("git", ["commit", "-qm", "wrong tree"], 1, cwd), /vibe-ratchet FAIL/);
  confirmOnce({ ...repo, root: cwd }, ["a.ts"]);
  assert.match(run("git", ["commit", "-qm", "linked"], 0, cwd), /one-time exception applied/);
  assert.match(git("commit", "-qm", "main"), /one-time exception applied/);
});

test("installed Claude, Antigravity and OMP entries return native repair decisions", t => {
  const { home, root, write, read, global, run, installLocal } = fixture(t);
  const flags = ["--agent", "claude,agy,omp"];
  global("init", ...flags);
  const content = "a\nb\nc\n";
  write("repo/new.ts", content);
  write("repo/.ratchet.json", '{"limit":2}');
  const transcript = (name, rows) => write(name, rows.map(row => JSON.stringify(row)).join("\n"));
  const claude = read(".claude/settings.json").hooks.Stop[0].hooks[0].command;
  const agy = read(".gemini/config/hooks.json")["vibe-ratchet-global"].Stop[0].command;
  const transcript_path = transcript("claude.jsonl", [
    { type: "user", message: { content: "create" } },
    { type: "assistant", message: { content: [
      { type: "tool_use", name: "Write", id: "w", input: { file_path: "new.ts", content } },
    ] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "w" }] }, toolUseResult: { type: "create" } },
  ]);
  const transcriptPath = transcript("agy.jsonl", [
    { step_index: 0, type: "USER_INPUT" },
    { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE",
      tool_calls: [{ name: "write_file", args: { Path: "new.ts", Content: content } }] },
    { step_index: 2, type: "GENERIC", status: "DONE", content: "Created file." },
  ]);
  const stop = cmd => run("sh", ["-c", cmd], 0, root, JSON.stringify({
    cwd: root, transcript_path, transcriptPath, hookEventName: "Stop", stop_hook_active: false,
    fullyIdle: true, terminationReason: "NO_TOOL_CALL",
  }));
  const omp = path.join(home, ".omp/agent/extensions/vibe-ratchet-global.ts");
  const extension = () => run(process.execPath, ["--input-type=module", "-e", [
    'import { pathToFileURL } from "node:url";',
    "const { default: register } = await import(pathToFileURL(process.argv[1]));",
    'const messages = [{ role: "user" }, { role: "toolResult", toolName: "edit", details: { path: "new.ts", op: "create" } }];',
    "register({ on(name, fn) { if (name === \"session_stop\") console.log(fn({ messages }, { cwd: process.cwd() })?.continue); } });",
  ].join("\n"), omp]);
  assert.equal(JSON.parse(stop(claude)).decision, "block");
  assert.equal(JSON.parse(stop(agy)).decision, "continue");
  assert.match(extension(), /true/);
  installLocal(...flags);
  assert.equal(stop(claude), "");
  assert.equal(stop(agy), "");
  assert.match(extension(), /undefined/);
});

test("mode inherits by key, private exceptions work both ways and unset restores the parent", t => {
  const { global, local, git, write, read, run } = fixture(t);
  const config = () => JSON.parse(local("config"));
  assert.equal(config().config.mode, "refactor");
  assert.equal(config().modeSource, "default");
  write(".config/vibe-ratchet/config.json", '{"limit":12,"exclude":["*.ts"]}');
  global("config", "mode", "refactor");
  write("repo/package.json", '{"ratchet":{"limit":7,"exclude":["ignored.ts"]}}');
  assert.deepEqual(config().config, { limit: 7, mode: "refactor", exclude: ["ignored.ts"] });
  const before = git("status", "--porcelain");
  local("config", "mode", "safe");
  assert.match(local("config", "mode"), /safe \(git --local\)/);
  assert.equal(git("status", "--porcelain"), before);
  local("config", "--unset", "mode");
  assert.equal(config().config.mode, "refactor");
  global("config", "mode", "safe");
  local("config", "mode", "refactor");
  assert.equal(config().config.mode, "refactor");
  assert.equal(JSON.parse(global("config")).config.mode, "safe");
  local("config", "--unset", "mode");
  assert.equal(config().config.mode, "safe");
  write("repo/.ratchet.json", '{"mode":"refactor"}');
  assert.equal(config().modeSource, ".ratchet.json");
  assert.equal(config().config.limit, 7);
  local("config", "mode", "safe");
  assert.equal(config().config.mode, "safe");
  assert.match(run(process.execPath, [cli, "config", "mode", "bad"], 2), /safe or refactor/);
  assert.equal(config().config.mode, "safe");
  global("config", "--unset", "mode");
  assert.deepEqual(read(".config/vibe-ratchet/config.json"), { limit: 12, exclude: ["*.ts"] });
});

test("managed Git warns on generated files, blocks mixed source and reads only staged evidence", t => {
  const { write, git, run, local, installLocal } = fixture(t);
  write("repo/.ratchet.json", '{"limit":2}');
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD").trim();
  installLocal("--git");
  const generated = "#!/usr/bin/env node\n// Code generated by catalog. DO NOT EDIT.\nrun();\n";
  write("repo/cli.js", generated);
  write("repo/other.ts", "a\nb\nc\n");
  git("add", "cli.js", "other.ts");
  write("repo/cli.js", "a\nb\nc\n");
  write("repo/other.ts", generated);
  const blocked = run("git", ["commit", "-qm", "mixed"], 1);
  assert.match(blocked, /Warning: "cli.js": new → 3.*generator header/);
  assert.match(blocked, /"other.ts".*Reduce/);
  assert.doesNotMatch(blocked, /null →/);
  git("restore", "--staged", "other.ts");
  assert.match(git("commit", "-qm", "output"), /WARN/);
  assert.equal(JSON.parse(local("--base", base, "--json")).warnings[0].generated, "header");
  const events = JSON.parse(local("logs", "--json"));
  const warning = events.find(e => e.stage === "staged" && e.outcome === "warn");
  assert.equal(warning.files[0].generated, "header");
  assert.equal(warning.files[0].warning, true);
});

test("safe only warns for legacy growth, refactor enforces it, CI uses its baseline mode", t => {
  const { local, global, write, git, run } = fixture(t);
  write("repo/legacy.ts", "a\nb\nc\n");
  write("repo/short.ts", "a\n");
  write("repo/.ratchet.json", '{"limit":2}');
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD").trim();
  write("repo/legacy.ts", "a\nb\nc\nd\n");
  git("add", "legacy.ts");
  const check = (code, ...args) => JSON.parse(run(process.execPath, [cli, "--json", ...args], code));
  assert.equal(check(1).mode, "refactor");
  assert.equal(check(1, "--staged").violations[0].allowed_lines, 3);
  global("config", "mode", "safe");
  assert.equal(check(0, "--staged").warnings.length, 1);
  assert.match(local("--staged"), /WARN.*safe/);
  global("config", "--unset", "mode");
  local("config", "mode", "safe");
  assert.equal(check(0, "--staged").warnings.length, 1);
  write("repo/new.ts", "a\nb\nc\n");
  write("repo/short.ts", "a\nb\nc\n");
  assert.deepEqual(check(1).violations.map(v => v.path), ["new.ts", "short.ts"]);
  local("config", "--unset", "mode");
  write("repo/.ratchet.json", '{"limit":2,"mode":"safe"}');
  git("add", ".ratchet.json");
  git("commit", "-qm", "grow");
  global("config", "mode", "safe");
  assert.equal(check(1, "--base", base).mode, "refactor");
  const advisory = git("rev-parse", "HEAD").trim();
  local("config", "mode", "refactor");
  write("repo/legacy.ts", "a\nb\nc\nd\ne\n");
  git("add", "legacy.ts");
  git("commit", "-qm", "grow again");
  assert.equal(check(0, "--base", advisory).warnings.length, 1);
});

test("Stop decisions and logs distinguish advisory growth from a single scoped refactor", t => {
  const { root, local, global, git, run, write } = fixture(t);
  write("repo/.ratchet.json", '{"limit":2}');
  write("repo/legacy.ts", "a\nb\nc\n");
  git("add", ".");
  git("commit", "-qm", "base");
  write("repo/legacy.ts", "a\nb\nc\nd\n");
  const changes = { "legacy.ts": { type: "update", unified_diff: "@@ -3 +3,2 @@\n c\n+d\n" } };
  const item = { type: "FileChange", status: "completed", changes };
  const transcript_path = write("turn.jsonl", JSON.stringify({
    type: "event_msg", payload: { type: "item_completed", turn_id: "a", item },
  }));
  const stop = retry => run(process.execPath, [cli, "hook", "codex"], 0, root,
    JSON.stringify({ cwd: root, transcript_path, turn_id: "a", stop_hook_active: retry }));
  global("config", "mode", "safe");
  assert.match(stop(false), /Consider a separate refactor/);
  global("config", "--unset", "mode");
  assert.match(JSON.parse(stop(false)).reason, /directly related existing code/);
  assert.match(stop(true), /still over limit/);
  write("repo/legacy.ts", "a\nb\nx\n");
  assert.equal(stop(false), "");
  const entries = JSON.parse(local("logs", "--json"));
  assert.deepEqual(entries.map(e => e.outcome), ["pass", "unresolved", "repair-requested", "warn"]);
  assert.equal(entries[2].modeSource, "default");
  assert.equal(entries[3].modeSource, "global");
  assert.equal(entries[3].warnings, 1);
  assert.equal(entries[3].requested, 0);
});

test("one Stop routes edits to their own repositories and pairs independent rechecks", t => {
  const { home, root, write, run, local, global, installLocal, read, env } = fixture(t);
  global("init", "--agent", "codex");
  const command = read(".codex/hooks.json").hooks.Stop[0].hooks[0].command;
  write("repo/.ratchet.json", '{"limit":2}');
  for (const dir of ["other", "repo/nested", "broken"]) {
    write(dir + "/.ratchet.json", dir === "broken" ? "{" : '{"limit":3,"mode":"safe"}');
    run("git", ["init", "-q"], 0, path.join(home, dir));
  }
  const transcript_path = path.join(home, "events.jsonl");
  function stop(retry, cwd = root, cmd = command) {
    const changes = {};
    const content = retry ? "ok\n" : "a\nb\nc\nd\n";
    for (const dir of ["broken", "repo", "other", "repo/nested"]) {
      changes[write(dir + "/same.ts", content)] = { type: "add", content };
    }
    changes[write("outside.ts", content)] = { type: "add", content };
    changes[write("other/note.txt", content)] = { type: "add", content };
    changes["missing.ts"] = { type: "add", content };
    const item = { type: "FileChange", status: "completed", changes };
    write("events.jsonl", JSON.stringify({ type: "event_msg",
      payload: { type: "item_completed", turn_id: "turn", item } }));
    const event = { cwd, transcript_path, session_id: "session", turn_id: "turn", stop_hook_active: retry };
    const child = spawnSync("sh", ["-c", cmd], { cwd, env, input: JSON.stringify(event), encoding: "utf8" });
    assert.equal(child.status, 0, child.stderr);
    return child.stdout;
  }
  const first = JSON.parse(stop(false));
  assert.equal(first.decision, "block");
  assert.equal(first.reason.match(/Vibe Ratchet found/g).length, 1);
  assert.match(first.reason, /"same.ts": new → 4 lines \(allowed 2\)/);
  assert.match(first.reason, /other[\\/]+same.ts": new → 4 lines \(allowed 3\)/);
  assert.match(first.reason, /nested[\\/]+same.ts/);
  assert.doesNotMatch(first.reason, /outside.ts|missing.ts|broken|note.txt/);
  assert.match(first.reason, /Revisit only/);
  assert.equal(stop(true), "");
  const events = JSON.parse(local("logs", "--json"));
  assert.equal(events.filter(e => e.outcome === "error").length, 2);
  const fixed = events.filter(e => e.outcome === "fixed");
  assert.equal(fixed.length, 3);
  for (const event of fixed) {
    const request = events.find(r => r.repairId === event.repairId && r.outcome === "repair-requested");
    assert.equal(request.projectId, event.projectId);
    assert.equal(request.files[0].path, "same.ts");
    assert.equal(event.coverage.checked, 1);
  }
  const report = JSON.parse(local("stats", "--json"));
  assert.equal(report.temporaryEvents, events.length);
  assert.equal(report.checks, 0);
  const here = JSON.parse(local("stats", "--json", "--cwd", "."));
  assert.equal(here.coverage.outsideGit, 2);
  assert.equal(here.coverage.notRegular, 2);
  assert.equal(here.repairs.fixed, 1);
  assert.equal(JSON.parse(stop(false, home)).decision, "block");
  installLocal("--agent", "codex");
  assert.equal(stop(false), "");
  const projectCommand = read("repo/.codex/hooks.json").hooks.Stop[0].hooks[0].command;
  assert.match(JSON.parse(stop(false, root, projectCommand)).reason, /other[\\/]+same.ts/);
});
