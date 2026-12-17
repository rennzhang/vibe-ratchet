import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../", import.meta.url));
const cli = path.join(repo, "dist/cli.js");
let root;
const file = name => path.join(root, name);
function write(name, text) {
  mkdirSync(path.dirname(file(name)), { recursive: true });
  writeFileSync(file(name), text);
}
function command(...args) {
  return spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: "utf8" });
}
function success(...args) {
  const result = command(...args);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}
const load = name => JSON.parse(readFileSync(file(name), "utf8"));

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "vibe setup "));
  // A global named hook still runs when a fixture redirects core.hooksPath.
  process.env.GIT_CONFIG_GLOBAL = path.join(root, ".git", "test-global-config");
  process.env.XDG_CONFIG_HOME = path.join(root, ".git", "test-config");
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: root }).status, 0);
  mkdirSync(file("node_modules"));
  symlinkSync(repo, file("node_modules/vibe-ratchet"), "junction");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("different Stop schemas preserve existing hooks through install, repeat install, and selective uninstall", () => {
  const unrelated = { type: "command", command: "echo other" };
  const config = { model: "keep", hooks: { Stop: [{ hooks: [unrelated] }], SessionStart: [] } };
  const agy = { plugin: { Stop: [unrelated] } };
  write(".claude/settings.json", JSON.stringify(config));
  write(".agents/hooks.json", JSON.stringify(agy));
  const flags = ["--agent", "codex,claude", "--agent", "agy", "--agent", "omp"];
  success("init", ...flags);
  success("init", ...flags);
  assert.equal(load(".claude/settings.json").hooks.Stop.length, 2);
  assert.equal(load(".codex/hooks.json").hooks.Stop.length, 1);
  assert.match(load(".agents/hooks.json")["vibe-ratchet"].Stop[0].command, / hook antigravity$/);
  assert.match(readFileSync(file(".omp/extensions/vibe-ratchet.ts"), "utf8"), /vibe-ratchet\/omp/);
  success("doctor", ...flags);
  success("uninstall", "--agent", "codex");
  assert.ok(!existsSync(file(".codex/hooks.json")));
  assert.equal(command("doctor", "--agent", "codex").status, 1);
  assert.equal(load(".claude/settings.json").hooks.Stop.length, 2);
  success("uninstall");
  assert.deepEqual(load(".claude/settings.json"), config);
  assert.deepEqual(load(".agents/hooks.json"), agy);
  assert.ok(!existsSync(file(".omp/extensions/vibe-ratchet.ts")));
  success("uninstall");
});

test("CLI preflight checks dependency, handles drift, and never overwrites a modified integration", () => {
  success("init", "--agent", "codex");
  const config = load(".codex/hooks.json");
  config.hooks.Stop[0].hooks[0].timeout = 60;
  write(".codex/hooks.json", JSON.stringify(config));
  assert.equal(command("doctor").status, 1);
  assert.notEqual(command("init", "--agent", "claude,codex").status, 0);
  assert.ok(!existsSync(file(".claude/settings.json")));
  assert.notEqual(command("uninstall", "--agent", "codex").status, 0);
  assert.deepEqual(load(".codex/hooks.json"), config);
  success("init", "--agent", "omp");
  rmSync(file("node_modules"), { recursive: true });
  assert.equal(command("doctor", "--agent", "omp").status, 1);
  assert.match(command("init", "--agent", "claude").stderr, /npm install --save-dev --save-exact/);
  write("node_modules/vibe-ratchet/package.json", '{"name":"vibe-ratchet","version":"0.1.0"}');
  write("node_modules/vibe-ratchet/dist/cli.js", "");
  assert.match(command("init", "--agent", "claude").stderr, /npm install --save-dev --save-exact/);
  assert.equal(command("doctor", "--agent", "omp").status, 1);
  success("uninstall", "--agent", "omp");
});

test("agent-only diagnosis and removal leave shared Git hooks alone", () => {
  assert.equal(spawnSync("git", ["config", "core.hooksPath", "../shared"], { cwd: root }).status, 0);
  success("init", "--agent", "codex");
  success("doctor");
  assert.equal(command("init", "--git").status, 2);
  success("uninstall");
  assert.ok(!existsSync(file(".codex/hooks.json")));
});

test("unsafe and malformed config cannot leave a partially installed selection", () => {
  write(".claude/settings.json", '{"hooks":"wrong"}');
  assert.notEqual(command("init", "--agent", "codex,claude").status, 0);
  assert.ok(!existsSync(file(".codex/hooks.json")));
  symlinkSync(file(".claude"), file(".agents"), "junction");
  assert.notEqual(command("init", "--agent", "agy").status, 0);
  assert.ok(!existsSync(file(".claude/hooks.json")));
  assert.notEqual(command("init", "--agent", "other").status, 0);
  assert.notEqual(command("init", "--all", "--git").status, 0);
});

test("--all detects CI by origin, works under --cwd and never rewrites a project budget", () => {
  const origin = spawnSync("git", ["remote", "add", "origin", "git@example.gitlab.com:org/repo.git"], { cwd: root });
  assert.equal(origin.status, 0);
  write(".ratchet.json", '{"limit":700}');
  const run = spawnSync(process.execPath, [cli, "init", "--cwd", root, "--all"], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(existsSync(file(".gitlab-ci.yml")));
  assert.ok(existsSync(file(".git/hooks/pre-commit")));
  assert.equal(load(".ratchet.json").limit, 700);
  success("doctor", "--all");
  success("uninstall");
  assert.ok(!existsSync(file(".gitlab-ci.yml")));
});
