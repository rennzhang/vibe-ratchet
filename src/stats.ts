import { readEvents } from "./log.js";

function latency(samples: number[]) {
  const count = samples.length;
  if (!count) return { samples: 0, median: null, p95: null };
  samples.sort((a, b) => a - b);
  const middle = Math.floor(count / 2);
  const median = count % 2 ? samples[middle] : (samples[middle - 1] + samples[middle]) / 2;
  return { samples: count, median, p95: samples[Math.ceil(count * 0.95) - 1] };
}

export function printStats(cwd?: string, days = 7, json = false) {
  if (!Number.isSafeInteger(days) || days < 1 || days > 30) throw new Error("Use --days 1 to 30");
  const repairs = { requested: 0, fixed: 0, unresolved: 0, unknown: 0 };
  const totals = { days, checks: 0, repairs, gitBlocked: 0, warnings: 0, errors: 0, legacyEvents: 0, verificationEvents: 0 };
  const durations: number[] = [];
  const results = new Map<string, "fixed" | "unresolved" | "unknown">();
  for (const event of readEvents(cwd, days)) {
    if (event.verification) {
      totals.verificationEvents++;
      continue;
    }
    if (!event.version && !event.scope) {
      totals.legacyEvents++;
      continue;
    }
    const { stage, outcome, scope, repairId, durationMs } = event;
    totals.checks++;
    const warnings = event.warnings ?? 0;
    if (Number.isSafeInteger(warnings) && warnings > 0) totals.warnings += warnings;
    if (outcome === "error") totals.errors++;
    if (durationMs !== undefined && Number.isFinite(durationMs) && durationMs >= 0) durations.push(durationMs);
    if (stage === "staged" && outcome === "fail" && (scope === "global" || scope === "project")) {
      totals.gitBlocked++;
    }
    if (stage !== "stop") continue;
    // Newest first. Count requests in the window, even when no matching retry arrived.
    if (outcome === "repair-requested") {
      repairs.requested++;
      const result = repairId ? results.get(repairId) : undefined;
      repairs[result ?? "unknown"]++;
      if (repairId) results.delete(repairId);
    } else if (repairId && (outcome === "fixed" || outcome === "unresolved" || outcome === "unknown")) {
      if (!results.has(repairId)) results.set(repairId, outcome);
    }
  }
  const durationMs = latency(durations);
  if (json) return console.log(JSON.stringify({ ...totals, durationMs }, null, 2));
  const ms = (value: number | null) => value === null ? "—" : value + " ms";
  console.log([
    "Last " + days + (days === 1 ? " UTC day" : " UTC days"),
    "Events             " + totals.checks,
    "Repair requests    " + repairs.requested,
    "  Fixed            " + repairs.fixed,
    "  Unresolved       " + repairs.unresolved,
    "  Unknown          " + repairs.unknown,
    "Git hook blocks    " + totals.gitBlocked,
    "File warnings      " + totals.warnings,
    "Errors             " + totals.errors,
    "Median             " + ms(durationMs.median),
    "P95                " + ms(durationMs.p95),
  ].join("\n"));
  if (totals.legacyEvents || totals.verificationEvents) {
    console.log("Excluded events    " + totals.legacyEvents + " legacy, " + totals.verificationEvents + " verification");
  }
}
