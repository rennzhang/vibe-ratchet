# Vibe Ratchet

English · [简体中文](README.zh-CN.md)

**Vibe Ratchet helps AI coding agents improve the code they touch, one feature or bug fix at a time.**

Say you ask your agent to add a payment status filter to the orders page. It writes the same filtering logic twice, once for the order list and once for the export. The file grows from 950 to 980 lines.

With the agent hook enabled, Vibe Ratchet checks the agent’s edits before it finishes. If those edits pushed a file past its allowance, the hook asks the same agent for **one repair pass**. In this case, the agent can move the shared logic into a single function. Next time the filtering rules change, **one edit keeps the list and the export in sync**.

## How do improvements stick?

The default `refactor` mode sets an **800-line limit** and lets oversized files shrink gradually. The orders page only needs to get back to 950 lines this time. If the agent reuses existing code and brings it down to 920, the allowance drops to 920 once that commit becomes the baseline. At 800 lines or fewer, the standard limit applies.

| Change | `refactor` (default) | `safe` |
| --- | --- | --- |
| New file over 800 lines, including a file extracted from a larger one | Block | Block |
| Existing file grows from 800 to 801 lines | Block | Block |
| Existing file grows from 950 to 951 lines | Block | Warn |
| Existing file stays at 950 lines or shrinks | Pass | Pass |
| Recognized generated output exceeds its budget | Warn | Warn |

The default preserves the growth rule from 0.1.0. In `refactor` mode the agent may simplify directly related code if it can verify equivalent behavior.

For a repository where existing oversized files should only generate warnings, run `vibe-ratchet config mode safe` for your own local checks. To apply this to the team and CI, set `"mode": "safe"` in the project's `.ratchet.json` and land it on the base branch first. Existing explicit mode choices take precedence over the built-in default.

## Quick start

You can also run checks manually or block violations at pre-commit and in CI. These checks report findings and set an exit code. Run the CLI in a Git repository. Before the first commit, local checks compare against an empty tree.

```sh
npx vibe-ratchet
```

The tool uses Git history directly. No baseline file, account, model, or runtime npm dependencies. Requires Git and Node.js 22.20+ or a recent Bun with `path.matchesGlob` support. You can also run `bunx --bun vibe-ratchet`.

## Choose the snapshot

| Command | Compared content | Rules read from |
| --- | --- | --- |
| `vibe-ratchet` | HEAD vs. working files including untracked, non-ignored files | Working tree |
| `vibe-ratchet --files src/a.ts src/b.ts` | HEAD vs. only the named working files | Working tree |
| `vibe-ratchet --staged` | HEAD vs. the exact Git index | HEAD |
| `vibe-ratchet --base origin/main` | Common ancestor with origin/main vs. committed HEAD | Common ancestor |

Use `--cwd <dir>` to check another repository. File names are literal and relative to that directory or the current directory. Use `--files -- -name.ts` for a leading dash. Use `--limit 600` to try a different cap in working tree mode. The other modes use the committed policy, so changing the limit in the same patch cannot excuse a violation. Land policy changes separately. A branch check measures the net change from its comparison commit, not intermediate swings.

```text
vibe-ratchet FAIL (index, refactor, 1 changed paths, default limit 800)
  "src/orders.ts": 950 → 980 lines, allowed 950. Reduce by at least 30.
```

Exit codes are `0` for a pass or a warning, `1` for a violation, and `2` when the check could not run. Use `--json` or `--format json` for structured output, including the baseline commit and per-file allowances.

## Configure only what you need

Put this optional example in `.ratchet.json` at the repository root or under `ratchet` in `package.json`. The standalone file overrides matching keys. Arrays replace the corresponding arrays.

```json
{
  "limit": 800,
  "overrides": [
    { "files": ["**/*.test.ts", "**/*.spec.ts"], "limit": 1200 },
    { "files": ["**/*.css"], "limit": 1000 }
  ],
  "exclude": ["**/generated/**", "**/vendor/**"]
}
```

Globs match repository-relative paths using forward slashes. The last matching override wins. Set `extensions` to replace the default source extensions. `excludeDirs` adds directory names, and `excludePaths` adds exact paths or directory prefixes ending in a slash. See [the default extensions and exclusions](src/config.ts).

Blank lines and comments count. A final newline does not add a line. Git-recognized one-to-one renames can keep a previous oversized allowance. The working tree check uses a temporary index to detect edited moves to untracked files without staging them. Git may treat a heavily edited move as a new file. Copies and additional pieces of a split get their own budgets. Only regular files are checked. File length is a guardrail, not an assessment of design quality.

### Pick a default and set exceptions

Use `vibe-ratchet config mode safe` for a local exception. Use `vibe-ratchet config --global mode safe` if most of your projects need warnings for legacy growth, then choose `refactor` in individual repositories. To restore inheritance, unset the local preference.

```sh
vibe-ratchet config --global mode refactor
vibe-ratchet config mode safe
vibe-ratchet config mode
vibe-ratchet config --unset mode
```

The mode with the highest priority wins, in this order:

1. Your local repository setting (`vibe-ratchet.mode` in Git's local config, shared across linked worktrees).
2. The project's `.ratchet.json`, then `package.json#ratchet`.
3. Your personal `~/.config/vibe-ratchet/config.json` (respects `XDG_CONFIG_HOME`).
4. The built-in `refactor` mode.

Use `vibe-ratchet config` to see effective settings and the mode source. A project that sets only a limit inherits the mode. A mode-only override keeps the limit and file rules. Project file rules replace personal filters so a personal exclusion cannot hide a required project check.

Local checks and agent Stops read working project rules. Pre-commit and `--staged` read project rules from HEAD, including the mode, with the same personal precedence. CI (`--base`) reads only the comparison commit and built-in defaults. Library callers opt into personal settings with `userDefaults: true`.

## Install user integrations

Install the CLI in a persistent location, for example with `npm install -g /path/to/vibe-ratchet-0.3.0-dev.11.tgz`. Run the installed binary directly. Global hooks store absolute paths to the runtime and package. Uninstall the integrations before moving either one.

```sh
vibe-ratchet init --global
vibe-ratchet doctor --global
vibe-ratchet uninstall --global
```

Global setup detects agent executables on PATH by default. Add `--git` or `--all` to also register Git's named pre-commit hook when supported. Use `--agents`, `--agent claude,agy` or `--git` to select stages. CI is project-only. Global agent files use the standard locations under the home directory:

- Codex `.codex/hooks.json`
- Claude Code `.claude/settings.json`
- Antigravity `.gemini/config/hooks.json`
- OMP `.omp/agent/extensions/vibe-ratchet-global.ts`

Global handlers defer to a matching managed project integration. Keep project hooks trusted and the local package installed. Agent trust remains a separate step. Outside a Git worktree, global agent handlers skip the check.

Global Git setup uses `hook.vibe-ratchet.event` and `hook.vibe-ratchet.command` alongside existing hooks. Git introduced named hooks in 2.54. Older Git clients require project setup for Git hooks. Agent setup works independently. Explicit `--git` or `--all` fails before installation when Git lacks named hooks. Named hooks run before the traditional hook file, so use the project integration when a later hook rewrites the index.

Because global Git hooks apply to every repository on the machine—including temporary test repositories—prefer scoping them to your workspace directories with Git's native `includeIf` (for example, `[includeIf "gitdir:~/projects/"]`), disabling per repository with `git config hook.vibe-ratchet.enabled false`, and isolating automated Git test fixtures with `GIT_CONFIG_GLOBAL=/dev/null` and `GIT_CONFIG_NOSYSTEM=1`. `doctor --global` recognizes valid `includeIf` targets (and flags stale paths or top-level duplicates as `drift`), while `init --global --git` and `uninstall --global` leave manually configured `includeIf` files intact.

## Install project integrations

Use Node.js 22.20+ and a POSIX shell for the hooks. Install the package at the Git root. Run the interactive picker or select stages explicitly.

```sh
npm install --save-dev --save-exact vibe-ratchet
npx --no-install vibe-ratchet init
```

For an unpublished checkout, run `npm pack` in this repository and install the resulting archive in the target project with `npm install -D /path/to/vibe-ratchet-0.3.0-dev.11.tgz`.

| Command | Action |
| --- | --- |
| `vibe-ratchet init --all` | Detect agent executables on PATH, include Git, and detect CI from origin or existing configuration |
| `vibe-ratchet init --agent codex,claude,antigravity,omp` | Register any subset of the four agents |
| `vibe-ratchet init --agent agy --git --ci gitlab` | Combine Antigravity, pre-commit, and GitLab |
| `vibe-ratchet init --ci github` | Generate a GitHub Actions workflow |
| `vibe-ratchet doctor` | Check managed files and the local runtime version |
| `vibe-ratchet uninstall --git` | Remove the managed pre-commit check |
| `vibe-ratchet uninstall` | Remove all managed integrations, keeping the package and project rules |

Use the same selectors with `doctor` to require specific stages. Run `init --git` to upgrade an older managed pre-commit hook for run tracking. Re-run CI setup to update an intact version pin. Setup preserves other hook entries, normalizes JSON formatting and refuses to overwrite modified managed entries. An interactive install can offer to add the matching package with npm. Non-interactive setup requires it up front for local hooks.

### Before an agent finishes

| Agent | Project file | Native signal |
| --- | --- | --- |
| Codex | `.codex/hooks.json` | Stop, completed file changes for the turn ID |
| Claude Code | `.claude/settings.json` | Stop, successful Write, Edit and MultiEdit results since the last prompt |
| Antigravity (`agy`) | `.agents/hooks.json` | Idle Stop, completed write and edit steps since the last user input |
| OMP | `.omp/extensions/vibe-ratchet.ts` | session_stop, direct and eval-nested write and edit results for the current prompt |

Review the project configuration and trust the Codex hook in `/hooks`. Start a new agent session to load integrations. `doctor` checks installation locally. Confirm activation with the actual CLI and its trust settings.

Each edited file uses its own Git worktree, HEAD and policy, even when the agent starts elsewhere. The launch directory determines which hook handles the Stop. One response can request repairs across repositories. Cross-repository paths are absolute in that response and relative in the target repository’s log. If a repair spans both modes, the shared guidance takes the narrower scope of `safe`.

For agy batches the hook checks the replacement counts and replays the edits against Git. It can recover clipped arguments from the adjacent `transcript_full.jsonl` when the call, path, timestamp, prefix and byte count match. Up to eight recent edits to the same file can establish its starting state. The final content must match and a file already over budget at the start of this turn does not trigger a repair.

The hook reads native events or the last 16 MiB of a local transcript. It checks the resulting paths against HEAD using the working tree policy. A possible rename can require a wider Git diff to find the source. When the edit evidence explains a violation, the hook asks the same agent for one repair pass. The message gives the budget and suggests simplifying the new logic, preserving behavior and extracting code only at a natural boundary. It discourages joining lines, deleting useful comments or splitting files mechanically to meet the limit. Check how callers load and bundle code before moving it. Run relevant tests after the final edit. Keep normal spacing between functions and readable line breaks, especially for conditions. If no safe improvement is available, the agent should keep the readable version and briefly explain the remaining violation. In `refactor` mode this pass can simplify directly related existing logic when behavior can be verified. Small text and configuration edits stay focused. In `safe` mode legacy growth produces an advisory on stderr and in the local log. It never requests a continuation on its own.

OMP matches nested `tool_result` events to the current session’s `eval` by `parentToolCallId`. It keeps write snapshots in memory for the turn and checks them against disk at Stop. For pruned OMP snapshots, it replays numbered edits from the Git baseline and checks line positions, context and the final file. Unexplained changes skip automatic repair. Pre-commit and CI cover hosts without parent IDs and scripts that use filesystem APIs directly.

Missing turn evidence, inconsistent snapshots and known pre-existing violations skip automatic repair. File attribution is best effort. A matching line delta cannot detect every concurrent edit. OMP write reports only the destination and submitted content, so a matching full write to an untracked file can also be an overwrite. Use separate worktrees for concurrent edits to the same file. Shell commands, other agents and incomplete histories can escape the turn check.

### Git and CI

Pre-commit checks the final index with `--staged` after an existing shell hook succeeds. Setup supports repository-local hooks and Husky's `.husky/_` layout. For a shared hooks directory or a non-shell hook, integrate `npx --no-install vibe-ratchet --staged` in your existing runner.

During a Git merge commit (`MERGE_HEAD`), `--staged` skips files copied verbatim from a merge parent and measures edited files against `max(HEAD, MERGE_HEAD)`. If Git wrote an `AUTO_MERGE` tree and a staged file matches `AUTO_MERGE` byte-for-byte without conflict markers, an over-budget auto-merge emits a warning instead of blocking the merge commit so refactoring can happen in a clean follow-up commit. Hand-edited conflict resolutions and newly added oversized files remain blocked.

GitHub Actions uses the PR head and base SHA. GitLab uses the MR diff base and source head, including merged-result pipelines. Both require the comparison history and fail on a missing base. The generated jobs run a pinned npm version from a temporary directory. **The pinned version must be available in the runner's registry.** For local validation before publication, run the packed CLI with `--base <ref>` in a checkout of the source head.

### Allow a staged file once

Stop feedback distinguishes new files and first crossings from growth in existing oversized files. Simplify new logic first. For legacy growth, prefer a small, safe change nearby. Check the build source of suspected generated files and leave their contents to the generator. If refactoring would cause more harm than good, explain why and ask the user before requesting an exception or changing policy.

Working tree, Stop, Git and CI checks recognize a leading generator notice such as `// Code generated by catalog. DO NOT EDIT.` or a combination of esbuild runtime helpers and module initialization in JavaScript. Existing files need evidence in the baseline too. The checker reads the relevant snapshots and records `generated` as `header` or `bundle` in JSON and local logs. Verify the build separately.

A shipped CLI without these signals can still block a commit. Verify the generator and staged diff, explain the growth, leave the changes staged and stop for the user's decision. Keep the output formatting and Git hooks intact. If the user agrees, they can run this in an interactive terminal and retry the normal commit.

```sh
vibe-ratchet allow-once -- scripts/cli.js
```

Specify one or more exact blocked paths relative to the repository root. Review the worktree, baseline, line counts and staged blob IDs. Enter cancels. Typing `y` replaces any pending approval for that worktree. The prompt guards against accidental use and cannot authenticate the operator.

- The next managed Vibe Ratchet pre-commit check consumes the approval within 10 minutes, even if another file blocks that attempt. Each file must match the approved worktree, HEAD, path, staged contents and line budget.
- Other files and Git hooks still run. Manual `--staged`, agent Stop and CI `--base` evaluate the original policy independently. For recurring build outputs, consider an agreed project-level `excludePaths` entry.
- Pending approvals store only digests and expiry in the local state directory. With logging enabled, `logs` shows approved and applied files. `stats --json` counts file occurrences in `approvedFiles` and `exemptedFiles` respectively. An applied exception records a hook decision. The commit can still fail.

## Review local checks

Use `vibe-ratchet stats` for the last seven UTC dates, including today. Choose `--days 1` through `--days 30`. Use `vibe-ratchet logs` for individual events, newest first (default 20, `--limit 1` through `--limit 500`). Both commands accept `--cwd .` to select one worktree and `--json` for structured output.

`doctor` shows installation status and the most recent observed Stop or pre-commit event in the last 30 UTC days. Project observations belong to the current worktree. `doctor --global` uses global handlers across worktrees. A manual `--staged` check is a CLI event. An installed hook with no observations may be unused, untrusted, loaded from another configuration directory or running with logging disabled. Start a fresh agent session and check the host's active configuration.

Each worktree gets a separate event. `stats --json` reports `coverage.paths` (distinct paths per check), `checked` (files measured), cross-repository paths, skip counts and attribution gaps. Rechecks count again. The default summary and global doctor exclude checkouts under system temporary directories. Use `stats --cwd .` to inspect one such checkout. Logs keep all events. Earlier events without location data count as unclassified and may include test runs. Use `workspaceEvents` to count events known to be outside temporary directories.

`stats` counts recorded events, including Stops without edits, warnings per file, pre-commit blocks and errors. Median and P95 measure time inside the checker, excluding process startup and agent work. Set `VIBE_RATCHET_VERIFICATION=1` when running fixtures. Statistics exclude marked events and legacy records without version or scope. Both remain visible in `logs`.

Each `repair-requested` counts once. A continuation can match a request from today or yesterday by worktree, handler scope, agent, hashed session and native turn evidence. Codex can switch handlers between the first check and the recheck for the same turn. The request ID links the result to its original budgets.

- `fixed` requires matching edit evidence for every requested path, each within its original budget and no remaining violation in the recheck. This measures line limits only. Review the diff and tests for behavioral quality.
- `unresolved` means a confirmed excess remains or the recheck found another blocking violation after verifying the original paths.
- `unknown` includes missing continuations, ambiguous turns, incomplete paths, moves and truncated evidence. A check of a different file cannot confirm a repair.

`stats --json` counts individual files in fixed requests under `fixedFiles`. Each file in a multi-file repair contributes to one count.

- `formatOnlySuspected` counts files whose contents match after removing all whitespace.
- `contentChanged` counts files with changes to non-whitespace characters. Review the diff and tests to assess quality.
- `unknown` counts files without comparison evidence, including older repairs without fingerprints.

In `logs --json`, each recheck observation reports `formatOnlySuspected` as true for a match and false for a difference. Missing evidence leaves the field absent. Whitespace can affect indentation or string values, so this signal is for review only. It adds no repair pass or Git or CI gate.

`addedLongLines` counts new occurrences of lines over 120 Unicode code points after trimming trailing whitespace in the same file during repair. Moving a long line is free. Replacing it or adding a duplicate counts. `fixedFiles.longLines` reports `comparedFiles`, `affectedFiles` and `added` for fixed requests. Missing fingerprints or more than 256 long lines in either version skip the long-line comparison. These counts are advisory.

Local checks append to `~/.local/state/vibe-ratchet/events-YYYY-MM-DD.jsonl`, respecting `XDG_STATE_HOME` and retaining 30 UTC dates on daily rollover. Records include the project name, hashed root, version, duration, scope, stage, mode and source when available, hashed identifiers, outcome, skip reason, changed path count and up to 20 relative file paths with line budgets and repair observations. Each logged file requested for repair can include a SHA-256 fingerprint of its whitespace-stripped content and truncated long-line hashes, all salted with the random repair ID. Keep these logs private. Source, prompts, transcripts and raw session IDs are excluded. Set `VIBE_RATCHET_LOG=0` to disable recording. Hook decisions run independently of log availability. Library calls are side-effect free.

In a linked Git worktree, Codex may inherit a project command even when the checkout lacks its own managed hook. If the local runtime is present, the first handler claims the check for 30 seconds using an empty file with a hashed name in the local state directory under `codex-stops/`. This also works with event logging off. The next such check removes expired markers. The initial check and its recheck use separate markers.

## Library

```js
import { changedFiles, lineRatchet, resolveRepoRoot } from "vibe-ratchet";

const root = resolveRepoRoot(process.cwd());
const scope = changedFiles(undefined, root);
const result = lineRatchet(scope, root);
console.log(result.violations);
```

Use `selectedFiles(["src/a.ts"], root)` for repository-relative paths, `changedFiles(undefined, root, true)` for the index or `changedFiles("origin/main", root)` for a branch. TypeScript declarations are included.

## Development

Run `npm ci` and `npm test`. The tests use temporary Git repositories. MIT licensed.
