import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import type { HookEvent } from "./types.js";

const maxBytes = 16 * 1024 * 1024;

export function readTranscript(file: unknown): HookEvent[] {
  if (typeof file !== "string" || !file) throw new Error("Missing transcript path");
  const fd = openSync(file, "r");
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("Expected a regular transcript file");
    const offset = Math.max(0, stat.size - maxBytes);
    const bytes = Buffer.alloc(stat.size - offset);
    if (readSync(fd, bytes, 0, bytes.length, offset) !== bytes.length) {
      throw new Error("Transcript changed during the check");
    }
    const lines = bytes.toString("utf8").split("\n");
    if (offset) lines.shift();
    const rows: HookEvent[] = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        rows.push(JSON.parse(line));
      } catch {
        throw new Error("Incomplete transcript at Stop");
      }
    }
    if (!rows.length) throw new Error("Empty transcript at Stop");
    return rows;
  } finally {
    closeSync(fd);
  }
}
