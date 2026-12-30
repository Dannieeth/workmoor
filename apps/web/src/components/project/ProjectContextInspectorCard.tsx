import type { ProjectContextInspectionSnapshot } from "@t6tools/contracts/projectMemoryCandidate";
import { T, useGT } from "gt-react";
import { EyeIcon, RefreshCwIcon } from "lucide-react";
import { useState } from "react";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";

export function ProjectContextInspectorCard(props: {
  readonly inspection: ProjectContextInspectionSnapshot | null;
  readonly loading: boolean;
  readonly onRefresh: () => void;
}) {
  const gt = useGT();
  const [showPrompt, setShowPrompt] = useState(false);

  if (props.inspection === null) {
    return (
      <div className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-card p-2.5">
        <span className="text-xs text-muted-foreground">
          <T>Inspect compiled context payload and UTF-8 byte budget.</T>
        </span>
        <Button size="xs" variant="outline" disabled={props.loading} onClick={props.onRefresh}>
          <EyeIcon />
          <T>Inspect</T>
        </Button>
      </div>
    );
  }

  const { inspection } = props;
  const usagePct =
    inspection.budgetBytes > 0
      ? Math.min(100, Math.round((inspection.totalBytes / inspection.budgetBytes) * 100))
      : 0;

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border/60 bg-card p-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <EyeIcon className="size-3.5 text-muted-foreground" />
          <span className="text-xs font-medium text-foreground">
            <T>Compiled context inspector</T>
          </span>
          <Badge size="sm" variant={inspection.truncated ? "warning" : "secondary"}>
            {inspection.totalBytes} / {inspection.budgetBytes} B ({usagePct}%)
          </Badge>
        </div>
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label={gt`Refresh`}
          disabled={props.loading}
          onClick={props.onRefresh}
        >
          <RefreshCwIcon />
        </Button>
      </div>

      <div className="flex flex-col gap-1">
        {inspection.sections.map((section) => (
          <div
            key={section.label}
            className="flex items-center justify-between gap-2 text-2xs text-muted-foreground"
          >
            <span className="truncate">{section.label}</span>
            <div className="flex items-center gap-1.5">
              <span>{section.byteLength} B</span>
              {section.truncated ? (
                <Badge size="sm" variant="warning">
                  <T>Truncated</T>
                </Badge>
              ) : null}
            </div>
          </div>
        ))}
      </div>

      {inspection.matchedRuleFiles.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1">
          <span className="text-2xs text-muted-foreground">
            <T>Path rules:</T>
          </span>
          {inspection.matchedRuleFiles.map((file) => (
            <Badge key={file} size="sm" variant="outline">
              <span dir="ltr">{file}</span>
            </Badge>
          ))}
        </div>
      ) : null}

      <div className="flex items-center justify-end">
        <Button size="xs" variant="ghost-muted" onClick={() => setShowPrompt((prev) => !prev)}>
          {showPrompt ? <T>Hide raw payload</T> : <T>Show raw payload</T>}
        </Button>
      </div>

      {showPrompt ? (
        <pre className="max-h-56 overflow-auto rounded-md border border-border/60 bg-background p-2 font-mono text-2xs whitespace-pre-wrap text-foreground">
          {inspection.compiledPrompt || gt`(Empty project context)`}
        </pre>
      ) : null}
    </div>
  );
}
