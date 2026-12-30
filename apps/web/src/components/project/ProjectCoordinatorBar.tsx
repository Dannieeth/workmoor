import { useAtomValue } from "@effect/atom-react";
import { partitionProjectWorkers } from "@t6tools/client-runtime/state/project-devices";
import { squashAtomCommandFailure } from "@t6tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t6tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t6tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t6tools/contracts/environment";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, part, plural } from "gt-react";
import {
  BookmarkIcon,
  EllipsisIcon,
  ListIcon,
  BookOpenIcon,
  MonitorIcon,
  SettingsIcon,
  SquareIcon,
  ArrowLeftIcon,
} from "lucide-react";
import { useNavigate } from "@tanstack/react-router";
import { scopeThreadRef } from "@t6tools/client-runtime/environment";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Menu, MenuTrigger, MenuItem, MenuPopup } from "../ui/menu";
import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";

import { useRightPanelStore } from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useProject, useQuietThreadShell } from "../../state/entities";
import { useProjectWorkers } from "../../state/projectWorkers";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";

export function ProjectCoordinatorBar(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadRef: ScopedThreadRef;
  readonly children: ReactNode;
  readonly panelOpen: boolean;
  readonly onAddThread: () => void;
  readonly onToggleTerminal: () => void;
  readonly detailsControl: ReactNode;
  readonly onOpenProjectSettings?: (() => void) | undefined;
}) {
  const { environmentId, projectId, threadRef, onOpenProjectSettings } = props;
  const gt = useGT();
  const deviceCount = useProject({ environmentId, projectId })?.devices?.length ?? 0;
  const workers = useProjectWorkers(environmentId, projectId);
  const coordinatorShell = useQuietThreadShell(threadRef);
  const coordinatorRunning =
    coordinatorShell !== null && coordinatorShell.source.activeRunId !== null;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn, { reportFailure: false });
  const [stoppingTarget, setStoppingTarget] = useState<"coordinator" | "workers" | null>(null);
  const tasksQueryAtom = projectEnvironment.tasksList({ environmentId, input: { projectId } });
  const contextQueryAtom = projectEnvironment.contextRead({ environmentId, input: { projectId } });
  const tasksResult = useAtomValue(tasksQueryAtom);
  const projectActivitySignature = [
    coordinatorShell?.source,
    ...workers.map(({ thread }) => thread),
  ]
    .map(
      (thread) =>
        thread &&
        `${thread.id}:${thread.activeRunId ?? ""}:${DateTime.toEpochMillis(thread.updatedAt)}`,
    )
    .join("|");
  const lastActivityRef = useRef(projectActivitySignature);
  // oxlint-disable-next-line t6code/no-unreasoned-state-sync -- refreshes tasks and artifacts when project coordinator or workers change state
  useEffect(() => {
    if (lastActivityRef.current === projectActivitySignature) return;
    lastActivityRef.current = projectActivitySignature;
    appAtomRegistry.refresh(tasksQueryAtom);
    appAtomRegistry.refresh(contextQueryAtom);
  }, [projectActivitySignature, tasksQueryAtom, contextQueryAtom]);

  const {
    running: runningWorkers,
    needsYou,
    openCount,
  } = partitionProjectWorkers(
    workers,
    AsyncResult.isSuccess(tasksResult) ? tasksResult.value.tasks : [],
  );
  const needsAttentionCount =
    needsYou.length +
    runningWorkers.filter(({ thread }) => thread.pendingRuntimeRequest !== null).length;
  const handleStopCoordinator = async () => {
    setStoppingTarget("coordinator");
    const result = await interruptTurn({
      environmentId,
      input: { threadId: threadRef.threadId, stopDelegatedTasks: false },
    });
    setStoppingTarget(null);
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not stop coordinator`,
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleStopAllWorkers = async () => {
    setStoppingTarget("workers");
    const failures: Array<string> = [];
    for (const worker of runningWorkers) {
      const result = await interruptTurn({
        environmentId: worker.environmentId,
        input: { threadId: worker.thread.id },
      });
      if (result._tag === "Failure") {
        failures.push(worker.thread.title);
      }
    }
    setStoppingTarget(null);
    if (failures.length > 0) {
      toastManager.add({
        type: "error",
        title: gt`Some workers could not be stopped`,
        description: failures.join(", "),
      });
    }
  };

  const navigate = useNavigate();
  const resetCoordinator = useAtomCommand(projectEnvironment.resetCoordinator, {
    reportFailure: false,
  });
  const [resetting, setResetting] = useState(false);

  const handleResetCoordinator = async () => {
    setResetting(true);
    const result = await resetCoordinator({
      environmentId,
      input: { projectId },
    });
    setResetting(false);
    if (result._tag === "Success") {
      useRightPanelStore
        .getState()
        .open(scopeThreadRef(environmentId, result.value.coordinatorThreadId), "project-threads");
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(
          scopeThreadRef(environmentId, result.value.coordinatorThreadId),
        ),
      });
    } else {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not start new coordinator session`,
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const openThreads = () => useRightPanelStore.getState().open(threadRef, "project-threads");
  const openAssembly = () => useRightPanelStore.getState().open(threadRef, "project-assembly");
  const assemblyAtom = projectEnvironment.assemblyStatus({ environmentId, input: { projectId } });
  const assembly = useAtomValue(assemblyAtom);
  const runningIds = runningWorkers.map(({ thread }) => thread.id);
  const workerState = workers.map(({ thread }) => thread.id).join("|") + ":" + runningIds.join("|");
  const previousWorkers = useRef(workerState);
  // oxlint-disable-next-line t6code/no-unreasoned-state-sync -- refresh Git status on worker transitions without rescanning for every message
  useEffect(() => {
    if (previousWorkers.current === workerState) return;
    previousWorkers.current = workerState;
    appAtomRegistry.refresh(assemblyAtom);
  }, [workerState, assemblyAtom]);
  const status = AsyncResult.isSuccess(assembly) ? assembly.value : null;
  const readyCount =
    status?.workers.filter(
      (worker) =>
        worker.branch &&
        worker.aheadCount > 0 &&
        !worker.dirtyFileCount &&
        !runningIds.includes(worker.threadId) &&
        !status.conflicts.some((c) => c.workerThreadIds.includes(worker.threadId)),
    ).length ?? 0;
  const canStop = canOperate && coordinatorRunning;
  return (
    <div className="flex min-w-0 flex-1 items-center gap-1">
      <span className="mr-1 rounded-lg bg-muted p-1.5 text-primary">
        <BookmarkIcon className="size-4" />
      </span>
      {props.children}
      <div className="flex items-center [-webkit-app-region:no-drag]">
        <Menu>
          <MenuTrigger
            render={<Button size="icon-xs" variant="ghost-muted" />}
            aria-label={gt`Thread actions`}
          >
            {resetting ? <Spinner size="xs" /> : <EllipsisIcon />}
          </MenuTrigger>
          <MenuPopup align="start">
            {canOperate && (
              <MenuItem disabled={resetting} onClick={() => void handleResetCoordinator()}>
                <T>New coordinator</T>
              </MenuItem>
            )}
            {canOperate && (
              <MenuItem onClick={props.onAddThread}>
                <T>Add existing thread</T>
              </MenuItem>
            )}
            <MenuItem onClick={openThreads}>
              <T>Tasks & threads</T>
              <Badge size="sm" variant="secondary">
                {openCount}
              </Badge>
            </MenuItem>
            {needsAttentionCount > 0 && (
              <MenuItem onClick={openThreads}>
                <T>Needs attention</T>
                <Badge size="sm" variant="warning">
                  {needsAttentionCount}
                </Badge>
              </MenuItem>
            )}
            {deviceCount > 0 && onOpenProjectSettings && (
              <MenuItem onClick={onOpenProjectSettings}>
                <MonitorIcon />
                {gt`${plural({ count: deviceCount + 1 }, { other: part`${{ count: deviceCount + 1 }} devices` })}`}
              </MenuItem>
            )}
            <MenuItem onClick={openAssembly}>
              <T>Assembly</T>
            </MenuItem>
            <MenuItem onClick={props.onToggleTerminal}>
              <T>Toggle terminal drawer</T>
            </MenuItem>
            {canStop && (
              <MenuItem disabled={!!stoppingTarget} onClick={() => void handleStopCoordinator()}>
                <T>Stop coordinator</T>
              </MenuItem>
            )}
            {canOperate && runningWorkers.length > 0 && (
              <MenuItem disabled={!!stoppingTarget} onClick={() => void handleStopAllWorkers()}>
                <T>Stop all workers</T>
              </MenuItem>
            )}
          </MenuPopup>
        </Menu>
      </div>
      <div className="ml-auto flex items-center gap-1 [-webkit-app-region:no-drag]">
        {canStop && (
          <Button
            size="icon-sm"
            variant="ghost-muted"
            disabled={!!stoppingTarget}
            aria-label={gt`Stop coordinator`}
            onClick={() => void handleStopCoordinator()}
          >
            {stoppingTarget === "coordinator" ? <Spinner size="xs" /> : <SquareIcon />}
          </Button>
        )}
        {!props.panelOpen && (
          <Button
            variant="ghost-muted"
            size="icon-sm"
            aria-label={gt`Threads`}
            onClick={openThreads}
          >
            <ListIcon />
          </Button>
        )}
        {props.detailsControl}
        <div className="relative">
          <Button
            size="icon-sm"
            variant="ghost-muted"
            aria-label={gt`Assembly`}
            onClick={openAssembly}
          >
            <PullRequestGlyph.merged className="size-4" />
          </Button>
          {readyCount > 0 && (
            <span className="pointer-events-none absolute -top-0.5 -right-0.5 rounded-full bg-primary px-1 text-2xs text-primary-foreground">
              {readyCount}
            </span>
          )}
        </div>
        {onOpenProjectSettings && (
          <Button
            variant="ghost-muted"
            size="icon-sm"
            onClick={onOpenProjectSettings}
            aria-label={gt`Project settings`}
          >
            <SettingsIcon />
          </Button>
        )}
      </div>
    </div>
  );
}

export function ProjectNavigation({
  active,
  onOpen,
}: {
  active: string | undefined;
  onOpen: (kind: "project-threads" | "project-context") => void;
}) {
  return (
    <div className="flex items-center gap-1 [-webkit-app-region:no-drag]">
      <Button
        size="sm"
        variant={active === "project-threads" ? "secondary" : "ghost-muted"}
        aria-pressed={active === "project-threads"}
        onClick={() => onOpen("project-threads")}
      >
        {active === "thread" ? <ArrowLeftIcon /> : <ListIcon />}
        <T>Threads</T>
      </Button>
      <Button
        size="sm"
        variant={active === "project-context" ? "secondary" : "ghost-muted"}
        aria-pressed={active === "project-context"}
        onClick={() => onOpen("project-context")}
      >
        <BookOpenIcon />
        <T>Context</T>
      </Button>
    </div>
  );
}
