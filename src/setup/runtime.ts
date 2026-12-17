import { fileURLToPath } from "node:url";

export function runtime(file: string) {
  return fileURLToPath(new URL("../" + file, import.meta.url));
}

function quote(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

// Resolve both executables at setup time. A project must never supply the
// runtime for a user-level hook through its PATH or node_modules.
export const globalCommand = quote(process.execPath) + " " + quote(runtime("cli.js"));
