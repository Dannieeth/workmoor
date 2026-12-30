import type { ProjectLifecycleHookStatus } from "@t6tools/contracts/projectHooks";
import { T } from "gt-react";
import { CheckCircle2Icon, ShieldAlertIcon, ShieldCheckIcon, Trash2Icon } from "lucide-react";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";

export function ProjectLifecycleHooksCard(props: {
  readonly hooks: ReadonlyArray<ProjectLifecycleHookStatus>;
  readonly busyHookId: string | null;
  readonly canApprove: boolean;
  readonly onApprove: (hookId: string, commandSha256: string) => void;
  readonly onRevoke: (hookId: string) => void;
}) {
  if (props.hooks.length === 0) {
    return (
      <div className="rounded-lg border border-border/60 bg-card p-3 text-xs text-muted-foreground">
        <T>
          No lifecycle hooks configured in t6.json. Add a lifecycleHooks array in t6.json to run
          approved verification commands across all providers.
        </T>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      {props.hooks.map((hook) => {
        const busy = props.busyHookId === hook.spec.id;
        return (
          <div
            key={hook.spec.id}
            className="flex flex-col gap-1.5 rounded-lg border border-border/60 bg-card p-2.5 text-xs"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                {hook.approved ? (
                  <ShieldCheckIcon className="size-3.5 text-primary" />
                ) : (
                  <ShieldAlertIcon className="size-3.5 text-warning" />
                )}
                <span className="font-medium text-foreground">{hook.spec.id}</span>
                <Badge size="sm" variant="outline">
                  {hook.spec.event}
                </Badge>
              </div>
              <Badge size="sm" variant={hook.approved ? "secondary" : "warning"}>
                {hook.approved ? <T>Approved</T> : <T>Needs approval</T>}
              </Badge>
            </div>

            <code
              dir="ltr"
              className="overflow-x-auto rounded bg-muted px-2 py-1 font-mono text-2xs text-foreground"
            >
              {hook.spec.command}
            </code>

            <div className="flex items-center justify-between gap-2">
              <code className="font-mono text-3xs text-muted-foreground" dir="ltr">
                {`SHA-256: ${hook.commandSha256.slice(0, 16)}`}
              </code>
              {props.canApprove ? (
                <div className="flex items-center gap-1.5">
                  {hook.approved ? (
                    <Button
                      size="xs"
                      variant="ghost-muted"
                      disabled={busy}
                      onClick={() => props.onRevoke(hook.spec.id)}
                    >
                      <Trash2Icon />
                      <T>Revoke</T>
                    </Button>
                  ) : (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      onClick={() => props.onApprove(hook.spec.id, hook.commandSha256)}
                    >
                      <CheckCircle2Icon />
                      <T>Approve hash</T>
                    </Button>
                  )}
                </div>
              ) : null}
            </div>
          </div>
        );
      })}
    </div>
  );
}
