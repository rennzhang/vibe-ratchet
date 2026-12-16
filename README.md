# Vibe Ratchet

**Keep the vibe. Stop the bloat.**

Keep oversized files from growing while you work on an existing codebase. Run this in a Git repository with at least one commit.

```sh
npx vibe-ratchet
```

New files can have up to **800 lines** by default. An existing 1,200-line file can stay the same size or shrink. Once a reduction to 950 lines is in the comparison commit, growing back to 951 fails. A new file extracted from it still has to fit the 800-line limit.

The tool uses Git history directly. No baseline file, account, model, or runtime npm dependencies. Requires Git and Node.js 22.20+ or a recent Bun with `path.matchesGlob` support. You can also run `bunx --bun vibe-ratchet`.

## Choose the snapshot

| Command | Compared content | Rules read from |
| --- | --- | --- |
| `vibe-ratchet` | HEAD vs. working files including untracked, non-ignored files | Working tree |
| `vibe-ratchet --staged` | HEAD vs. the exact Git index | HEAD |
| `vibe-ratchet --base origin/main` | Common ancestor with origin/main vs. committed HEAD | Common ancestor |

Use `--cwd <dir>` to check another repository. Use `--limit 600` to try a different cap in working tree mode. The other modes use the committed policy, so changing the limit in the same patch cannot excuse a violation. Land policy changes separately. A branch check measures the net change from its comparison commit, not intermediate swings.

```text
vibe-ratchet FAIL (index, 1 changed paths, default limit 800)
  "src/orders.ts": 950 → 980 lines, allowed 950. Reduce by at least 30.
```

Exit codes are `0` for a pass, `1` for a violation, and `2` when the check could not run. Use `--json` or `--format json` for structured output, including the baseline commit and per-file allowances.

## Configure only what you need

Put this optional example in `.ratchet.json` at the repository root or under `ratchet` in `package.json`. The standalone file takes precedence.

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

## Use in a project

```sh
npm install --save-dev --save-exact vibe-ratchet
```

Add `npx --no-install vibe-ratchet --staged` to your existing pre-commit hook. The tool never installs hooks for you.

In GitHub Actions, check out the PR head and fetch its history. Pin the CLI version independently of the proposed changes.

```yaml
on: pull_request
permissions:
  contents: read
jobs:
  size:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
        with:
          fetch-depth: 0
          ref: ${{ github.event.pull_request.head.sha }}
          persist-credentials: false
      - uses: actions/setup-node@v6
        with:
          node-version: 24
      - run: npx --yes --package=vibe-ratchet@0.1.0 vibe-ratchet --base "$BASE_SHA"
        env:
          BASE_SHA: ${{ github.event.pull_request.base.sha }}
```

## Library

```js
import { changedFiles, lineRatchet, resolveRepoRoot } from "vibe-ratchet";

const root = resolveRepoRoot(process.cwd());
const scope = changedFiles(undefined, root);
const result = lineRatchet(scope, root);
console.log(result.violations);
```

Use `changedFiles(undefined, root, true)` for the index or `changedFiles("origin/main", root)` for a branch. TypeScript declarations are included.

## Development

Run `npm ci` and `npm test`. The tests use temporary Git repositories. MIT licensed.
