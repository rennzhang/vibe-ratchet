import { readEvents, type LogEntry, type Observation } from "./log.js";

function latency(samples: number[]) {
  const count = samples.length;
  if (!count) return { samples: 0, median: null, p95: null };
  samples.sort((a, b) => a - b);
  const middle = Math.floor(count / 2);
  const median = count % 2 ? samples[middle] : (samples[middle - 1] + samples[middle]) / 2;
  return { samples: count, median, p95: samples[Math.ceil(count * 0.95) - 1] };
}

type FixedFiles = {
  formatOnlySuspected: number; contentChanged: number; unknown: number;
  longLines: { comparedFiles: number; affectedFiles: number; added: number };
};

function countFixedFiles(counts: FixedFiles, request: LogEntry, observations?: Observation[]) {
  const signals = new Map(observations?.map(item => [item.path, item]));
  const requested = (request.files ?? []).filter(file => file.requested);
  for (const file of requested) {
    const { formatOnlySuspected: signal, addedLongLines } = signals.get(file.path) ?? {};
    if (addedLongLines !== undefined && Number.isSafeInteger(addedLongLines) && addedLongLines >= 0) {
      counts.longLines.comparedFiles++;
      if (addedLongLines > 0) counts.longLines.affectedFiles++;
      counts.longLines.added += addedLongLines;
    }
    if (signal === true) counts.formatOnlySuspected++;
    else if (signal === false) counts.contentChanged++;
    else counts.unknown++;
  }
  // Older events can have a file count without the corresponding details.
  if (request.requested > requested.length) counts.unknown += request.requested - requested.length;
}

export function printStats(cwd?: string, days = 7, json = false) {
  if (!Number.isSafeInteger(days) || days < 1 || days > 30) throw new Error("Use --days 1 to 30");
  const repairs = { requested: 0, fixed: 0, unresolved: 0, unknown: 0 };
  const longLines = { comparedFiles: 0, affectedFiles: 0, added: 0 };
  const fixedFiles = { formatOnlySuspected: 0, contentChanged: 0, unknown: 0, longLines };
  const coverage = {
    paths: 0, checked: 0, crossRepoPaths: 0, unchangedOrIgnored: 0, excluded: 0, errors: 0,
    notRegular: 0, outsideGit: 0, inaccessible: 0, gaps: Object.create(null) as Record<string, number>,
  };
  const totals = { days, checks: 0, repairs, fixedFiles, coverage, gitBlocked: 0, approvedFiles: 0, exemptedFiles: 0, warnings: 0, errors: 0,
    legacyEvents: 0, verificationEvents: 0, temporaryEvents: 0, workspaceEvents: 0, unclassifiedEvents: 0 };
  const durations: number[] = [];
  const results = new Map<string, {
    outcome: "fixed" | "unresolved" | "unknown";
    observations?: Observation[];
  }>();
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
    if (event.environment === "temporary") {
      totals.temporaryEvents++;
      if (!cwd) continue;
    } else if (event.environment === "workspace") {
      totals.workspaceEvents++;
    } else {
      totals.unclassifiedEvents++;
    }
    if (stage === "approval") {
      totals.approvedFiles += event.exceptions ?? 0;
      continue;
    }
    if (stage === "staged") totals.exemptedFiles += event.exceptions ?? 0;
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
    if (event.coverage) {
      const { paths, checked, crossRepo, skipped, gaps } = event.coverage;
      coverage.paths += paths;
      coverage.checked += checked;
      if (crossRepo) coverage.crossRepoPaths += paths;
      if (skipped) {
        coverage.notRegular += skipped.notRegular;
        coverage.outsideGit += skipped.outsideGit;
        coverage.inaccessible += skipped.inaccessible;
      } else if (outcome === "error") {
        coverage.errors += paths;
      } else {
        coverage.unchangedOrIgnored += paths - (event.changed ?? 0);
        coverage.excluded += (event.changed ?? 0) - checked;
      }
      for (const [gap, count] of Object.entries(gaps ?? {})) {
        coverage.gaps[gap] = (coverage.gaps[gap] ?? 0) + count;
      }
    }
    if (outcome === "repair-requested") {
      repairs.requested++;
      const result = repairId ? results.get(repairId) : undefined;
      repairs[result?.outcome ?? "unknown"]++;
      if (result?.outcome === "fixed") countFixedFiles(fixedFiles, event, result.observations);
      if (repairId) results.delete(repairId);
    } else if (repairId && (outcome === "fixed" || outcome === "unresolved" || outcome === "unknown")) {
      if (!results.has(repairId)) results.set(repairId, { outcome, observations: event.observations });
    }
  }
  const durationMs = latency(durations);
  if (json) return console.log(JSON.stringify({ ...totals, durationMs }, null, 2));
  const ms = (value: number | null) => value === null ? "—" : value + " ms";
  console.log([
    "Last " + days + (days === 1 ? " UTC day" : " UTC days"),
    "Events             " + totals.checks,
    "  Workspace        " + totals.workspaceEvents,
    "  Unclassified     " + totals.unclassifiedEvents,
    "Temporary events   " + totals.temporaryEvents + (cwd ? " (included)" : " (excluded)"),
    "Stop paths checked " + coverage.checked + " of " + coverage.paths,
    "  Across repos     " + coverage.crossRepoPaths,
    "  Unchanged/ignored " + coverage.unchangedOrIgnored + ", excluded " + coverage.excluded,
    "  Not regular      " + coverage.notRegular + ", outside Git " + coverage.outsideGit +
      ", inaccessible " + coverage.inaccessible + ", check errors " + coverage.errors,
    ...Object.entries(coverage.gaps).map(([reason, count]) => "  " + reason + " " + count),
    "Repair requests    " + repairs.requested,
    "  Fixed            " + repairs.fixed,
    "  Unresolved       " + repairs.unresolved,
    "  Unknown          " + repairs.unknown,
    "Files in fixed requests",
    "  Suspected whitespace-only  " + fixedFiles.formatOnlySuspected,
    "  Non-whitespace changed     " + fixedFiles.contentChanged,
    "  Comparison unavailable     " + fixedFiles.unknown,
    "  New lines over 120 chars   " + longLines.added +
      " (" + longLines.affectedFiles + " of " + longLines.comparedFiles + " compared files)",
    "Git hook blocks    " + totals.gitBlocked,
    "One-time exceptions (files)  " + totals.approvedFiles + " approved, " + totals.exemptedFiles + " applied",
    "File warnings      " + totals.warnings,
    "Errors             " + totals.errors,
    "Median             " + ms(durationMs.median),
    "P95                " + ms(durationMs.p95),
  ].join("\n"));
  if (totals.legacyEvents || totals.verificationEvents) {
    console.log("Excluded events    " + totals.legacyEvents + " legacy, " + totals.verificationEvents + " verification");
  }
}
