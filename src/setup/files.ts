import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";

function read(file: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile()) throw new Error("Expected a regular file: " + file);
  return readFileSync(file, "utf8");
}

export function readFile(root: string, file: string): string | undefined {
  const rel = path.relative(root, file);
  if (!rel || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
    throw new Error("Outside repository: " + file);
  }
  let current = root;
  for (const segment of rel.split(path.sep)) {
    current = path.join(current, segment);
    if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error("Refusing a symbolic link: " + current);
    }
  }
  return read(file);
}

export function replaceFile(file: string, expected: string | undefined, text: string | undefined, mode?: number) {
  if (read(file) !== expected) throw new Error("Configuration changed during setup: " + file);
  if (text === undefined) {
    if (expected !== undefined) unlinkSync(file);
    return;
  }
  mkdirSync(path.dirname(file), { recursive: true });
  const permissions = mode ?? (expected === undefined ? 0o600 : lstatSync(file).mode & 0o777);
  const tmp = file + "." + randomUUID();
  try {
    writeFileSync(tmp, text, { flag: "wx", mode: permissions });
    if (read(file) !== expected) throw new Error("Configuration changed during setup: " + file);
    if (expected === undefined) linkSync(tmp, file);
    else renameSync(tmp, file);
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
}
