import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t6tools/client-runtime/state/runtime";
import { AuthSourceControlWriteScope } from "@t6tools/contracts/auth";
import {
  GitRefName,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@t6tools/contracts/baseSchemas";
import type { ProjectAssemblyDryRunResult } from "@t6tools/contracts/projectAssembly";
import type {
  ProjectAssemblyMergeResult,
  ProjectAssemblyMergeStrategy,
} from "@t6tools/contracts/projectContext";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT } from "gt-react";
import {
  AlertTriangleIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  GitBranchIcon,
  MonitorIcon,
  RefreshCwIcon,
} from "lucide-react";
import { useState } from "react";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { textDirection } from "../../textDirection";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";

const MERGE_STRATEGIES: ReadonlyArray<ProjectAssemblyMergeStrategy> = [
  "merge",
  "squash",
  "cherry-pick",
];

function isMergeStrategy(value: string | null): value is ProjectAssemblyMergeStrategy {
  return value !== null && (MERGE_STRATEGIES as readonly string[]).includes(value);
}

export function ProjectAssemblyPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}) {
  const { environmentId, projectId } = props;
  const gt = useGT();
  const canWriteGit = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const statusAtom = projectEnvironment.assemblyStatus({
    environmentId,
    input: { projectId },
  });
  const statusResult = useAtomValue(statusAtom);
  const sessionsAtom = projectEnvironment.assemblySessionsList({
    environmentId,
    input: { projectId },
  });
  const sessionsResult = useAtomValue(sessionsAtom);
  const mergeWorkers = useAtomCommand(projectEnvironment.assemblyMerge, { reportFailure: false });
  const dryRunAssembly = useAtomCommand(projectEnvironment.assemblyDryRun, {
    reportFailure: false,
  });
  const resumeSession = useAtomCommand(projectEnvironment.assemblySessionsResume, {
    reportFailure: false,
  });
  const abortSession = useAtomCommand(projectEnvironment.assemblySessionsAbort, {
    reportFailure: false,
  });

  const [selectedOrder, setSelectedOrder] = useState<ReadonlyArray<ThreadId>>([]);
  const [targetBranchInput, setTargetBranchInput] = useState<string | null>(null);
  const [strategy, setStrategy] = useState<ProjectAssemblyMergeStrategy>("merge");
  const [merging, setMerging] = useState(false);
  const [dryRunning, setDryRunning] = useState(false);
  const [busySessionId, setBusySessionId] = useState<string | null>(null);
  const [confirmAbortSessionId, setConfirmAbortSessionId] = useState<string | null>(null);
  const [dryRunResult, setDryRunResult] = useState<ProjectAssemblyDryRunResult | null>(null);
  const [lastResult, setLastResult] = useState<ProjectAssemblyMergeResult | null>(null);

  const status = AsyncResult.isSuccess(statusResult) ? statusResult.value : null;
  const activeSessions = AsyncResult.isSuccess(sessionsResult) ? sessionsResult.value.sessions : [];
  const effectiveTargetBranch = targetBranchInput ?? status?.defaultBranch ?? "main";

  const refresh = () => {
    appAtomRegistry.refresh(statusAtom);
    appAtomRegistry.refresh(sessionsAtom);
  };

  const toggleWorker = (threadId: ThreadId, checked: boolean) => {
    setSelectedOrder((current) =>
      checked
        ? current.includes(threadId)
          ? current
          : [...current, threadId]
        : current.filter((id) => id !== threadId),
    );
  };

  const moveWorker = (threadId: ThreadId, delta: -1 | 1) => {
    setSelectedOrder((current) => {
      const idx = current.indexOf(threadId);
      if (idx === -1) return current;
      const nextIdx = idx + delta;
      if (nextIdx < 0 || nextIdx >= current.length) return current;
      const copy = [...current];
      const [item] = copy.splice(idx, 1);
      copy.splice(nextIdx, 0, item!);
      return copy;
    });
  };

  const handleMerge = async () => {
    if (selectedOrder.length === 0 || !effectiveTargetBranch.trim()) return;
    setMerging(true);
    const result = await mergeWorkers({
      environmentId,
      input: {
        projectId,
        targetBranch: GitRefName.make(effectiveTargetBranch.trim()),
        strategy,
        orderedWorkerThreadIds: selectedOrder,
      },
    });
    setMerging(false);
    if (result._tag === "Success") {
      setLastResult(result.value);
      appAtomRegistry.refresh(sessionsAtom);
      toastManager.add({
        type: result.value.conflictedWorkerThreadId ? "warning" : "success",
        title: result.value.conflictedWorkerThreadId
          ? gt`Integration stopped on merge conflict`
          : gt`Worker branches merged into integration worktree`,
      });
    } else {
      appAtomRegistry.refresh(sessionsAtom);
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not merge worker branches`,
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleDryRun = async () => {
    if (selectedOrder.length === 0 || !effectiveTargetBranch.trim()) return;
    setDryRunning(true);
    const result = await dryRunAssembly({
      environmentId,
      input: {
        projectId,
        targetBranch: GitRefName.make(effectiveTargetBranch.trim()),
        orderedWorkerThreadIds: selectedOrder,
      },
    });
    setDryRunning(false);
    if (result._tag === "Success") {
      setDryRunResult(result.value);
    } else {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not run conflict preview`,
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleSessionAction = async (
    sessionId: string,
    action: "resume" | "abort",
    options?: { readonly force?: boolean },
  ) => {
    setBusySessionId(sessionId);
    const result =
      action === "resume"
        ? await resumeSession({ environmentId, input: { projectId, sessionId } })
        : await abortSession({
            environmentId,
            input: {
              projectId,
              sessionId,
              ...(options?.force === true ? { force: true } : {}),
            },
          });
    setBusySessionId(null);
    setConfirmAbortSessionId((current) => (current === sessionId ? null : current));
    appAtomRegistry.refresh(sessionsAtom);
    if (result._tag === "Success") {
      toastManager.add({
        type: result.value.status === "conflicted" ? "warning" : "success",
        title:
          action === "abort"
            ? gt`Assembly session aborted and cleaned up`
            : result.value.status === "completed"
              ? gt`Assembly session completed`
              : gt`Assembly session paused on conflict`,
      });
    } else {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title:
          action === "abort"
            ? gt`Could not abort assembly session`
            : gt`Could not resume assembly session`,
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const workerNameById = new Map(
    (status?.workers ?? []).map((worker) => [worker.threadId, worker.title]),
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3 py-2">
        <div className="flex items-center gap-2">
          <PullRequestGlyph.merged className="size-4 text-muted-foreground" />
          <span className="text-xs font-medium text-foreground">
            <T>Worktree assembly</T>
          </span>
          {status && status.conflicts.length > 0 ? (
            <Badge size="sm" variant="warning">
              {status.conflicts.length}
            </Badge>
          ) : null}
        </div>
        <Button size="icon-xs" variant="ghost-muted" aria-label={gt`Refresh`} onClick={refresh}>
          <RefreshCwIcon />
        </Button>
      </div>

      {!status ? (
        <div className="flex flex-1 items-center justify-center p-4">
          <Spinner size="sm" />
        </div>
      ) : (
        <ScrollArea className="min-h-0 flex-1">
          <div className="flex flex-col gap-3 p-3">
            {status.conflicts.length > 0 ? (
              <Alert variant="warning" size="compact">
                <AlertTriangleIcon />
                <AlertTitle>
                  <T>Overlapping file edits detected</T>
                </AlertTitle>
                <AlertDescription>
                  <div className="flex flex-col gap-1">
                    {status.conflicts.map((conflict) => (
                      <div key={conflict.filePath} className="text-xs">
                        <code dir="ltr">{conflict.filePath}</code>
                        {" ("}
                        {conflict.workerThreadIds
                          .map((id) => workerNameById.get(id) ?? id)
                          .join(", ")}
                        {")"}
                      </div>
                    ))}
                  </div>
                </AlertDescription>
              </Alert>
            ) : null}

            {status.workers.length === 0 ? (
              <p className="py-4 text-center text-xs text-muted-foreground">
                <T>No active worker branches to assemble yet.</T>
              </p>
            ) : (
              <div className="flex flex-col gap-1.5">
                {status.workers.map((worker) => {
                  const orderIndex = selectedOrder.indexOf(worker.threadId);
                  const selected = orderIndex !== -1;
                  const selectable = worker.branch !== null;
                  return (
                    <div
                      key={worker.threadId}
                      className="flex flex-col gap-1.5 rounded-lg border border-border/60 bg-card p-2.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <label className="flex min-w-0 flex-1 items-center gap-2">
                          <Checkbox
                            checked={selected}
                            disabled={!selectable || !canWriteGit}
                            onCheckedChange={(checked) =>
                              toggleWorker(worker.threadId, checked === true)
                            }
                          />
                          <span className="truncate text-xs font-medium text-foreground">
                            {selected ? `#${orderIndex + 1} ` : ""}
                            {worker.title}
                          </span>
                        </label>
                        {selected ? (
                          <div className="flex items-center gap-0.5">
                            <Button
                              size="icon-xs"
                              variant="ghost-muted"
                              disabled={orderIndex === 0}
                              aria-label={gt`Move earlier`}
                              onClick={() => moveWorker(worker.threadId, -1)}
                            >
                              <ArrowUpIcon />
                            </Button>
                            <Button
                              size="icon-xs"
                              variant="ghost-muted"
                              disabled={orderIndex === selectedOrder.length - 1}
                              aria-label={gt`Move later`}
                              onClick={() => moveWorker(worker.threadId, 1)}
                            >
                              <ArrowDownIcon />
                            </Button>
                          </div>
                        ) : null}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {worker.branch ? (
                          <Badge size="sm" variant="secondary">
                            <GitBranchIcon />
                            <span dir="ltr">{worker.branch}</span>
                          </Badge>
                        ) : worker.deviceLabel === undefined ? (
                          <Badge size="sm" variant="outline">
                            <T>Shared checkout</T>
                          </Badge>
                        ) : (
                          <Badge size="sm" variant="outline">
                            <T>No commits here yet</T>
                          </Badge>
                        )}
                        {worker.deviceLabel === undefined ? null : (
                          <Badge size="sm" variant="outline">
                            <MonitorIcon />
                            <span dir={textDirection(worker.deviceLabel)}>
                              {worker.deviceLabel}
                            </span>
                          </Badge>
                        )}
                        {worker.modelSelection === null ? null : (
                          <Badge size="sm" variant="outline">
                            {worker.modelSelection.model}
                          </Badge>
                        )}
                        {worker.aheadCount > 0 ? (
                          <Badge size="sm" variant="info">
                            +{worker.aheadCount} commits
                          </Badge>
                        ) : null}
                        {worker.dirtyFileCount > 0 ? (
                          <Badge size="sm" variant="warning">
                            {worker.dirtyFileCount} uncommitted
                          </Badge>
                        ) : null}
                      </div>
                      {worker.changedFiles.length > 0 ? (
                        <div className="flex flex-wrap gap-1">
                          {worker.changedFiles.slice(0, 6).map((file) => (
                            <code
                              key={file}
                              dir="ltr"
                              className="rounded bg-muted px-1 py-0.5 text-3xs text-muted-foreground"
                            >
                              {file}
                            </code>
                          ))}
                          {worker.changedFiles.length > 6 ? (
                            <span className="text-3xs text-muted-foreground">
                              +{worker.changedFiles.length - 6}
                            </span>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}

            {canWriteGit && status.workers.some((worker) => worker.branch !== null) ? (
              <div className="flex flex-col gap-2 rounded-lg border border-border/70 bg-muted/30 p-3">
                <span className="text-xs font-medium text-foreground">
                  <T>Integrate selected branches in order</T>
                </span>
                <div className="flex items-center gap-2">
                  <Input
                    size="sm"
                    placeholder={gt`Base branch (e.g. main)`}
                    value={effectiveTargetBranch}
                    onChange={(event) => setTargetBranchInput(event.target.value)}
                  />
                  <Select
                    value={strategy}
                    onValueChange={(value) => {
                      if (isMergeStrategy(value)) setStrategy(value);
                    }}
                  >
                    <SelectTrigger size="sm">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="merge">{gt`Merge`}</SelectItem>
                      <SelectItem value="squash">{gt`Squash`}</SelectItem>
                      <SelectItem value="cherry-pick">{gt`Cherry-pick`}</SelectItem>
                    </SelectPopup>
                  </Select>
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={dryRunning || merging || selectedOrder.length === 0}
                    onClick={() => void handleDryRun()}
                  >
                    {dryRunning ? <Spinner size="xs" /> : <T>Preview conflicts</T>}
                  </Button>
                  <Button
                    size="xs"
                    className="flex-1"
                    disabled={merging || selectedOrder.length === 0}
                    onClick={() => void handleMerge()}
                  >
                    {merging ? (
                      <Spinner size="xs" />
                    ) : (
                      <PullRequestGlyph.merged className="size-3.5" />
                    )}
                    <T>Merge into integration worktree</T>
                  </Button>
                </div>
              </div>
            ) : null}

            {dryRunResult !== null ? (
              <Alert variant={dryRunResult.clean ? "info" : "warning"} size="compact">
                <AlertTitle>
                  {dryRunResult.clean ? (
                    <T>Dry-run merge preview: no conflicts detected</T>
                  ) : (
                    <T>Dry-run merge preview: conflicts predicted</T>
                  )}
                </AlertTitle>
                <AlertDescription>
                  <div className="flex flex-col gap-1 text-xs">
                    {dryRunResult.results.map((pair) => (
                      <div key={pair.workerThreadId}>
                        <code dir="ltr">{pair.branch}</code>:{" "}
                        {pair.hasConflicts
                          ? pair.conflictFiles.join(", ") || gt`conflict detected`
                          : gt`clean`}
                      </div>
                    ))}
                  </div>
                </AlertDescription>
              </Alert>
            ) : null}

            {activeSessions.length > 0 ? (
              <div className="flex flex-col gap-2">
                <span className="text-xs font-medium text-foreground">
                  <T>Active assembly sessions</T>
                </span>
                {activeSessions.map((session) => {
                  const busy = busySessionId === session.id;
                  const mergedCount = session.steps.filter((s) => s.status === "merged").length;
                  return (
                    <div
                      key={session.id}
                      className="flex flex-col gap-1.5 rounded-lg border border-border/70 bg-card p-2.5 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <code dir="ltr" className="font-medium text-foreground">
                          {session.integrationBranch}
                        </code>
                        <Badge
                          size="sm"
                          variant={session.status === "conflicted" ? "warning" : "secondary"}
                        >
                          {session.status} ({mergedCount}/{session.steps.length})
                        </Badge>
                      </div>
                      <div className="truncate text-2xs text-muted-foreground" dir="ltr">
                        {session.integrationWorktreePath}
                      </div>
                      {session.conflictFiles.length > 0 ? (
                        <div className="text-2xs text-warning">
                          <T>Conflicts:</T>{" "}
                          <code dir="ltr">{session.conflictFiles.join(", ")}</code>
                        </div>
                      ) : null}
                      {canWriteGit ? (
                        confirmAbortSessionId === session.id ? (
                          <div className="flex flex-col gap-1.5 rounded-md border border-warning/40 bg-warning/5 p-2">
                            <span className="text-2xs text-warning">
                              <T>
                                Aborting removes this integration worktree and branch. Any manual
                                edits or resolved conflicts inside it will be discarded.
                              </T>
                            </span>
                            <div className="flex items-center justify-end gap-1.5">
                              <Button
                                size="xs"
                                variant="ghost-muted"
                                disabled={busy}
                                onClick={() => setConfirmAbortSessionId(null)}
                              >
                                <T>Cancel</T>
                              </Button>
                              <Button
                                size="xs"
                                variant="destructive"
                                disabled={busy}
                                onClick={() =>
                                  void handleSessionAction(session.id, "abort", { force: true })
                                }
                              >
                                {busy ? <Spinner size="xs" /> : <T>Confirm discard &amp; abort</T>}
                              </Button>
                            </div>
                          </div>
                        ) : (
                          <div className="flex items-center justify-end gap-1.5 pt-1">
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={busy}
                              onClick={() => void handleSessionAction(session.id, "resume")}
                            >
                              {busy ? <Spinner size="xs" /> : <T>Resume</T>}
                            </Button>
                            <Button
                              size="xs"
                              variant="ghost-muted"
                              disabled={busy}
                              onClick={() => setConfirmAbortSessionId(session.id)}
                            >
                              <T>Abort &amp; clean up</T>
                            </Button>
                          </div>
                        )
                      ) : null}
                    </div>
                  );
                })}
              </div>
            ) : null}

            {lastResult !== null ? (
              <Alert
                variant={lastResult.conflictedWorkerThreadId ? "warning" : "info"}
                size="compact"
              >
                <AlertTitle>
                  {lastResult.conflictedWorkerThreadId ? (
                    <T>Merge paused on conflict</T>
                  ) : (
                    <T>Integration worktree ready</T>
                  )}
                </AlertTitle>
                <AlertDescription>
                  <div className="flex flex-col gap-1 text-xs">
                    <div>
                      <T>Branch:</T> <code dir="ltr">{lastResult.integrationBranch}</code>
                    </div>
                    <div>
                      <T>Path:</T> <code dir="ltr">{lastResult.integrationWorktreePath}</code>
                    </div>
                    {lastResult.conflictFiles.length > 0 ? (
                      <div>
                        <T>Conflicts:</T>{" "}
                        <code dir="ltr">{lastResult.conflictFiles.join(", ")}</code>
                      </div>
                    ) : null}
                  </div>
                </AlertDescription>
              </Alert>
            ) : null}
          </div>
        </ScrollArea>
      )}
    </div>
  );
}
