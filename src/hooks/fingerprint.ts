import { createHash } from "node:crypto";

const maxLongLines = 256;

export type Fingerprint = {
  nonWhitespaceHash?: string;
  longLineHashes?: string[];
};

// Scope the digest to one request. Whitespace can be meaningful, so this is only a review signal.
function nonWhitespaceHash(content: string, repairId: string) {
  return createHash("sha256").update(repairId).update(content.replace(/\s+/gu, "")).digest("hex");
}

// Bound the per-file log size. A missing sample is different from zero long lines.
function longLineHashes(content: string, repairId: string) {
  const hashes: string[] = [];
  for (const line of content.split(/\r\n|\n|\r/)) {
    const text = line.trimEnd();
    if (text.length <= 120 || (text.length <= 240 && Array.from(text).length <= 120)) continue;
    if (hashes.length === maxLongLines) return;
    hashes.push(createHash("sha256").update(repairId).update(text).digest("hex").slice(0, 24));
  }
  return hashes;
}

function addedLongLines(before: string[], after: string[]) {
  const remaining = new Map<string, number>();
  for (const hash of before) remaining.set(hash, (remaining.get(hash) ?? 0) + 1);
  let added = 0;
  for (const hash of after) {
    const count = remaining.get(hash) ?? 0;
    if (count) remaining.set(hash, count - 1);
    else added++;
  }
  return added;
}

export function fingerprint(content: string, repairId: string): Fingerprint {
  return { nonWhitespaceHash: nonWhitespaceHash(content, repairId), longLineHashes: longLineHashes(content, repairId) };
}

export function compareFingerprint(file: Fingerprint, content: string, repairId: string) {
  const { nonWhitespaceHash: hash, longLineHashes: previous } = file;
  if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) return {};
  const formatOnlySuspected = nonWhitespaceHash(content, repairId) === hash;
  if (!Array.isArray(previous) || previous.length > maxLongLines ||
      !previous.every(value => typeof value === "string" && /^[a-f0-9]{24}$/.test(value))) {
    return { formatOnlySuspected };
  }
  const next = longLineHashes(content, repairId);
  return { formatOnlySuspected, addedLongLines: next && addedLongLines(previous, next) };
}
