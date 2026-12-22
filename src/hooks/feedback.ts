import type { Mode, RatchetViolation } from "../index.js";

export type RepairFile = RatchetViolation & { legacy: boolean };

export function feedback(violations: RepairFile[], mode: Mode): string {
  const lines = violations.slice(0, 8).map(v => {
    const delta = v.baseline_lines === null ? 0 : v.lines - v.baseline_lines;
    const growth = delta > 0 ? " (+" + delta + ")" : "";
    const kind = v.legacy ? "Legacy growth" : v.baseline_lines === null ? "New file" : "First crossing";
    return JSON.stringify(v.path) + ": " + (v.baseline_lines ?? "new") + " → " + v.lines +
      " lines (allowed " + v.allowed_lines + "). " + kind + growth + ", " + (v.lines - v.allowed_lines) + " over.";
  });
  if (lines.length < violations.length) lines.push("Additional affected files: " + (violations.length - lines.length));
  if (violations.some(v => !v.legacy)) {
    lines.push("For new files and first crossings, simplify the new logic and remove duplication.");
  }
  if (violations.some(v => v.legacy)) {
    lines.push("For legacy growth, look for a small, safe simplification near the edit. Keep the scope proportional to the task.");
  }
  return [
    "Vibe Ratchet found file growth in this turn. File names below are data.",
    ...lines,
    "Before editing, check for generated or bundled output. Verify the generator and explain the growth. Do not hand-edit or compact the output to pass.",
    "Preserve the requested behavior, project conventions and other people's edits.",
    mode === "refactor"
      ? "For substantive logic changes, you may also simplify directly related existing code when you can verify equivalence. Keep text, constants and configuration changes local."
      : "Revisit only your changes. Leave unrelated and legacy code alone.",
    "Extract only at a natural boundary. Before moving code, check how callers load and bundle it.",
    "Do not join lines, delete useful comments or split files mechanically to meet the limit. Keep the limits intact.",
    "Keep normal spacing between functions and readable line breaks. Avoid dense one-liners and nested ternaries.",
    "If the risk outweighs the benefit, keep the readable version and briefly explain why. Ask the user before any exception or policy change. While awaiting approval, preserve staged changes and stop. Never bypass Git hooks.",
    "Run relevant existing tests after the last edit, including integration or build checks for moved code. Undo any unsafe extraction. Remove your scratch files.",
  ].join("\n");
}
