import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t6tools/client-runtime/environment";
import {
  isThreadWorking,
  partitionProjectWorkers,
  type ProjectWorker,
  type ProjectWorkerRow,
  filterProjectWorkers,
} from "@t6tools/client-runtime/state/project-devices";
import { squashAtomCommandFailure } from "@t6tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t6tools/contracts/auth";
import type { EnvironmentId, ProjectId, ThreadId } from "@t6tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t6tools/contracts/environment";
import { isListedThreadLineage } from "@t6tools/contracts/orchestrationV2";
import type { ProjectContextFileMeta } from "@t6tools/contracts/projectContext";
import type { ProjectTask } from "@t6tools/contracts/projectTask";
import { useNavigate } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT } from "gt-react";
import {
  ArrowUpRightIcon,
  CircleDashedIcon,
  CheckCircle2Icon,
  SearchIcon,
  LogOutIcon,
  MonitorIcon,
  RotateCcwIcon,
  SendIcon,
  SquareIcon,
} from "lucide-react";
import { useState } from "react";

import { ProjectArtifactsStrip, ProjectSection } from "./ProjectArtifactsStrip";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Dialog, DialogPopup, DialogHeader, DialogTitle, DialogPanel } from "../ui/dialog";
import { useRightPanelStore } from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useProjectWorkers } from "../../state/projectWorkers";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentScope } from "../../state/session";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { textDirection } from "../../textDirection";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";

export function ProjectThreadsPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly coordinatorThreadRef: ScopedThreadRef;
}) {
  const { environmentId, projectId, coordinatorThreadRef } = props;
  const gt = useGT();
  const navigate = useNavigate();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const releaseThread = useAtomCommand(projectEnvironment.releaseThread, { reportFailure: false });
  const handBackTask = useAtomCommand(projectEnvironment.tasksHandBack, { reportFailure: false });
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn, { reportFailure: false });
  const tasksQueryAtom = projectEnvironment.tasksList({
    environmentId,
    input: { projectId },
  });
  const tasksResult = useAtomValue(tasksQueryAtom);
  const tasks: ReadonlyArray<ProjectTask> = AsyncResult.isSuccess(tasksResult)
    ? tasksResult.value.tasks
    : [];
  const settle = useOrchestrationCommand(threadEnvironment.settle);
  const reopen = useOrchestrationCommand(threadEnvironment.unsettle);
  const context = useAtomValue(
    projectEnvironment.contextRead({ environmentId, input: { projectId } }),
  );
  const files = AsyncResult.isSuccess(context)
    ? context.value.files.filter((file) => file.kind === "artifact")
    : [];
  const openContext = () =>
    useRightPanelStore.getState().open(coordinatorThreadRef, "project-context");
  const [busyId, setBusyId] = useState<string | null>(null);
  const workers = useProjectWorkers(environmentId, projectId);

  const openWorkerBeside = (worker: ProjectWorker) => {
    useRightPanelStore
      .getState()
      .openThread(coordinatorThreadRef, worker.thread.id, worker.environmentId);
  };

  const openWorkerInMain = (worker: ProjectWorker) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(worker.environmentId, worker.thread.id)),
    });
  };

  const handleStopWorker = async (worker: ProjectWorker) => {
    setBusyId(worker.thread.id);
    const result = await interruptTurn({
      environmentId: worker.environmentId,
      input: { threadId: worker.thread.id },
    });
    setBusyId(null);
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not stop worker thread`,
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleReleaseWorker = async (worker: ProjectWorker) => {
    setBusyId(worker.thread.id);
    const result = await releaseThread({
      environmentId: worker.environmentId,
      input: { projectId: worker.thread.projectId, threadId: worker.thread.id },
    });
    setBusyId(null);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Removed thread from project workers`,
      });
    } else {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not remove thread from project`,
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleHandBackTask = async (task: ProjectTask) => {
    setBusyId(task.id);
    const result = await handBackTask({
      environmentId,
      input: {
        projectId,
        taskId: task.id,
      },
    });
    setBusyId(null);
    if (result._tag === "Success") {
      appAtomRegistry.refresh(tasksQueryAtom);
      if (result.value.notifiedCoordinator) {
        toastManager.add({
          type: "success",
          title: gt`Handed back to coordinator`,
        });
      } else {
        toastManager.add({
          type: "warning",
          title: gt`Coordinator could not be notified`,
          description: gt`Open the project coordinator and retry handing back.`,
        });
      }
    } else {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not hand back to coordinator`,
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  return (
    <ProjectThreadList
      workers={workers}
      tasks={tasks}
      files={files}
      busyId={busyId}
      actions={{
        canOperate,
        onOpenContext: openContext,
        onOpenBeside: openWorkerBeside,
        onOpenInMain: openWorkerInMain,
        onStop: handleStopWorker,
        onRelease: handleReleaseWorker,
        onHandBack: canOperate ? handleHandBackTask : undefined,
        onSetResolved: async (worker, resolved) => {
          const {
            environmentId,
            thread: { id: threadId },
          } = worker;
          setBusyId(threadId);
          if (resolved) await settle({ environmentId, input: { threadId } });
          else await reopen({ environmentId, input: { threadId, reason: "user" } });
          setBusyId(null);
        },
      }}
    />
  );
}

interface WorkerActions {
  canOperate: boolean;
  onSetResolved: (worker: ProjectWorker, resolved: boolean) => void;
  onOpenContext: () => void;
  onOpenBeside: (worker: ProjectWorker) => void;
  onOpenInMain: (worker: ProjectWorker) => void;
  onStop: (worker: ProjectWorker) => Promise<void>;
  onRelease: (worker: ProjectWorker) => Promise<void>;
  onHandBack: ((task: ProjectTask) => Promise<void>) | undefined;
}

export function ProjectThreadList({
  workers,
  tasks,
  files,
  actions,
  busyId,
}: {
  workers: readonly ProjectWorker[];
  tasks: readonly ProjectTask[];
  files: readonly ProjectContextFileMeta[];
  actions: WorkerActions;
  busyId: string | null;
}) {
  const gt = useGT();
  const [search, setSearch] = useState("");
  const { running, needsYou, idle, resolved } = partitionProjectWorkers(workers, tasks);
  const linkedFiles = new Map<ThreadId, ProjectContextFileMeta[]>();
  for (const file of files) {
    if (!file.sourceThreadId) continue;
    const linked = linkedFiles.get(file.sourceThreadId);
    if (linked) linked.push(file);
    else linkedFiles.set(file.sourceThreadId, [file]);
  }
  const groups = [
    { key: "running", label: gt`Running`, rows: running },
    { key: "needsYou", label: gt`Needs you`, rows: needsYou },
    { key: "idle", label: gt`Idle`, rows: idle },
    { key: "resolved", label: gt`Resolved`, rows: resolved },
  ] as const;
  const visible = groups
    .map((group) => ({ ...group, rows: filterProjectWorkers(group.rows, search) }))
    .filter((group) => group.rows.length);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 px-3 py-2">
        <InputGroup>
          <InputGroupAddon>
            <SearchIcon />
          </InputGroupAddon>
          <InputGroupInput
            size="sm"
            type="search"
            aria-label={gt`Search threads`}
            placeholder={gt`Search threads`}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </InputGroup>
      </div>
      <ScrollArea className="min-h-0 flex-1">
        <div className="flex min-w-0 flex-col gap-3 p-2">
          <ProjectArtifactsStrip files={files} onOpen={actions.onOpenContext} />
          {workers.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border/70 p-4 text-center">
              <p className="text-xs font-medium text-foreground">
                <T>No project worker threads yet</T>
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                <T>
                  Describe a goal in the coordinator chat on the left. It will break work into
                  isolated worktree threads and summarize their results here.
                </T>
              </p>
            </div>
          ) : null}

          {workers.length > 0 && visible.length === 0 && (
            <p className="py-6 text-center text-xs text-muted-foreground">
              <T>No matching threads</T>
            </p>
          )}
          {visible.map(({ key, label, rows }) => (
            <ProjectSection
              key={search.trim() ? `search-${key}` : key}
              title={`${label} · ${rows.length}`}
              defaultExpanded={key !== "resolved" || !!search.trim()}
            >
              {rows.map((worker) => (
                <WorkerRow
                  key={`${worker.environmentId}:${worker.thread.id}`}
                  worker={worker}
                  group={key}
                  statusLabel={label}
                  busy={busyId === worker.thread.id || busyId === worker.task?.id}
                  files={linkedFiles.get(worker.thread.id) ?? []}
                  {...actions}
                />
              ))}
            </ProjectSection>
          ))}
        </div>
      </ScrollArea>
    </div>
  );
}

function WorkerRow(
  props: WorkerActions & {
    worker: ProjectWorkerRow;
    statusLabel: string;
    group: "running" | "needsYou" | "idle" | "resolved";
    busy: boolean;
    files: readonly ProjectContextFileMeta[];
  },
) {
  const { worker, group, busy, files } = props;
  const { thread, deviceLabel, task, title, summary, environmentId } = worker;
  const gt = useGT();
  const remoteCanOperate = useEnvironmentScope(
    deviceLabel === null ? null : environmentId,
    AuthOrchestrationOperateScope,
  );
  const canOperate = deviceLabel === null ? props.canOperate : remoteCanOperate;
  const resolved = group === "resolved";
  const running = group === "running";
  const toggleLabel = resolved ? gt`Reopen` : gt`Settle`;
  return (
    <div className="group/worker flex items-start gap-2.5 rounded-lg px-2 py-2 hover:bg-accent/40 focus-within:bg-accent/40">
      <div className="relative mt-1 flex size-3.5 shrink-0 items-center justify-center text-muted-foreground">
        {running ? (
          <Spinner size="xs" />
        ) : resolved ? (
          <CheckCircle2Icon className="size-3.5" />
        ) : group === "needsYou" ? (
          <span className="size-2 rounded-full bg-warning" />
        ) : (
          <CircleDashedIcon className="size-3.5" />
        )}
        {files.length > 0 && (
          <span className="absolute top-5 left-1/2 h-11 w-3 rounded-bl-md border-b border-l border-border" />
        )}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex h-5 items-center gap-1">
          {deviceLabel && (
            <Tooltip>
              <TooltipTrigger render={<span />}>
                <MonitorIcon className="size-3 text-muted-foreground" />
              </TooltipTrigger>
              <TooltipPopup>{deviceLabel}</TooltipPopup>
            </Tooltip>
          )}
          <Tooltip>
            <TooltipTrigger
              render={<button type="button" />}
              className="min-w-0 flex-1 cursor-pointer truncate text-left text-sm font-medium hover:underline"
              dir={textDirection(title)}
              onClick={() => props.onOpenBeside(worker)}
            >
              {title || gt`Thread`}
            </TooltipTrigger>
            <TooltipPopup>
              <div dir="auto">{title}</div>
              {summary && <div dir="auto">{summary}</div>}
            </TooltipPopup>
          </Tooltip>
          {running && canOperate && (
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Stop worker`}
              title={gt`Stop worker`}
              disabled={busy}
              onClick={() => void props.onStop(worker)}
            >
              <SquareIcon />
            </Button>
          )}
          {task?.humanSteered && props.onHandBack && (
            <Button
              size="xs"
              variant="ghost-muted"
              disabled={busy}
              onClick={() => void props.onHandBack?.(task)}
            >
              <SendIcon />
              <T>Hand back</T>
            </Button>
          )}
          <div className="flex w-0 shrink-0 overflow-hidden group-hover/worker:w-auto group-focus-within/worker:w-auto [@media(hover:none)]:w-auto">
            {!running && canOperate && (
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={toggleLabel}
                title={toggleLabel}
                disabled={busy}
                onClick={() => props.onSetResolved(worker, !resolved)}
              >
                {resolved ? <RotateCcwIcon /> : <CheckCircle2Icon />}
              </Button>
            )}
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Open in main view`}
              title={gt`Open in main view`}
              onClick={() => props.onOpenInMain(worker)}
            >
              <ArrowUpRightIcon />
            </Button>
            {!isThreadWorking(thread) && canOperate && (
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Remove from project workers`}
                title={gt`Remove from project workers`}
                disabled={busy}
                onClick={() => void props.onRelease(worker)}
              >
                <LogOutIcon />
              </Button>
            )}
          </div>
        </div>
        <p className="truncate text-xs text-muted-foreground" dir="auto">
          {summary || props.statusLabel}
        </p>
        {files.length > 0 && (
          <ProjectArtifactsStrip compact files={files} onOpen={props.onOpenContext} />
        )}
      </div>
    </div>
  );
}

export function ProjectThreadPicker({
  coordinatorThreadRef,
  projectId,
  onClose,
}: {
  coordinatorThreadRef: ScopedThreadRef;
  projectId: ProjectId;
  onClose: () => void;
}) {
  const { environmentId } = coordinatorThreadRef;
  const gt = useGT();
  const [adopting, setAdopting] = useState(false);
  const allThreads = useAtomValue(environmentThreadShells.environmentThreadsAtom(environmentId));
  const adoptThread = useAtomCommand(projectEnvironment.adoptThread, { reportFailure: false });
  const [selectedAdoptId, setSelectedAdoptId] = useState<string>("");
  const adoptableThreads = allThreads
    .filter(
      (thread) =>
        thread.deletedAt === null &&
        thread.archivedAt === null &&
        thread.projectId === projectId &&
        thread.projectRole !== "coordinator" &&
        thread.projectRole !== "worker" &&
        isListedThreadLineage(thread.lineage) &&
        !isThreadWorking(thread),
    )
    .toSorted((a, b) => DateTime.toEpochMillis(b.updatedAt) - DateTime.toEpochMillis(a.updatedAt));

  const handleAdopt = async () => {
    if (!selectedAdoptId) return;
    setAdopting(true);
    const result = await adoptThread({
      environmentId,
      input: { projectId, threadId: selectedAdoptId as ThreadId },
    });
    setAdopting(false);
    if (result._tag === "Success") {
      onClose();

      useRightPanelStore.getState().openThread(coordinatorThreadRef, result.value.threadId);
      toastManager.add({
        type: "success",
        title: gt`Thread added to project`,
      });
    } else {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not add thread to project`,
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>Add existing thread</T>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          {" "}
          <div className="flex shrink-0 flex-col gap-2 ">
            <p className="text-xs text-muted-foreground">
              <T>
                Bring an existing standalone thread into this project so the coordinator and project
                context include it.
              </T>
            </p>
            {adoptableThreads.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                <T>No idle standalone threads available to add.</T>
              </p>
            ) : (
              <div className="flex items-center gap-2">
                <div className="min-w-0 flex-1">
                  <Select
                    value={selectedAdoptId}
                    onValueChange={(value) => setSelectedAdoptId(value ?? "")}
                  >
                    <SelectTrigger size="sm">
                      <SelectValue placeholder={gt`Choose a thread...`} />
                    </SelectTrigger>
                    <SelectPopup>
                      {adoptableThreads.map((candidate) => (
                        <SelectItem key={candidate.id} value={candidate.id}>
                          {candidate.title}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
                <Button
                  size="xs"
                  disabled={!selectedAdoptId || adopting}
                  onClick={() => void handleAdopt()}
                >
                  {adopting ? <Spinner size="xs" /> : <T>Add</T>}
                </Button>
              </div>
            )}
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
