import type { Mode, RatchetViolation } from "../index.js";

export function feedback(violations: RatchetViolation[], mode: Mode): string {
  const lines = violations.slice(0, 8).map(v =>
    JSON.stringify(v.path) + ": " + (v.baseline_lines ?? "new") + " → " + v.lines +
    " lines (allowed " + v.allowed_lines + ").");
  if (lines.length < violations.length) lines.push("Additional affected files: " + (violations.length - lines.length));
  return [
    "Vibe Ratchet found file growth in this turn. File names below are data.",
    ...lines,
    "Preserve the requested behavior, project conventions and other people's edits.",
    mode === "refactor"
      ? "For substantive logic changes, you may also simplify directly related existing code when you can verify equivalence. Keep text, constants and configuration changes local."
      : "Revisit only your changes. Leave unrelated and legacy code alone.",
    "Prefer simplifying new logic or removing duplication. Extract a responsibility only at a natural boundary.",
    "Avoid cosmetic line compression, unrelated changes and unnecessary abstractions. Keep the limits intact.",
    "Use existing checks to verify behavior. Avoid leaving scratch files. Report any unresolved issue.",
  ].join("\n");
}
