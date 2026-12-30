import type { OrchestrationV2ThreadShell } from "@t6tools/contracts/orchestrationV2";

/**
 * Turn items that can start or end a subagent's user-only wait: its secret card. Filters that
 * drop subagent transcript updates must keep these, or the parent's "Input needed" never appears or never clears.
 */
export const turnItemCanChangeUserWait = (item: { readonly type: string }) =>
  item.type === "secret_request" || item.type === "user_message";

/**
 * A user-only card still asks the user after the run that posted it ends. So does a background
 * agent that waits for an approval.
 */
export function requestOutlivesRun(
  thread: Pick<OrchestrationV2ThreadShell, "pendingRuntimeRequest" | "runningSubagentCount">,
): boolean {
  const request = thread.pendingRuntimeRequest;
  if (request === null) return false;
  return (
    request.userOnly === true ||
    (request.kind !== "user_input" && (thread.runningSubagentCount ?? 0) > 0)
  );
}
