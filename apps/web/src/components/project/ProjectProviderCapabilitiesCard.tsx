import { resolveProviderToolGatingCapability } from "@t6tools/contracts/providerToolGating";
import { T } from "gt-react";
import { ShieldIcon } from "lucide-react";

import { Badge } from "../ui/badge";

const DISPLAYED_DRIVERS = [
  "claudeAgent",
  "pi",
  "codex",
  "opencode",
  "antigravity",
  "acpRegistry",
] as const;

export function ProjectProviderCapabilitiesCard() {
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border/60 bg-card p-3">
      <div className="flex items-center gap-1.5">
        <ShieldIcon className="size-3.5 text-muted-foreground" />
        <span className="text-xs font-medium text-foreground">
          <T>Provider tool-gating capability matrix</T>
        </span>
      </div>
      <div className="flex flex-col gap-1.5">
        {DISPLAYED_DRIVERS.map((driver) => {
          const cap = resolveProviderToolGatingCapability(driver);
          const badgeVariant =
            cap.level === "enforced" ? "info" : cap.level === "guardrail" ? "secondary" : "outline";
          return (
            <div
              key={driver}
              className="flex items-start justify-between gap-2 border-t border-border/40 pt-1.5 first:border-t-0 first:pt-0"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <code dir="ltr" className="text-xs font-medium text-foreground">
                    {driver}
                  </code>
                  <Badge size="sm" variant={badgeVariant}>
                    {cap.level}
                  </Badge>
                </div>
                <p className="mt-0.5 text-2xs text-muted-foreground">{cap.summary}</p>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
