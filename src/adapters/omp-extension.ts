import type { Edit, HookEvent } from "../hooks/types.js";
import { checkStop } from "../hooks/runner.js";
import { extract, toolEdits } from "./omp.js";

type Response = { continue: true; additionalContext: string } | undefined;
type Listener = (event: HookEvent, context: { cwd?: string }) => Response;

type Extension = {
  on(name: "session_stop", handler: Listener): void;
  on(name: "tool_result" | "before_agent_start", handler: (
    event: HookEvent, context: { sessionManager: { getSessionId(): string } }
  ) => void): void;
};

export function registerGlobal(pi: Extension) {
  register(pi, true);
}

export default function register(pi: Extension, global = false) {
  // Keep native results only until this session stops. A new start also
  // clears an aborted turn that never reached session_stop.
  const pending = new Map<string, Map<string, Edit[]>>();
  pi.on("before_agent_start", (_, context) => {
    pending.delete(context.sessionManager.getSessionId());
  });
  pi.on("tool_result", (event, context) => {
    if (!event.parentToolCallId) return;
    const edits = toolEdits(event, event.input?.content);
    if (!edits.length) return;
    const session = context.sessionManager.getSessionId();
    const calls = pending.get(session) ?? new Map<string, Edit[]>();
    const children = calls.get(event.parentToolCallId) ?? [];
    children.push(...edits);
    calls.set(event.parentToolCallId, children);
    pending.set(session, calls);
  });
  pi.on("session_stop", (event, context) => {
    const nested = pending.get(event.session_id);
    pending.delete(event.session_id);
    const session = event.session_id ?? event.messages?.find((m: HookEvent) => m.role === "toolResult")?.toolCallId;
    const reason = checkStop("omp", context?.cwd || process.cwd(), session, Boolean(event.stop_hook_active),
      () => extract(event, nested), global);
    if (reason) return { continue: true, additionalContext: reason };
  });
}
