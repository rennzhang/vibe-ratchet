import path from "node:path";
import { parseArgs } from "node:util";
import { gitRead, resolveRepoRoot } from "./git-diff.js";
import { localMode, modeKey, parseMode, settings, userConfig, userConfigPath } from "./config.js";
import { readFile, replaceFile } from "./setup/files.js";

function setDefault(mode: string | undefined) {
  const file = userConfigPath();
  const before = readFile(path.dirname(file), file);
  userConfig(); // Validate the existing settings before editing only the requested field.
  const data = JSON.parse(before ?? "{}");
  if (mode) data.mode = mode;
  else if (!Object.hasOwn(data, "mode")) return;
  else delete data.mode;
  replaceFile(file, before, JSON.stringify(data, null, 2) + "\n");
}

export function configure(args: string[]) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    cwd: { type: "string" }, global: { type: "boolean" }, unset: { type: "boolean" },
  } });
  if (values.global && values.cwd) throw new Error("Choose --global or --cwd");
  const root = values.global ? undefined : resolveRepoRoot(values.cwd || process.cwd());
  if (!positionals.length && !values.unset) {
    console.log(JSON.stringify(settings(root), null, 2));
    return;
  }
  const [key, value] = positionals;
  if (key !== "mode" || positionals.length > 2 || (values.unset && value !== undefined)) {
    throw new Error("Use config [--global] mode [safe|refactor] or config [--global] --unset mode");
  }
  if (values.unset || value !== undefined) {
    const mode = values.unset ? undefined : parseMode(value);
    if (!root) setDefault(mode);
    else if (mode) gitRead(root, ["config", "--local", "--replace-all", modeKey, mode]);
    else if (localMode(root)) gitRead(root, ["config", "--local", "--unset-all", modeKey]);
  }
  const { config, modeSource } = settings(root);
  console.log(config.mode + " (" + modeSource + ")");
}
