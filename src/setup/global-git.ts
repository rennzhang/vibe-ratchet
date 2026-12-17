import { spawnSync } from "node:child_process";
import { gitRead } from "../git-diff.js";
import { globalCommand } from "./runtime.js";

const section = "hook.vibe-ratchet";
const event = "pre-commit";
const command = globalCommand + " hook git --global";

export function namedHooksSupported(root: string) {
  return gitRead(root, ["help", "--config"]).includes("hook.<friendly-name>.event");
}

function status(root: string) {
  const result = spawnSync("git", ["config", "--global", "--null", "--get-regexp", "^hook\\.vibe-ratchet\\."],
    { cwd: root, encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status === 1 && !result.stderr) return "absent";
  if (result.status !== 0) throw new Error(result.stderr || "Cannot inspect global Git hooks");
  const items = result.stdout.split("\0").slice(0, -1);
  return items.length === 2 && items.includes(section + ".command\n" + command) &&
    items.includes(section + ".event\n" + event) ? "installed" : "drift";
}

// Use Git's own config locks. Register the event last so a partially written
// command is never invoked. Never redirect a user's core.hooksPath.
export function globalGitStage(root: string) {
  const expected = status(root);
  const config = (...args: string[]) => gitRead(root, ["config", "--global", ...args]);
  function verify() {
    if (status(root) !== expected) throw new Error("Global Git hook changed during setup");
  }
  return {
    path: "git config --global " + section,
    status: expected,
    install() {
      if (expected !== "absent") return;
      verify();
      config("--add", section + ".command", command);
      try {
        config("--add", section + ".event", event);
      } catch (error) {
        config("--fixed-value", "--unset", section + ".command", command);
        throw error;
      }
    },
    uninstall() {
      if (expected !== "installed") return;
      verify();
      config("--remove-section", section);
    },
  };
}
