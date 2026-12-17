import type { HookEvent } from "../hooks/types.js";
import { checkStop } from "../hooks/runner.js";
import { extract } from "./omp.js";

type Response = { continue: true; additionalContext: string } | undefined;
type Listener = (event: HookEvent, context: { cwd?: string }) => Response;

type Extension = { on(name: "session_stop", handler: Listener): void };

export function registerGlobal(pi: Extension) {
  register(pi, true);
}

export default function register(pi: Extension, global = false) {
  pi.on("session_stop", (event, context) => {
    const session = event.session_id ?? event.messages?.find((m: HookEvent) => m.role === "toolResult")?.toolCallId;
    const reason = checkStop("omp", context?.cwd || process.cwd(), session, Boolean(event.stop_hook_active),
      () => extract(event), global);
    if (reason) return { continue: true, additionalContext: reason };
  });
}
