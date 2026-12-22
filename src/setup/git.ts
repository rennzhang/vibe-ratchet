import { lstatSync } from "node:fs";
import path from "node:path";
import { gitRead } from "../git-diff.js";
import { readFile, replaceFile } from "./files.js";

const start = "# >>> vibe-ratchet";
const end = "# <<< vibe-ratchet";
const legacy = "node node_modules/vibe-ratchet/dist/cli.js --staged";
const check = "VIBE_RATCHET_HOOK=project " + legacy;
const standalone = `#!/bin/sh
${start}
${check}
${end}
`;

// A subshell lets a pre-existing hook return early, change directory, or use
// exec. Check the final index only when that hook succeeds, preserving its exit.
const before = `${start}
(
:
`;
const after = `
)
vibe_ratchet_status=$?
if [ "$vibe_ratchet_status" -ne 0 ]; then exit "$vibe_ratchet_status"; fi
${check}
${end}
`;

function editHook(raw: string | undefined, husky: boolean) {
  if (raw === undefined) return { status: "absent", install: standalone } as const;
  if (raw === standalone) return { status: "installed", remove: undefined } as const;
  const shebang = raw.match(/^#![^\n]*\n/)?.[0] ?? "";
  const body = raw.slice(shebang.length);
  const shell = /^#!\s*(?:\/[^\s]+\/|\/usr\/bin\/env\s+)(?:ba|da|k|z)?sh(?:\s|$)/;
  if ((shebang ? !shell.test(shebang) : !husky) || raw.includes("\0") || raw.includes("\uFFFD")) {
    return { status: "drift" } as const;
  }
  if (body.startsWith(before) && body.endsWith(after)) {
    const original = body.slice(before.length, -after.length);
    if (!original.includes(start) && !original.includes(end)) {
      return { status: "installed", remove: shebang + original } as const;
    }
  }
  if (raw.includes("vibe-ratchet") || /\\$/.test(body)) return { status: "drift" } as const;
  return { status: "absent", install: shebang + before + body + after } as const;
}

function hookLocation(root: string) {
  const hooks = path.resolve(root, gitRead(root, ["rev-parse", "--git-path", "hooks"]).trimEnd());
  // Husky v9 generates .husky/_/pre-commit from the user's .husky/pre-commit.
  const husky = path.basename(hooks) === "_" && path.basename(path.dirname(hooks)) === ".husky";
  const file = path.join(husky ? path.dirname(hooks) : hooks, "pre-commit");
  return { file, husky };
}

function inspectHook(root: string, file: string, husky: boolean, discover: boolean) {
  const raw = readFile(root, file);
  if (discover && !raw?.includes("vibe-ratchet")) return;
  const upgraded = raw?.replace("\n" + legacy + "\n" + end, "\n" + check + "\n" + end);
  const plan = editHook(upgraded, husky);
  const mode = raw === undefined ? 0o755 : lstatSync(file).mode & 0o777;
  const managed = upgraded !== raw && plan.status === "installed" ? "outdated" : plan.status;
  const status = !husky && !(mode & 0o100) ? "drift" : managed;
  return { status, raw, plan, mode, upgraded };
}

// Git runs the common hook in linked worktrees too. Only inspect it here:
// setup and uninstall must never edit a hook outside the checkout.
export function hasProjectHook(root: string) {
  const { file, husky } = hookLocation(root);
  let boundary = root;
  if (!file.startsWith(root + path.sep)) {
    boundary = path.resolve(root, gitRead(root, ["rev-parse", "--git-common-dir"]).trimEnd());
    if (file !== path.join(boundary, "hooks", "pre-commit")) return false;
  }
  const status = inspectHook(boundary, file, husky, true)?.status;
  return status === "installed" || status === "outdated";
}

export function gitStage(root: string, discover = false) {
  const { file, husky } = hookLocation(root);
  if (discover && !file.startsWith(root + path.sep)) return;
  const hook = inspectHook(root, file, husky, discover);
  if (!hook) return;
  const { status, raw, plan, mode, upgraded } = hook;
  return {
    path: file,
    status,
    install() {
      if (status === "outdated") replaceFile(file, raw, upgraded, mode);
      if (status === "absent") replaceFile(file, raw, plan.install, mode);
    },
    uninstall() {
      if (status === "installed" || status === "outdated") replaceFile(file, raw, plan.remove, mode);
    },
  };
}
