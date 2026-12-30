import { formatCompactRelativeTime } from "@t6tools/client-runtime/relative-time";
import type { ProjectContextFileMeta } from "@t6tools/contracts/projectContext";
import { T, useMessages } from "gt-react";
import { ChevronRightIcon, FileTextIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";

export function ProjectSection({
  title,
  children,
  defaultExpanded = true,
}: {
  title: ReactNode;
  children: ReactNode;
  defaultExpanded?: boolean;
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  return (
    <section>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
        className="flex w-full cursor-pointer items-center gap-1 rounded-md px-2 py-2 text-xs text-muted-foreground hover:text-foreground"
      >
        {title}
        <ChevronRightIcon aria-hidden className={cn("size-3", expanded && "rotate-90")} />
      </button>
      {expanded && children}
    </section>
  );
}

export function ProjectArtifactsStrip({
  files,
  onOpen,
  compact = false,
}: {
  files: readonly ProjectContextFileMeta[];
  onOpen: () => void;
  compact?: boolean;
}) {
  const m = useMessages();
  const now = Date.parse(`${useNowMinute()}:00.000Z`);
  if (!files.length) return null;
  const cards = (
    <div className={cn("flex overflow-x-auto py-1", compact ? "gap-1.5" : "gap-2 px-2")}>
      {files.map((file) => {
        const extension = file.name.match(/\.([a-z\d]{1,6})$/i)?.[1]?.toUpperCase();
        return (
          <button
            key={file.id}
            type="button"
            onClick={onOpen}
            aria-label={file.name}
            className={cn(
              "relative shrink-0 cursor-pointer overflow-hidden rounded-lg border border-border/60 bg-card hover:border-foreground/30 focus-visible:-outline-offset-2",
              compact ? "w-14" : "w-26",
            )}
          >
            <span
              className={cn(
                "flex items-center justify-center gap-1 bg-muted/70 text-muted-foreground",
                compact ? "h-10 flex-col gap-0.5" : "h-16",
              )}
            >
              <FileTextIcon className={compact ? "size-3" : "size-5"} />
              {extension && <span className="text-3xs font-medium">{extension}</span>}
            </span>
            {!compact && (
              <>
                {now - Date.parse(file.updatedAt) < 3 * 86400000 && (
                  <span className="absolute top-1 left-1 rounded bg-info px-1 text-3xs text-white">
                    <T>New</T>
                  </span>
                )}
                <span className="flex items-center justify-between gap-1 border-t border-border/50 px-1.5 py-1 text-2xs">
                  <span dir="auto" className="truncate">
                    {file.name}
                  </span>
                  <span className="shrink-0 text-muted-foreground">
                    {formatCompactRelativeTime(file.updatedAt, m, now)}
                  </span>
                </span>
              </>
            )}
          </button>
        );
      })}
    </div>
  );
  return compact ? cards : <ProjectSection title={<T>Artifacts</T>}>{cards}</ProjectSection>;
}
