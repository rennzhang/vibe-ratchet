import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

const project = fileURLToPath(new URL("../", import.meta.url));
const cli = path.join(project, "dist/cli.js");
let tmp, root, base;
process.env.VIBE_RATCHET_LOG = "0";

function run(program, args, status = 0, env = {}) {
  const result = spawnSync(program, args, { cwd: root, encoding: "utf8", env: { ...process.env, ...env } });
  const diagnostic = [program, result.stdout, result.stderr, result.error].join("\n");
  if (status === "shell error") assert.ok(result.status === 1 || result.status === 2, diagnostic);
  else assert.equal(result.status, status, diagnostic);
  return (status ? result.stdout + result.stderr : result.stdout).trim();
}

function git(...args) {
  return run("git", args);
}

function setup(...args) {
  return run(process.execPath, [cli, ...args]);
}

function write(file, content, mode) {
  const target = path.join(root, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content, { mode });
  return target;
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(path.join(tmpdir(), "vibe-stages-")));
  root = path.join(tmp, "working copy");
  mkdirSync(root);
  // A global named hook still runs when a fixture redirects core.hooksPath.
  process.env.GIT_CONFIG_GLOBAL = path.join(root, ".git", "test-global-config");
  process.env.XDG_CONFIG_HOME = path.join(root, ".git", "test-config");
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("config", "commit.gpgsign", "false");
  git("config", "core.hooksPath", ".git/hooks");
  write(".ratchet.json", '{"limit":2}');
  git("add", ".ratchet.json");
  git("commit", "-qm", "base");
  base = git("rev-parse", "HEAD");
  mkdirSync(path.join(root, "node_modules"));
  symlinkSync(project, path.join(root, "node_modules/vibe-ratchet"), "junction");
});

afterEach(() => rmSync(tmp, { force: true, recursive: true }));

test("pre-commit protects the index, including partially staged files", () => {
  setup("init", "--git");
  setup("doctor", "--git");
  write("example.ts", "a\nb\nc\n");
  git("add", "example.ts");
  write("example.ts", "a\n");
  run("git", ["commit", "-qm", "too large"], 1);
  assert.equal(git("rev-parse", "HEAD"), base);
  git("add", "example.ts");
  write("example.ts", "a\nb\nc\n");
  git("commit", "-qm", "fits");
  assert.equal(git("show", "HEAD:example.ts"), "a");
  setup("uninstall", "--git");
  assert.equal(existsSync(path.join(root, ".git/hooks/pre-commit")), false);
});

test("existing hook runs first, retains failures, and survives uninstall byte for byte", () => {
  git("config", "core.hooksPath", "custom hooks");
  const original = "#!/bin/sh\n[ ! -f stop ] || exit 8\ngit add example.ts\nexit 0";
  const file = write("custom hooks/pre-commit", original, 0o700);
  setup("init", "--git");
  const installed = readFileSync(file, "utf8");
  setup("init", "--git");
  assert.equal(readFileSync(file, "utf8"), installed);
  write("example.ts", "a\nb\nc\n");
  run("git", ["hook", "run", "pre-commit"], 1);
  assert.equal(git("show", ":example.ts"), "a\nb\nc");
  write("stop", "");
  run("sh", [file], 8);
  setup("uninstall", "--git");
  assert.equal(readFileSync(file, "utf8"), original);
  assert.equal(statSync(file).mode & 0o777, 0o700);
});

test("uses the Husky user hook and leaves generated wrappers alone", () => {
  git("config", "core.hooksPath", ".husky/_");
  const wrapper = "#!/bin/sh\nsh -e .husky/pre-commit\n";
  const file = write(".husky/_/pre-commit", wrapper, 0o755);
  const hook = write(".husky/pre-commit", "echo before\n", 0o644);
  setup("init", "--git");
  assert.equal(readFileSync(file, "utf8"), wrapper);
  write("example.ts", "a\nb\nc\n");
  git("add", "example.ts");
  assert.match(run("git", ["hook", "run", "pre-commit"], 1), /before/);
  setup("uninstall", "--git");
  assert.equal(readFileSync(hook, "utf8"), "echo before\n");
});

test("declines unsafe, unmanaged and edited hooks", () => {
  const hook = write(".git/hooks/pre-commit", "#!/usr/bin/env python3\npass\n", 0o755);
  run(process.execPath, [cli, "init", "--git"], 2);
  assert.equal(readFileSync(hook, "utf8"), "#!/usr/bin/env python3\npass\n");
  writeFileSync(hook, "#!/bin/sh\ntrue\n");
  setup("init", "--git");
  const edited = readFileSync(hook, "utf8").replace("--staged", "--json");
  writeFileSync(hook, edited);
  run(process.execPath, [cli, "doctor", "--git"], 1);
  run(process.execPath, [cli, "uninstall", "--git"], 2);
  assert.equal(readFileSync(hook, "utf8"), edited);
  git("config", "core.hooksPath", path.join(tmp, "outside"));
  run(process.execPath, [cli, "init", "--git"], 2);
  assert.equal(existsSync(path.join(tmp, "outside")), false);
});

test("GitLab preserves existing YAML, chooses a declared stage and detects drift", () => {
  const original = "stages: [build, publish]\nbuild:\n  stage: build\n  script: echo ok";
  const file = write(".gitlab-ci.yml", original);
  setup("init", "--ci", "gitlab");
  const result = readFileSync(file, "utf8");
  assert.match(result, /vibe-ratchet:\n  stage: "build"/);
  setup("init", "--ci", "gitlab");
  assert.equal(readFileSync(file, "utf8"), result);
  writeFileSync(file, result.replace("--base", "--staged"));
  run(process.execPath, [cli, "doctor", "--ci", "gitlab"], 1);
  writeFileSync(file, result);
  setup("uninstall", "--ci", "gitlab");
  assert.equal(readFileSync(file, "utf8"), original);
});

test("doctor flags old CI pins and init updates only intact templates", () => {
  for (const [provider, name] of [["github", ".github/workflows/vibe-ratchet.yml"], ["gitlab", ".gitlab-ci.yml"]]) {
    setup("init", "--ci", provider);
    const file = path.join(root, name);
    const current = readFileSync(file, "utf8");
    const old = current.replace(/vibe-ratchet@\S+/, "vibe-ratchet@0.0.1-beta.1");
    writeFileSync(file, old);
    assert.match(run(process.execPath, [cli, "doctor", "--ci", provider], 1), /outdated/);
    setup("init", "--ci", provider);
    assert.equal(readFileSync(file, "utf8"), current);
    writeFileSync(file, old);
    setup("uninstall", "--ci", provider);
    assert.equal(existsSync(file), false);
  }
});

test("generated PR/MR scripts catch clean checkouts, use source heads, and fail without a base", () => {
  setup("init", "--ci", "github,gitlab");
  const github = readFileSync(path.join(root, ".github/workflows/vibe-ratchet.yml"), "utf8");
  const gitlab = readFileSync(path.join(root, ".gitlab-ci.yml"), "utf8");
  assert.match(github, /pull_request\.head\.sha/);
  assert.match(github, /pull_request\.base\.sha/);
  const script = yaml => yaml.split("|\n").at(-1).split("\n# <<<")[0];
  const pr = script(github);
  const mr = script(gitlab);

  // Resolve the unpublished version from the same build, with network access disabled.
  const offline = { npm_config_offline: "true", npm_config_cache: path.join(tmp, "cache") };
  const archive = run("npm", ["pack", "--ignore-scripts", "--silent", "--pack-destination", tmp, project], 0, offline);
  const spec = archive.replace(/^vibe-ratchet-/, "vibe-ratchet@").replace(/\.tgz$/, "");
  const check = (cmd, env, code) => {
    assert.ok(cmd.includes("--package=" + spec));
    const local = cmd.replace("--package=" + spec, '--package="$ARCHIVE"');
    return run("sh", ["-ec", local], code, { ...offline, TMPDIR: tmp, ARCHIVE: path.join(tmp, archive), ...env });
  };

  write("example.ts", "a\nb\nc\n");
  git("add", "example.ts");
  git("commit", "-qm", "violation");
  const source = git("rev-parse", "HEAD");
  assert.match(check(pr, { BASE_SHA: base }, 1), /example\.ts/);
  assert.match(check(pr, { BASE_SHA: "" }, "shell error"), /Missing base SHA/);
  const variables = { CI_MERGE_REQUEST_DIFF_BASE_SHA: base, CI_COMMIT_SHA: source };
  assert.match(check(mr, { ...variables, CI_MERGE_REQUEST_EVENT_TYPE: "detached" }, 1), /example\.ts/);
  git("switch", "--detach", base);
  const merged = { ...variables, CI_MERGE_REQUEST_EVENT_TYPE: "merged_result" };
  assert.match(check(mr, { ...merged, CI_MERGE_REQUEST_SOURCE_BRANCH_SHA: "" }, "shell error"), /Missing source SHA/);
  assert.match(check(mr, { ...merged, CI_MERGE_REQUEST_SOURCE_BRANCH_SHA: source }, 1), /example\.ts/);
  assert.equal(git("rev-parse", "HEAD"), source);
  setup("uninstall", "--ci", "github,gitlab");
  assert.equal(existsSync(path.join(root, ".github/workflows/vibe-ratchet.yml")), false);
  assert.equal(existsSync(path.join(root, ".gitlab-ci.yml")), false);
});

test("legacy project hook upgrades in place and reports real hook runs separately from manual checks", () => {
  const file = write(".git/hooks/pre-commit", "#!/bin/sh\n# >>> vibe-ratchet\n" +
    "node node_modules/vibe-ratchet/dist/cli.js --staged\n# <<< vibe-ratchet\n", 0o755);
  const env = { VIBE_RATCHET_LOG: "1", XDG_STATE_HOME: path.join(root, ".git", "state") };
  assert.match(run(process.execPath, [cli, "doctor", "--git"], 1), /outdated/);
  setup("init", "--git");
  run(process.execPath, [cli, "--staged"], 0, env);
  run("git", ["hook", "run", "pre-commit"], 0, env);
  const entries = JSON.parse(run(process.execPath, [cli, "logs", "--json"], 0, env));
  assert.deepEqual(entries.map(e => e.scope), ["project", "cli"]);
  setup("uninstall", "--git");
  assert.equal(existsSync(file), false);
});
