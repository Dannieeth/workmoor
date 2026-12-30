import type { ProjectMemoryCandidate } from "@t6tools/contracts/projectMemoryCandidate";
import { T, useGT } from "gt-react";
import { BookmarkPlusIcon, CheckIcon, PinIcon, XIcon } from "lucide-react";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";

export function ProjectMemoryCandidatesCard(props: {
  readonly candidates: ReadonlyArray<ProjectMemoryCandidate>;
  readonly busyCandidateId: string | null;
  readonly canOperate: boolean;
  readonly onReview: (
    candidateId: string,
    decision: "approve" | "reject",
    pinned?: boolean,
  ) => void;
}) {
  const gt = useGT();
  const pending = props.candidates.filter((candidate) => candidate.status === "pending");
  if (pending.length === 0) return null;

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-primary/25 bg-primary/5 p-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <BookmarkPlusIcon className="size-3.5 text-primary" />
          <span className="text-xs font-medium text-foreground">
            <T>Pending memory candidates</T>
          </span>
          <Badge size="sm" variant="info">
            {pending.length}
          </Badge>
        </div>
        <span className="text-2xs text-muted-foreground">
          <T>Approve before sharing across workers</T>
        </span>
      </div>

      <div className="flex flex-col gap-1.5">
        {pending.map((candidate) => {
          const busy = props.busyCandidateId === candidate.id;
          return (
            <div
              key={candidate.id}
              className="flex flex-col gap-1.5 rounded-md border border-border/60 bg-card p-2"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-xs font-medium text-foreground">
                      {candidate.title}
                    </span>
                    <Badge size="sm" variant="outline">
                      {candidate.sourceKind}
                    </Badge>
                  </div>
                  <p className="mt-0.5 text-2xs text-muted-foreground">{candidate.summary}</p>
                </div>
                {props.canOperate ? (
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      size="icon-xs"
                      variant="ghost-muted"
                      disabled={busy}
                      aria-label={gt`Approve memory`}
                      onClick={() => props.onReview(candidate.id, "approve", false)}
                    >
                      <CheckIcon />
                    </Button>
                    <Button
                      size="icon-xs"
                      variant="ghost-muted"
                      disabled={busy}
                      aria-label={gt`Approve and pin memory`}
                      onClick={() => props.onReview(candidate.id, "approve", true)}
                    >
                      <PinIcon />
                    </Button>
                    <Button
                      size="icon-xs"
                      variant="ghost-muted"
                      disabled={busy}
                      aria-label={gt`Reject memory`}
                      onClick={() => props.onReview(candidate.id, "reject")}
                    >
                      <XIcon />
                    </Button>
                  </div>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
