import { accessSync, constants } from "node:fs";
import { readFile, replaceFile } from "./files.js";
import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import { globalCommand, runtime } from "./runtime.js";

const configs = {
  codex: ".codex/hooks.json",
  claude: ".claude/settings.json",
  antigravity: ".agents/hooks.json",
  omp: ".omp/extensions/vibe-ratchet.ts",
};

const globalConfigs = {
  codex: ".codex/hooks.json",
  claude: ".claude/settings.json",
  antigravity: ".gemini/config/hooks.json",
  omp: ".omp/agent/extensions/vibe-ratchet-global.ts",
};

export type Agent = keyof typeof configs;
export const agents = Object.keys(configs) as Agent[];

export function detected(agent: Agent): boolean {
  const bin = agent === "antigravity" ? "agy" : agent;
  const suffixes = process.platform === "win32" ? [".exe", ".cmd", ".bat"] : [""];
  return (process.env.PATH || "").split(path.delimiter).some(dir => dir && suffixes.some(ext => {
    try {
      accessSync(path.join(dir, bin + ext), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }));
}

type JsonObject = Record<string, unknown>;
function object(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const projectOmp = '// Managed by vibe-ratchet\nexport { default } from "vibe-ratchet/omp";\n';
const projectCommand = 'node "$(git rev-parse --show-toplevel)/node_modules/vibe-ratchet/dist/cli.js" hook ';

function edits(agent: Agent, raw: string | undefined, global: boolean) {
  if (agent === "omp") {
    const ompSource = global
      ? '// Managed by vibe-ratchet\nexport { registerGlobal as default } from ' +
        JSON.stringify(runtime("adapters/omp-extension.js")) + ";\n"
      : projectOmp;
    return { present: raw !== undefined, drift: raw !== undefined && raw !== ompSource, install: ompSource, remove: undefined };
  }

  const config: unknown = raw === undefined ? {} : JSON.parse(raw);
  if (!object(config)) throw new Error("Expected a JSON object");
  const command = global ? globalCommand + " hook " + agent + " --global" : projectCommand + agent;
  const entry = { type: "command", command, timeout: 15 };
  const format = (value: JsonObject) => JSON.stringify(value, null, 2) + "\n";
  if (agent === "antigravity") {
    const key = global ? "vibe-ratchet-global" : "vibe-ratchet";
    const expected = { Stop: [entry] };
    const present = Object.hasOwn(config, key);
    const drift = present && !isDeepStrictEqual(config[key], expected);
    const install = format({ ...config, [key]: expected });
    delete config[key];
    return { present, drift, install, remove: Object.keys(config).length ? format(config) : undefined };
  }

  const hooks = config.hooks === undefined ? {} : config.hooks;
  if (!object(hooks)) throw new Error("Expected hooks to be an object");
  const stops = hooks.Stop === undefined ? [] : hooks.Stop;
  if (!Array.isArray(stops)) throw new Error("Expected hooks.Stop to be an array");
  const expected = { hooks: [entry] };
  const ours = stops.filter(group => object(group) && Array.isArray(group.hooks) &&
    group.hooks.some(item => {
      if (!object(item) || typeof item.command !== "string") return false;
      if (global) return item.command.includes("dist/cli.js") && item.command.includes(" hook " + agent + " --global");
      return item.command.includes("node_modules/vibe-ratchet/dist/cli.js");
    }));
  const present = ours.length > 0;
  const drift = present && (ours.length !== 1 || !isDeepStrictEqual(ours[0], expected));
  const install = format({ ...config, hooks: { ...hooks, Stop: [...stops, expected] } });
  const remaining = stops.filter(group => group !== ours[0]);
  if (remaining.length) hooks.Stop = remaining;
  else delete hooks.Stop;
  if (!Object.keys(hooks).length) delete config.hooks;
  return { present, drift, install, remove: Object.keys(config).length ? format(config) : undefined };
}

export function agentStage(root: string, agent: Agent, global = false) {
  const file = path.join(root, global ? globalConfigs[agent] : configs[agent]);
  const raw = readFile(root, file);
  const plan = edits(agent, raw, global);
  const status: "drift" | "installed" | "absent" = plan.drift ? "drift" : plan.present ? "installed" : "absent";
  return {
    path: file,
    status,
    install() { if (status === "absent") replaceFile(file, raw, plan.install); },
    uninstall() { if (status === "installed") replaceFile(file, raw, plan.remove); },
  };
}
