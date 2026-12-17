import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { changedFiles, InvalidBaseError, InvalidRatchetConfigError, lineCount, lineRatchet, RATCHET_GUIDANCE } from "../dist/index.js";

let root = "";
process.env.VIBE_RATCHET_LOG = "0";

function git(...args) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function write(rel, content) {
  const full = path.join(root, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function source(lines) {
  return `${Array.from({ length: lines }, (_, index) => `// line ${index + 1}`).join("\n")}\n`;
}

function commitAll(message = "snapshot") {
  git("add", "-A");
  git("commit", "-m", message);
  return git("rev-parse", "HEAD");
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "vibe-ratchet-test-"));
  // A global named hook still runs when a fixture redirects core.hooksPath.
  process.env.GIT_CONFIG_GLOBAL = path.join(root, ".git", "test-global-config");
  process.env.XDG_CONFIG_HOME = path.join(root, ".git", "test-config");
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("config", "commit.gpgsign", "false");
  git("config", "core.hooksPath", path.join(root, ".git/disabled-hooks"));
  write("package.json", '{"ratchet":{"mode":"refactor"}}');
  commitAll("init");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("vibe-ratchet engine", () => {
  test("counts empty, newline, and CRLF strings accurately", () => {
    assert.deepEqual(["", "\n", "a", "a\r\nb\r\n", "a\n\n"].map(lineCount), [0, 1, 1, 2, 2]);
  });

  test("enforces 800-line cap on new files, ratchet on legacy files, and returns guidance on failure", () => {
    write("legacy.ts", source(840));
    write("stable.ts", source(820));
    commitAll("seed");

    write("legacy.ts", source(841));
    write("stable.ts", source(815));
    write("fresh.ts", source(801));
    write("ok.ts", source(800));
    write("dist/generated.js", source(900));

    const result = lineRatchet(changedFiles(undefined, root), root);
    assert.deepEqual(result.ok, false);
    assert.deepEqual(result.limit, 800);
    assert.deepEqual(result.violations, [
      { path: "fresh.ts", lines: 801, baseline_lines: null, allowed_lines: 800 },
      { path: "legacy.ts", lines: 841, baseline_lines: 840, allowed_lines: 840 },
    ]);
    assert.deepEqual(result.guidance, RATCHET_GUIDANCE);
  });

  test("preserves rename ancestry for staged and exact unstaged moves", () => {
    write("a/old.ts", source(830));
    write("move-me.ts", source(815));
    commitAll("seed");

    mkdirSync(path.join(root, "b"), { recursive: true });
    git("mv", "a/old.ts", "b/new.ts");
    write("b/new.ts", source(831));
    renameSync(path.join(root, "move-me.ts"), path.join(root, "moved.ts"));

    const scope = changedFiles(undefined, root);
    const result = lineRatchet(scope, root);
    assert.deepEqual(result.violations, [
      { path: "b/new.ts", old_path: "a/old.ts", lines: 831, baseline_lines: 830, allowed_lines: 830 },
    ]);
  });

  test("reads optional .ratchet.json config for custom limit, extensions, and excludes", () => {
    write(".ratchet.json", JSON.stringify({
      limit: 50,
      extensions: ["ts", "vue"],
      excludeDirs: ["generated"],
      excludePaths: ["src/legacy-vendor/", "scripts/pinned.ts"],
    }));
    commitAll("config");

    write("src/app.vue", source(51));
    write("src/generated/out.ts", source(90));
    write("src/legacy-vendor/sdk.ts", source(90));
    write("scripts/pinned.ts", source(90));
    write("styles.css", source(90));

    const result = lineRatchet(changedFiles(undefined, root), root);
    assert.deepEqual(result.ok, false);
    assert.deepEqual(result.limit, 50);
    assert.deepEqual(result.violations, [
      { path: "src/app.vue", lines: 51, baseline_lines: null, allowed_lines: 50 },
    ]);
  });

  test("rejects malformed .ratchet.json clearly", () => {
    write(".ratchet.json", JSON.stringify({ limit: -5 }));
    assert.throws(() => lineRatchet(changedFiles(undefined, root), root), InvalidRatchetConfigError);
  });

  test("falls back to package.json#ratchet when .ratchet.json is absent", () => {
    write("package.json", JSON.stringify({
      name: "demo",
      ratchet: { limit: 40, excludePaths: ["generated/overlay.js"] },
    }));
    commitAll("pkg-config");

    write("generated/overlay.js", source(80));
    write("src/app.ts", source(41));

    const result = lineRatchet(changedFiles(undefined, root), root);
    assert.deepEqual(result.ok, false);
    assert.deepEqual(result.limit, 40);
    assert.deepEqual(result.violations.map((item) => item.path), ["src/app.ts"]);
  });

  test("supports --base merge-base comparison and rejects invalid base", () => {
    write("base.ts", source(800));
    const baseCommit = commitAll("base");
    git("branch", "compare", baseCommit);
    write("base.ts", source(801));
    commitAll("grow");
    write("local-uncommitted.ts", source(800));

    const scope = changedFiles("compare", root);
    assert.deepEqual(scope.target, "HEAD");
    const result = lineRatchet(scope, root);
    assert.deepEqual(result.violations.map((item) => item.path), ["base.ts"]);
    assert.throws(() => changedFiles("nonexistent-ref", root), InvalidBaseError);
  });
});

describe("vibe-ratchet CLI", () => {
  const bin = path.resolve(import.meta.dirname, "../dist/cli.js");

  test("answers -h and --help identically with exit 0", () => {
    const short = spawnSync(process.execPath, [bin, "-h"], { encoding: "utf8" });
    const long = spawnSync(process.execPath, [bin, "--help"], { encoding: "utf8" });
    assert.deepEqual(short.status, 0);
    assert.deepEqual(long.status, 0);
    assert.deepEqual(short.stdout, long.stdout);
    assert.ok(short.stdout.includes("-h"));
    assert.ok(short.stdout.includes("--help"));
  });

  test("runs against external repo via --cwd and emits guidance in human and json modes", () => {
    write("too-big.ts", source(805));

    const human = spawnSync(process.execPath, [bin, "--cwd", root], { encoding: "utf8" });
    assert.deepEqual(human.status, 1);
    assert.ok(human.stdout.includes("vibe-ratchet FAIL"));
    assert.ok(human.stdout.includes("805 lines, allowed 800. Reduce by at least 5."));
    assert.ok(human.stdout.includes("Existing oversized files may stay the same size or shrink."));

    const jsonOut = spawnSync(process.execPath, [bin, "--cwd", root, "--format", "json"], { encoding: "utf8" });
    assert.deepEqual(jsonOut.status, 1);
    const parsed = JSON.parse(jsonOut.stdout);
    assert.deepEqual(parsed.ok, false);
    assert.deepEqual(parsed.violations[0], { path: "too-big.ts", lines: 805, baseline_lines: null, allowed_lines: 800 });
    assert.deepEqual(parsed.guidance, RATCHET_GUIDANCE);
  });
});

function check(...args) {
  const result = spawnSync(process.execPath, [path.resolve(import.meta.dirname, "../dist/cli.js"),
    "--json", ...args], { cwd: root, encoding: "utf8" });
  return { status: result.status, ...JSON.parse(result.stdout) };
}

test("the index and working tree have independent contents and use the right policy", () => {
  write("old.ts", source(950));
  commitAll();
  write("old.ts", source(980));
  write(".ratchet.json", '{"limit":1100}');
  git("add", "-A");
  write("old.ts", source(940));
  write("untracked.rs", source(1200));
  const index = check("--staged");
  assert.equal(index.target, "index");
  assert.equal(index.status, 1);
  assert.deepEqual(index.violations.map(item => [item.path, item.lines]), [["old.ts", 980]]);
  assert.deepEqual(check().violations.map(item => item.path), ["untracked.rs"]);
});

test("working tree growth cannot fail a staged decrease", () => {
  write("old.py", source(900));
  commitAll();
  write("old.py", source(875));
  git("add", "old.py");
  write("old.py", source(950));
  assert.equal(check("--staged").status, 0);
  assert.equal(check().status, 1);
});

test("CI ignores both the proposed policy and a dirty working tree", () => {
  write("package.json", '{"ratchet":{"limit":600}}');
  const base = commitAll();
  write(".ratchet.json", '{"limit":1400}');
  write("proposal.go", source(601));
  commitAll();
  write("proposal.go", source(1));
  write(".ratchet.json", "bad");
  const report = check("--base", base);
  assert.equal(report.status, 1);
  assert.equal(report.limit, 600);
  assert.equal(report.violations[0].lines, 601);
  assert.equal(check().status, 2);
});

test("locks in shrinkage when the reduction enters the baseline", () => {
  write("old.rs", source(1200));
  const before = commitAll();
  write("old.rs", source(950));
  const reduced = commitAll();
  write("old.rs", source(980));
  commitAll();
  assert.equal(check("--base", before).status, 0);
  assert.equal(check("--base", reduced).status, 1);
});

test("an edited unstaged move retains the old budget without staging the file", () => {
  write("old name.ts", source(975));
  commitAll();
  renameSync(path.join(root, "old name.ts"), path.join(root, "new name.ts"));
  write("new name.ts", source(930));
  const before = git("status", "--porcelain");
  assert.equal(check().status, 0);
  assert.equal(git("status", "--porcelain"), before);
  write("new name.ts", source(980));
  assert.equal(check().violations[0].old_path, "old name.ts");
  assert.equal(git("diff", "--cached", "--name-only"), "");
});

test("copies and newly split files never inherit a legacy allowance", () => {
  write("source.ts", source(1500));
  commitAll();
  write("copy.ts", source(1500));
  write("source.ts", source(600));
  write("split.ts", source(900));
  const result = check();
  assert.deepEqual(result.violations.map(item => item.allowed_lines), [800, 800]);
  assert.ok(result.violations.every(item => item.baseline_lines === null));
  write("copy.ts", source(500));
  write("split.ts", source(400));
  assert.equal(check().status, 0);
});

test("last matching override wins and ignore patterns are relative to the repository", () => {
  write(".ratchet.json", JSON.stringify({
    exclude: ["**/generated/**"],
    overrides: [{ files: ["**/*.test.ts"], limit: 1200 }, { files: ["src/**"], limit: 900 }],
  }));
  write("ok.test.ts", source(1199));
  write("src/special.test.ts", source(901));
  write("api/generated/sdk.go", source(1500));
  write("main.go", source(800));
  const result = check();
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].allowed_lines, 900);
  assert.equal(check("--limit", "1300").status, 0);
});

test("moving an in-budget test to production cannot create a new exemption", () => {
  write(".ratchet.json", '{"overrides":[{"files":["**/*.test.ts"],"limit":1200}]}');
  write("app.test.ts", source(940));
  commitAll();
  git("mv", "app.test.ts", "app.ts");
  assert.equal(check("--staged").violations[0].allowed_lines, 800);
});

test("no untrusted overrides or ambiguous comparisons", () => {
  for (const args of [["--base", "missing"], ["--base", "HEAD", "--staged"],
    ["--base", "HEAD", "--limit", "1000"], ["--staged", "--limit", "1000"], ["--limit", "0"]]) {
    assert.equal(check(...args).status, 2);
  }
});

test("specified files are exact, deduplicated and relative to the selected directory", () => {
  write(".gitignore", "ignored.ts\n");
  write("src/(1) file.ts", source(830));
  commitAll();
  write("src/(1) file.ts", source(831));
  write("src/other.ts", source(900));
  write("src/ignored.ts", source(900));
  write("src/-flag.ts", source(900));
  const selected = check("--cwd", path.join(root, "src"), "--files", "(1) file.ts", "(1) file.ts", "ignored.ts");
  assert.equal(selected.changed_count, 1);
  assert.equal(selected.violations[0].allowed_lines, 830);
  assert.equal(check("--files", "--", "src/-flag.ts").violations[0].path, "src/-flag.ts");
  for (const args of [[], ["../escape"], ["src"], ["--base", "HEAD", "src/other.ts"], ["--staged", "src/other.ts"]]) {
    assert.equal(check("--files", ...args).status, 2);
  }
});

test("specified files retain staged and unstaged rename budgets", () => {
  write("source.ts", source(990));
  commitAll();
  renameSync(path.join(root, "source.ts"), path.join(root, "target.ts"));
  write("target.ts", source(991));
  write("unrelated.ts", source(940));
  const inspect = () => {
    const result = check("--files", "target.ts");
    assert.equal(result.changed_count, 1);
    assert.equal(result.violations[0].old_path, "source.ts");
    assert.equal(result.violations[0].allowed_lines, 990);
  };
  inspect();
  git("add", "target.ts", "source.ts");
  inspect();
});
