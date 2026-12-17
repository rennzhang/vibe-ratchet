import { readFileSync } from "node:fs";
import path from "node:path";
import { readFile, replaceFile } from "./files.js";

const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
const start = "# >>> vibe-ratchet";
const end = "# <<< vibe-ratchet";

// Run the pinned CLI outside the proposed tree so npx cannot pick up a local binary.
const check = `npx --yes --package=vibe-ratchet@${version} vibe-ratchet --cwd "$repo" --base "\${BASE_SHA:?Missing base SHA}"`;

const github = `${start}
name: Vibe Ratchet
on: pull_request
permissions:
  contents: read
jobs:
  vibe-ratchet:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
        with:
          ref: \${{ github.event.pull_request.head.sha }}
          fetch-depth: 0
          persist-credentials: false
      - uses: actions/setup-node@v6
        with:
          node-version: 24
      - name: Check pull request
        env:
          BASE_SHA: \${{ github.event.pull_request.base.sha }}
        run: |
          repo="$PWD"
          cd "$(mktemp -d)"
          ${check}
${end}
`;

// Pick an ordinary declared stage even in pipelines without a "test" stage.
// Special stages alone (.pre, .post) won't start a merge request pipeline.
function firstStage(yaml: string): string {
  if (!/^["']?stages["']?\s*:/m.test(yaml)) return "test";
  const stage = yaml.match(/^["']?stages["']?:[ \t]*(?:\[[ \t]*|(?:#[^\n]*)?\r?\n[ \t]*-[ \t]+)["']?([\w.-]+)["']?[ \t]*(?=[,\]#\r\n]|$)/m)?.[1];
  if (!stage || stage.startsWith(".")) throw new Error("Cannot select a GitLab stage safely");
  return stage;
}

function gitlab(stage: string) {
  return `${start}
vibe-ratchet:
  stage: ${JSON.stringify(stage)}
  image: node:24
  inherit:
    default: false
  needs: []
  variables:
    GIT_DEPTH: "0"
  rules:
    - if: '$CI_PIPELINE_SOURCE == "merge_request_event"'
  script:
    - |
        set -eu
        BASE_SHA="\${CI_MERGE_REQUEST_DIFF_BASE_SHA:?Missing MR base SHA}"
        case "$CI_MERGE_REQUEST_EVENT_TYPE" in
          detached) head="\${CI_COMMIT_SHA:?Missing commit SHA}" ;;
          merged_result|merge_train) head="\${CI_MERGE_REQUEST_SOURCE_BRANCH_SHA:?Missing source SHA}" ;;
          *) echo "Unknown merge request event" >&2; exit 2 ;;
        esac
        git -c core.hooksPath=/dev/null checkout --detach "$head"
        repo="$PWD"
        cd "$(mktemp -d)"
        ${check}
${end}
`;
}

function editGitLab(raw: string | undefined) {
  if (raw === undefined) return { status: "absent", install: gitlab("test") } as const;
  const generated = gitlab("test");
  if (raw.startsWith(generated) && raw.indexOf(start) === raw.lastIndexOf(start)) {
    return { status: "installed", remove: raw.slice(generated.length) || undefined } as const;
  }

  const anchor = raw.indexOf("\n" + start);
  if (anchor >= 0) {
    const original = raw.slice(0, anchor);
    const block = "\n" + gitlab(firstStage(original));
    if (raw.startsWith(block, anchor) && raw.indexOf(start) === raw.lastIndexOf(start)) {
      return { status: "installed", remove: original + raw.slice(anchor + block.length) } as const;
    }
  }
  if (raw.includes("vibe-ratchet") || /^(?:\.\.\.|---[ \t]*\S)/m.test(raw) ||
      raw.includes("\0") || raw.includes("\uFFFD")) return { status: "drift" } as const;
  return { status: "absent", install: raw + "\n" + gitlab(firstStage(raw)) } as const;
}

export function ciStage(root: string, provider: "github" | "gitlab") {
  const file = path.join(root, provider === "github" ? ".github/workflows/vibe-ratchet.yml" : ".gitlab-ci.yml");
  const raw = readFile(root, file);
  // Only upgrade the pin when the rest of the managed block is still exact.
  const pinned = raw?.replace(/# >>> vibe-ratchet[^]*?# <<< vibe-ratchet/, block =>
    block.replace(/--package=vibe-ratchet@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)? /, "--package=vibe-ratchet@" + version + " "));

  const plan = provider === "github"
    ? { status: raw === undefined ? "absent" : pinned === github ? "installed" : "drift",
        install: github, remove: undefined } as const
    : editGitLab(pinned);
  const status = plan.status === "installed" && raw !== pinned ? "outdated" : plan.status;
  return {
    path: file,
    status,
    install() {
      if (status === "outdated") replaceFile(file, raw, pinned);
      if (status === "absent") replaceFile(file, raw, plan.install);
    },
    uninstall() {
      if (plan.status === "installed") replaceFile(file, raw, plan.remove);
    },
  };
}
