import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { gitRead, isRegularFile, treeFiles } from "./git-diff.js";

export const DEFAULT_LINE_LIMIT = 800;
export const DEFAULT_EXTENSIONS = [
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "cts", "mts", "py", "sh", "rs", "css",
  "go", "java", "kt", "swift", "rb", "php", "cs", "c", "h", "cpp", "hpp", "vue", "svelte",
];
export const DEFAULT_EXCLUDED_DIRS = [
  "dist", "build", "coverage", "vendor", "node_modules", ".venv", "_archived", "docs", "target", ".next",
];

export type RatchetConfig = {
  limit?: number;
  extensions?: string[];
  excludeDirs?: string[];
  excludePaths?: string[];
  exclude?: string[];
  overrides?: { files: string[]; limit: number }[];
};
export type RatchetOptions = RatchetConfig & { ignoreRepoConfig?: boolean };
export class InvalidRatchetConfigError extends Error {}

function record(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new InvalidRatchetConfigError(field + " must be an object");
  }
  return value as Record<string, unknown>;
}

function strings(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some(item => typeof item !== "string" || !item.trim())) {
    throw new InvalidRatchetConfigError(field + " must be an array of non-empty strings");
  }
  return value.map(item => item.trim().replace(/^\.\//, ""));
}

function limitValue(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new InvalidRatchetConfigError("limit must be a positive integer");
  }
  return value;
}

function validateConfig(value: unknown): RatchetConfig {
  const config = record(value, "ratchet configuration");
  const result: RatchetConfig = {};
  for (const [field, setting] of Object.entries(config)) {
    if (field === "limit") result.limit = limitValue(setting);
    else if (field === "extensions" || field === "exclude" || field === "excludeDirs" || field === "excludePaths") {
      result[field] = strings(setting, field);
      if (field === "extensions" && !result[field].length) throw new InvalidRatchetConfigError("extensions cannot be empty");
    } else if (field === "overrides") {
      if (!Array.isArray(setting)) throw new InvalidRatchetConfigError("overrides must be an array");
      result.overrides = setting.map(entry => {
        const override = record(entry, "override");
        const files = strings(override.files, "override.files");
        if (!files.length) throw new InvalidRatchetConfigError("override.files cannot be empty");
        return { files, limit: limitValue(override.limit) };
      });
    } else throw new InvalidRatchetConfigError("Unknown setting: " + field);
  }
  return result;
}

export function loadRatchetConfig(root: string, revision?: string): RatchetConfig {
  const files = [".ratchet.json", "package.json"];
  const blobs = revision ? treeFiles(root, revision, files) : undefined;
  for (const file of files) {
    const local = path.join(root, file);
    const hash = blobs?.get(file);
    if (revision ? !hash : !existsSync(local)) continue;
    if (!hash && !isRegularFile(local)) throw new InvalidRatchetConfigError(file + " must be a regular file");
    const raw = hash ? gitRead(root, ["cat-file", "blob", hash]) : readFileSync(local, "utf8");
    try {
      const data = JSON.parse(raw);
      if (file === ".ratchet.json") return validateConfig(data);
      return data?.ratchet === undefined ? {} : validateConfig(data.ratchet);
    } catch (error) {
      throw new InvalidRatchetConfigError(file + ": " + (error instanceof Error ? error.message : String(error)));
    }
  }
  return {};
}

export function policy(root: string, revision: string | undefined, options: RatchetOptions) {
  const config = options.ignoreRepoConfig ? {} : loadRatchetConfig(root, revision);
  const limit = limitValue(options.limit ?? config.limit ?? DEFAULT_LINE_LIMIT);
  const extensions = new Set((options.extensions ?? config.extensions ?? DEFAULT_EXTENSIONS)
    .map(ext => ext.replace(/^\./, "").toLowerCase()));
  const dirs = new Set([...DEFAULT_EXCLUDED_DIRS, ...config.excludeDirs ?? [], ...options.excludeDirs ?? []]);
  const paths = [...config.excludePaths ?? [], ...options.excludePaths ?? []];
  const patterns = [...config.exclude ?? [], ...options.exclude ?? []];
  const overrides = options.overrides ?? config.overrides ?? [];
  function budget(file: string): number | undefined {
    if (!extensions.has(path.posix.extname(file).slice(1).toLowerCase())) return;
    if (file.split("/").slice(0, -1).some(part => dirs.has(part))) return;
    if (/(?:\.min|(?:^|[./-])bundle)\.(?:m?js)$/i.test(file)) return;
    if (paths.some(entry => entry.endsWith("/") ? file.startsWith(entry) : file === entry)) return;
    if (patterns.some(pattern => path.posix.matchesGlob(file, pattern))) return;
    const rule = overrides.findLast(item => item.files.some(pattern => path.posix.matchesGlob(file, pattern)));
    return options.limit ?? rule?.limit ?? limit;
  }
  return { budget, limit };
}
