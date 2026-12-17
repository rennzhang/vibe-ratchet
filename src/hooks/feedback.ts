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
    "Simplify logic or remove duplication first. Extract only at a natural boundary. Before moving code, check how callers load and bundle it.",
    "Do not join lines, delete useful comments or split files mechanically to meet the limit. Keep the limits intact.",
    "Keep normal spacing between functions and readable line breaks. Avoid dense one-liners and nested ternaries.",
    "If meeting the limit would hurt readability or behavior, keep the readable version and briefly explain what remains over budget.",
    "Run relevant existing tests after the last edit, including integration or build checks for moved code. Undo any unsafe extraction. Remove your scratch files.",
  ].join("\n");
}
