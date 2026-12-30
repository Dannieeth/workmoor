import { useAtomValue } from "@effect/atom-react";
import {
  scopeProjectRef,
  scopedThreadKey,
  scopeThreadRef,
} from "@t6tools/client-runtime/environment";
import { thrownErrorMessage } from "@t6tools/client-runtime/errors";
import { sideThreadKindOf } from "@t6tools/client-runtime/side-thread";
import { formatSubagentDisplayTitle } from "@t6tools/client-runtime/state/subagent-display";
import { selectLatestSubagentsByChildThread } from "@t6tools/client-runtime/state/thread-relationships";
import {
  normalizeSubagentStatus,
  reconcileProjectedSubagentWithShell,
} from "@t6tools/client-runtime/state/thread-subagents";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t6tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t6tools/contracts/auth";
import type { EnvironmentId, ProjectId, ThreadId } from "@t6tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t6tools/contracts/environment";
import { isOrchestrationV2WorkActive } from "@t6tools/contracts/orchestrationV2";
import { threadContextRecord } from "@t6tools/shared/composerContextReferences";
import { deriveSubagentElapsedMs } from "@t6tools/shared/orchestrationTiming";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useMessages } from "gt-react";
import {
  ArrowLeftIcon,
  ArrowUpRightIcon,
  FileDiffIcon,
  FolderIcon,
  GitBranchIcon,
  MessageSquareIcon,
  SendIcon,
  SquareIcon,
  TerminalIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { lazy, Suspense, useEffect, useState, type ReactNode } from "react";

import { useClosedViewStore } from "../../closedViewStore";
import { useComposerDraftStore } from "../../composerDraftStore";
import { ComposerHandleContext } from "../../composerHandleContext";
import { useClientSettings } from "../../hooks/useSettings";
import { useWorkspaceMutationId } from "../../hooks/useWorkspaceRevision";
import { releaseComposerDraftUploads } from "../../lib/composerDraftUploads";
import type { SideChatParentPanel } from "../../lib/sideChatPane";
import { readLocalApi } from "../../localApi";
import {
  hostRightPanel,
  rightPanelHostRef,
  type ThreadSurface,
  useRightPanelStore,
} from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useProject, useQuietThreadProjection, useQuietThreadShell } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { primaryServerKeybindingsAtom, providersIgnoringCheckedAtAtom } from "../../state/server";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentScope } from "../../state/session";
import { useEnvironmentShellStatus } from "../../state/shell";
import { threadEnvironment, useEnvironmentThread } from "../../state/threads";
import {
  isThreadRouteSnapshotAuthoritative,
  resolveThreadRouteRenderState,
} from "../../threadRoutes";
import { useOpenThreadFamily, useThreadLoadFailure } from "../ThreadRouteView";
import { useAtomCommand } from "../../state/use-atom-command";
import { useThreadPopout } from "../../threadPopoutStore";
import { textDirection } from "../../textDirection";
import ChatView from "../ChatView";
import { PersistentThreadTerminalPanel } from "../PersistentThreadTerminals";
import { PoppedOutThreadState } from "../ThreadPopoutHost";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";

const LazyDiffPanel = lazy(() => import("../DiffPanel"));
const LazyFilePreviewPanel = lazy(() => import("../files/FilePreviewPanel"));
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { AgentElapsed } from "./AgentElapsed";
import { BackgroundThreadContext } from "./backgroundThread";
import { ThreadRelationshipIcon, threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";
import { closeThreadFindIn } from "./threadFindStore";
import {
  projectionToTimingSource,
  resolvePanelSubagentStopTarget,
  toSubagentElapsedInput,
} from "./threadSubagentsPanel.logic";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

function SubagentPaneHeader(props: {
  readonly title: string;
  readonly leading?: ReactNode;
  readonly trailing?: ReactNode;
  readonly onBackToSubagents?: (() => void) | undefined;
  readonly onOpenInMainView?: (() => void) | undefined;
  readonly onClose?: (() => void) | undefined;
}) {
  const gt = useGT();
  return (
    <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-border/60 pr-1.5 pl-2">
      {props.onBackToSubagents ? (
        <SharedTooltipTrigger
          render={
            <Button
              variant="ghost-muted"
              size="icon-xs"
              aria-label={gt`Back to subagents`}
              onClick={props.onBackToSubagents}
            >
              <ArrowLeftIcon />
            </Button>
          }
          label={gt`Back to subagents`}
          side="bottom"
        />
      ) : null}
      {props.leading}
      <h2
        className="min-w-0 flex-1 truncate text-xs font-medium text-foreground"
        dir={textDirection(props.title)}
      >
        {props.title}
      </h2>
      {props.trailing}
      {props.onOpenInMainView ? (
        <SharedTooltipTrigger
          render={
            <Button
              variant="ghost-muted"
              size="icon-xs"
              aria-label={gt`Open in main view`}
              onClick={props.onOpenInMainView}
            >
              <ArrowUpRightIcon />
            </Button>
          }
          label={gt`Open in main view`}
          side="bottom"
        />
      ) : null}
      {props.onClose ? (
        <Button variant="ghost-muted" size="icon-xs" aria-label={gt`Close`} onClick={props.onClose}>
          <XIcon />
        </Button>
      ) : null}
    </div>
  );
}

function WorkerTaskSteeredControls(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly canOperate: boolean;
}) {
  const { environmentId, projectId, threadId, canOperate } = props;
  const gt = useGT();
  const [handingBack, setHandingBack] = useState(false);
  const handBackTask = useAtomCommand(projectEnvironment.tasksHandBack, { reportFailure: false });
  const tasksListAtom = projectEnvironment.tasksList({
    environmentId,
    input: { projectId },
  });
  const tasksResult = useAtomValue(tasksListAtom);
  const workerTask = AsyncResult.isSuccess(tasksResult)
    ? (tasksResult.value.tasks.find((task) => task.workerThreadId === threadId) ?? null)
    : null;

  if (!workerTask?.humanSteered) return null;

  const handleHandBack = async () => {
    setHandingBack(true);
    const result = await handBackTask({
      environmentId,
      input: {
        projectId,
        workerThreadId: threadId,
      },
    });
    setHandingBack(false);
    if (result._tag === "Success") {
      appAtomRegistry.refresh(tasksListAtom);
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
    <>
      <Badge size="sm" variant="warning">
        <T>User steered</T>
      </Badge>
      {canOperate ? (
        <Button
          size="xs"
          variant="outline"
          disabled={handingBack}
          onClick={() => void handleHandBack()}
        >
          {handingBack ? <Spinner size="xs" /> : <SendIcon />}
          <T>Hand back</T>
        </Button>
      ) : null}
    </>
  );
}

/**
 * A side chat or a subagent as a tab: the thread's own chat, which decides its bottom, the
 * composer or the read-only bar, as it does on the main screen.
 */
export default function SideThreadPane(props: {
  /** The thread whose panel shows the tab. */
  readonly parentRef: ScopedThreadRef;
  readonly surface: ThreadSurface;
  readonly parentPanel: SideChatParentPanel;
  readonly onClose: () => void;
  readonly onBackToSubagents?: (() => void) | undefined;
  readonly onOpenInMainView?: (() => void) | undefined;
}) {
  const { parentRef, surface } = props;
  const { threadId } = surface;
  const environmentId = surface.environmentId ?? parentRef.environmentId;
  const gt = useGT();
  const m = useMessages();
  const threadRef = scopeThreadRef(environmentId, threadId);
  const poppedOut = useThreadPopout(threadRef) !== undefined;
  // oxlint-disable-next-line t6code/no-unreasoned-state-sync -- registers the parent panel as host in the panel store, and closes this side chat's find with its pane
  useEffect(() => {
    // A popped-out thread is not shown here, so its panel actions stay its own.
    if (poppedOut) return;
    const ref = scopeThreadRef(environmentId, threadId);
    const unhost = hostRightPanel(ref, parentRef);
    return () => {
      unhost();
      // Crossing the sheet breakpoint remounts the pane in the same commit, which re-hosts it.
      queueMicrotask(() => {
        if (rightPanelHostRef(ref) === ref) closeThreadFindIn(scopedThreadKey(ref));
      });
    };
  }, [environmentId, parentRef, poppedOut, threadId]);
  const shell = useQuietThreadShell(threadRef);
  const bootstrapComplete = isThreadRouteSnapshotAuthoritative(
    useEnvironmentShellStatus(environmentId),
  );
  // The shell can leave an idle subagent out, so its own detail says whether it still exists.
  const unlistedDetail = useEnvironmentThread(
    shell === null ? environmentId : null,
    shell === null ? threadId : null,
  );
  useOpenThreadFamily(threadRef, bootstrapComplete && shell === null);
  const renderState = resolveThreadRouteRenderState({
    bootstrapComplete,
    serverThreadExists: shell !== null,
    serverThreadDeleted: shell?.deletedAt != null,
    unlistedThreadDetail: unlistedDetail,
    draftThreadExists: false,
  });
  const loadFailure = useThreadLoadFailure(
    shell === null ? threadRef : null,
    renderState,
    unlistedDetail.error,
  );
  const projection = useQuietThreadProjection(threadRef)?.projection;
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  const thread = shell ?? projection?.thread ?? null;
  // `EnvironmentThreadShell` omits `creationSource`; read the underlying wire shell or projection thread.
  const threadMeta = shell?.source ?? projection?.thread ?? null;
  const ownerParentId = thread?.lineage.parentThreadId ?? null;
  const ownerParentRef =
    ownerParentId !== null && ownerParentId !== threadId
      ? scopeThreadRef(environmentId, ownerParentId)
      : parentRef;
  const ownerParentProjection = useQuietThreadProjection(ownerParentRef)?.projection;
  // A tab opens for side chats and subagents only, so an unloaded one is still one of them.
  const kind = sideThreadKindOf(threadMeta) ?? "subagent";
  const isSideChat = kind === "side-chat";
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canOperateWorkflow = useAtomValue(
    orchestrationEnvironment.stopWorkflow.permissionAtom(environmentId),
  );
  const deleteThread = useAtomCommand(threadEnvironment.delete, { reportFailure: false });
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn, { reportFailure: false });
  const stopWorkflowCommand = useAtomCommand(orchestrationEnvironment.stopWorkflow, {
    reportFailure: false,
  });
  const confirmThreadDelete = useClientSettings((settings) => settings.confirmThreadDelete);
  const [deleting, setDeleting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [workerPaneMode, setWorkerPaneMode] = useState<"chat" | "diff" | "files" | "terminal">(
    "chat",
  );
  const [workerRelativePath, setWorkerRelativePath] = useState<string | null>(null);
  const [workerFolderTrail, setWorkerFolderTrail] = useState("");
  const [workerTerminalId, setWorkerTerminalId] = useState("default");
  const workerMutationId = useWorkspaceMutationId(threadRef);
  const workerProject = useProject(
    thread ? scopeProjectRef(environmentId, thread.projectId) : null,
  );
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const workerCwd = thread?.worktreePath ?? workerProject?.workspaceRoot ?? "";
  const showWorkerSubViews =
    !isSideChat &&
    thread !== null &&
    (thread.projectRole === "worker" || thread.worktreePath !== null);
  // Closing an unused side chat deletes it, which would leave the link unreadable.
  const canAddToChat = shell !== null && shell.latestUserMessageAt !== null;
  const addToChat = () => {
    if (!canAddToChat) return;
    useComposerDraftStore
      .getState()
      .addThreadContexts(parentRef, [threadContextRecord(threadRef, shell.title)], {
        insertAtCaret: false,
      });
  };

  const deleteSideChat = async () => {
    if (!canOperate || shell === null || deleting) return;
    if (confirmThreadDelete) {
      const api = readLocalApi();
      if (!api) return;
      const confirmed = await settlePromise(() =>
        api.dialogs.confirm(
          [
            gt`Delete side chat "${{ title: shell.title }}"?`,
            gt`This permanently clears its conversation history.`,
          ].join("\n"),
          { variant: "destructive" },
        ),
      );
      if (confirmed._tag === "Failure" || !confirmed.value) return;
    }
    setDeleting(true);
    const result = await deleteThread({
      environmentId: environmentId,
      input: { threadId },
    });
    setDeleting(false);
    if (result._tag === "Success") {
      releaseComposerDraftUploads(threadRef);
      useComposerDraftStore.getState().clearDraftThread(threadRef);
      useRightPanelStore.getState().closeSurface(parentRef, surface.id);
      useClosedViewStore.getState().forget({ kind: "panel-tab", threadRef: parentRef, surface });
    } else if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not delete the side chat`,
        description: thrownErrorMessage(error, m),
      });
    }
  };

  const matchedSubagent = isSideChat
    ? undefined
    : selectLatestSubagentsByChildThread(ownerParentProjection?.subagents ?? []).get(threadId);
  const timingSource = shell?.source ?? projectionToTimingSource(projection);
  const reconciledSubagent =
    matchedSubagent === undefined
      ? null
      : reconcileProjectedSubagentWithShell(matchedSubagent, timingSource);
  const subagentStatus = isSideChat
    ? null
    : reconciledSubagent !== null
      ? normalizeSubagentStatus(reconciledSubagent.status)
      : timingSource !== null
        ? normalizeSubagentStatus(
            timingSource.activityRunStatus ??
              (timingSource.status === "queued" ? "pending" : timingSource.status),
          )
        : null;
  const subagentRunning = subagentStatus !== null && isOrchestrationV2WorkActive(subagentStatus);
  const subagentProviderInstanceId =
    thread?.modelSelection.instanceId ?? matchedSubagent?.providerInstanceId;
  const subagentProvider = providers?.find(
    (entry) => entry.instanceId === subagentProviderInstanceId,
  );
  const subagentDriver = subagentProvider?.driver ?? matchedSubagent?.driver;
  const stopTarget = isSideChat
    ? null
    : resolvePanelSubagentStopTarget({
        subagent: matchedSubagent,
        childThreadId: threadId,
        childThread: threadMeta,
        active: subagentRunning,
        canOperate,
        canOperateWorkflow,
      });

  const stopSubagent = async () => {
    if (stopTarget === null || stopping) return;
    setStopping(true);
    const result =
      stopTarget.kind === "workflow"
        ? await stopWorkflowCommand({
            environmentId: environmentId,
            input: stopTarget.input,
          })
        : await interruptTurn({ environmentId: environmentId, input: stopTarget.input });
    setStopping(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title:
          stopTarget.kind === "workflow"
            ? gt`Could not stop workflow`
            : gt`Could not stop subagent`,
      });
    }
  };

  const subagentTiming =
    subagentStatus === null
      ? null
      : toSubagentElapsedInput({
          status: subagentStatus,
          startedAt:
            reconciledSubagent !== null
              ? reconciledSubagent.startedAt
              : (timingSource?.activityRunStartedAt ?? timingSource?.latestRunStartedAt ?? null),
          completedAt: subagentRunning
            ? null
            : reconciledSubagent !== null
              ? reconciledSubagent.completedAt
              : (timingSource?.latestRunCompletedAt ?? null),
        });
  const showSubagentElapsed =
    subagentTiming !== null && deriveSubagentElapsedMs(subagentTiming, 0) !== null;

  const title =
    thread === null
      ? isSideChat
        ? gt`Side chat`
        : gt`Subagent`
      : isSideChat
        ? thread.title
        : formatSubagentDisplayTitle(thread.title);

  return (
    <div
      data-side-chat-pane={threadId}
      data-testid="side-thread-pane"
      className="flex h-full min-h-0 flex-col"
    >
      {isSideChat ? (
        <div className="flex h-9 shrink-0 items-center gap-1 border-b border-border pr-1 pl-3">
          <h2 className="min-w-0 flex-1 truncate text-xs font-medium" dir={textDirection(title)}>
            {title}
          </h2>
          <SharedTooltipTrigger
            render={
              <Button
                variant="ghost"
                size="xs"
                aria-disabled={!canAddToChat || undefined}
                onClick={addToChat}
              >
                <T>Add to chat</T>
              </Button>
            }
            label={
              canAddToChat
                ? gt`Adds this side chat to the main thread's next message.`
                : gt`Available after the first message.`
            }
            side="bottom"
          />
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={gt`Delete side chat`}
            disabled={!canOperate || shell === null || deleting}
            onClick={() => void deleteSideChat()}
          >
            <Trash2Icon />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={gt`Close side chat`}
            onClick={props.onClose}
          >
            <XIcon />
          </Button>
        </div>
      ) : (
        <SubagentPaneHeader
          title={title}
          onBackToSubagents={props.onBackToSubagents}
          onOpenInMainView={thread !== null ? props.onOpenInMainView : undefined}
          onClose={props.onClose}
          leading={
            <ThreadRelationshipIcon
              driver={subagentDriver}
              provider={subagentProvider}
              status={subagentStatus}
            />
          }
          trailing={
            <>
              {showWorkerSubViews ? (
                <div className="flex shrink-0 items-center gap-1">
                  {thread?.projectRole === "worker" ? (
                    <WorkerTaskSteeredControls
                      environmentId={environmentId}
                      projectId={thread.projectId}
                      threadId={threadId}
                      canOperate={canOperate}
                    />
                  ) : null}
                  {thread?.modelSelection.model ? (
                    <Badge size="sm" variant="outline">
                      {thread.modelSelection.model}
                    </Badge>
                  ) : null}
                  {thread?.branch ? (
                    <Badge size="sm" variant="secondary">
                      <GitBranchIcon />
                      <span dir="ltr">{thread.branch}</span>
                    </Badge>
                  ) : null}
                  <Button
                    size="xs"
                    variant={workerPaneMode === "chat" ? "secondary" : "ghost-muted"}
                    onClick={() => setWorkerPaneMode("chat")}
                  >
                    <MessageSquareIcon />
                    <T>Chat</T>
                  </Button>
                  <Button
                    size="xs"
                    variant={workerPaneMode === "diff" ? "secondary" : "ghost-muted"}
                    onClick={() => setWorkerPaneMode("diff")}
                  >
                    <FileDiffIcon />
                    <T>Diff</T>
                  </Button>
                  {workerCwd !== "" ? (
                    <>
                      <Button
                        size="xs"
                        variant={workerPaneMode === "files" ? "secondary" : "ghost-muted"}
                        onClick={() => setWorkerPaneMode("files")}
                      >
                        <FolderIcon />
                        <T>Files</T>
                      </Button>
                      <Button
                        size="xs"
                        variant={workerPaneMode === "terminal" ? "secondary" : "ghost-muted"}
                        onClick={() => setWorkerPaneMode("terminal")}
                      >
                        <TerminalIcon />
                        <T>Terminal</T>
                      </Button>
                    </>
                  ) : null}
                </div>
              ) : null}
              {subagentStatus !== null ? (
                <span className="flex shrink-0 items-center gap-1 text-2xs tabular-nums text-muted-foreground">
                  <span
                    className={
                      subagentRunning
                        ? "text-info"
                        : subagentStatus === "failed"
                          ? "text-destructive"
                          : undefined
                    }
                  >
                    {threadRelationshipStatusLabel(subagentStatus, m)}
                  </span>
                  {showSubagentElapsed && subagentTiming !== null ? (
                    <>
                      <span aria-hidden>·</span>
                      <AgentElapsed agent={subagentTiming} compact />
                    </>
                  ) : null}
                </span>
              ) : null}
              {stopTarget !== null ? (
                <SharedTooltipTrigger
                  render={
                    <Button
                      variant="ghost-muted"
                      size="icon-xs"
                      aria-label={
                        stopTarget.kind === "workflow"
                          ? gt`Stop entire workflow`
                          : gt`Stop subagent`
                      }
                      disabled={stopping}
                      onClick={() => void stopSubagent()}
                    >
                      {stopping ? (
                        <Spinner size="xs" />
                      ) : (
                        <SquareIcon className="size-3 fill-current text-destructive" />
                      )}
                    </Button>
                  }
                  label={
                    stopTarget.kind === "workflow" ? (
                      <T>Stop entire workflow</T>
                    ) : (
                      <T>Stop subagent</T>
                    )
                  }
                  side="bottom"
                />
              ) : null}
            </>
          }
        />
      )}
      {renderState === "missing" ? (
        <p className="p-3 text-xs text-muted-foreground">
          {isSideChat ? (
            <T>This side chat was deleted.</T>
          ) : (
            <T>This thread is no longer available.</T>
          )}
        </p>
      ) : loadFailure !== null && thread === null ? (
        <p className="p-3 text-xs text-muted-foreground">
          <T>Could not load this thread</T>
        </p>
      ) : (renderState === "loading" || renderState === "failed") &&
        thread === null ? null : poppedOut ? (
        <PoppedOutThreadState threadRef={threadRef} />
      ) : showWorkerSubViews && workerPaneMode === "diff" ? (
        <div className="min-h-0 flex-1">
          <Suspense fallback={null}>
            <LazyDiffPanel
              key={`worker-diff:${scopedThreadKey(threadRef)}`}
              mode="embedded"
              threadRef={threadRef}
              composerDraftTarget={threadRef}
              workspaceMutationId={workerMutationId}
              visible
            />
          </Suspense>
        </div>
      ) : showWorkerSubViews && workerPaneMode === "files" && workerCwd !== "" ? (
        <div className="min-h-0 flex-1">
          <Suspense fallback={null}>
            <LazyFilePreviewPanel
              key={`worker-files:${scopedThreadKey(threadRef)}`}
              environmentId={environmentId}
              cwd={workerCwd}
              projectName={workerProject?.title ?? title}
              projectId={thread?.projectId}
              threadRef={threadRef}
              composerDraftTarget={threadRef}
              keybindings={keybindings}
              availableEditors={[]}
              openInShortcutEnabled={false}
              relativePath={workerRelativePath}
              revealLine={null}
              revealRequestId={0}
              onOpenFile={(nextPath) => setWorkerRelativePath(nextPath)}
              onNavigateFolder={(nextPath, nextTrail) => {
                setWorkerRelativePath(nextPath);
                setWorkerFolderTrail(nextTrail);
              }}
              folderTrail={workerFolderTrail}
              onPendingChange={() => {}}
              selectedFilePending={false}
              workspaceMutationId={workerMutationId}
            />
          </Suspense>
        </div>
      ) : showWorkerSubViews && workerPaneMode === "terminal" && workerCwd !== "" ? (
        <div className="min-h-0 flex-1">
          <PersistentThreadTerminalPanel
            visible
            threadRef={threadRef}
            surface={{
              kind: "terminal",
              id: `terminal:worker-${scopedThreadKey(threadRef)}`,
              resourceId: `worker-${scopedThreadKey(threadRef)}`,
              terminalIds: [workerTerminalId],
              activeTerminalId: workerTerminalId,
            }}
            launchContext={{
              cwd: workerCwd,
              worktreePath: thread?.worktreePath ?? null,
            }}
            keybindings={keybindings}
            onAddTerminalContext={() => {}}
            onSplitTerminal={() => {}}
            onSplitTerminalVertical={() => {}}
            onNewTerminal={() => setWorkerTerminalId(`term-${Date.now()}`)}
            onActiveTerminalChange={(nextId) => setWorkerTerminalId(nextId)}
            onCloseTerminal={() => setWorkerPaneMode("chat")}
          />
        </div>
      ) : (
        <BackgroundThreadContext value>
          <ComposerHandleContext value={null}>
            <ChatView
              environmentId={environmentId}
              threadId={threadId}
              routeKind="server"
              embedded={props.parentPanel}
            />
          </ComposerHandleContext>
        </BackgroundThreadContext>
      )}
    </div>
  );
}
