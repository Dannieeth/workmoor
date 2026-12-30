import {
  CommandId,
  GitRefName,
  MessageId,
  ThreadId,
  ProjectId,
  type RunId,
} from "@t6tools/contracts/baseSchemas";
import type { ModelSelection } from "@t6tools/contracts/modelSelection";
import { type OrchestrationV2ThreadLaunchWorkspaceStrategy } from "@t6tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t6tools/contracts/orchestratorMcp";
import type { Project as ProjectRecord } from "@t6tools/contracts/project";
import type { ServerProvider } from "@t6tools/contracts/server";
import { T6_PROJECT_FILE_NAME } from "@t6tools/contracts/t6ProjectFile";
import type { TaskFolderError } from "@t6tools/contracts/workspaceFolders";
import type * as Tool from "effect/ai/Tool";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { OrchestratorRuntimeModeAboveCeilingError } from "../../../orchestration-v2/Orchestrator.ts";
import { outputRequestProblem } from "../../../orchestration-v2/runOutput.ts";
import { runOutcome } from "../../../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import { resolveTarget } from "../../../pullRequest/pullRequestTarget.ts";
import * as ThreadMessageIntake from "../../../orchestration-v2/ThreadMessageIntake.ts";
import * as Claims from "../../../orchestration-v2/AttachmentClaims.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ProjectAssemblyService from "../../../project/ProjectAssemblyService.ts";
import * as ProjectContextService from "../../../project/ProjectContextService.ts";
import * as ProjectKnowledgeSearchService from "../../../project/ProjectKnowledgeSearchService.ts";
import * as ProjectTaskService from "../../../project/ProjectTaskService.ts";
import * as DeviceWorkerHost from "../../../project/DeviceWorkerHost.ts";
import * as ProjectDeviceService from "../../../project/ProjectDeviceService.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import { mutateProjectWithClone } from "../../../project/ProjectMutation.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as Repositories from "../../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as DateTime from "effect/DateTime";
import { resolveNewThreadModelSelection } from "@t6tools/shared/usageLimits";
import {
  resolveProjectFileBackedSetting,
  resolveProjectSettings,
} from "@t6tools/shared/projectSettings";
import { resolveProjectScripts } from "@t6tools/shared/projectScripts";
import { formatThreadLink } from "@t6tools/shared/threadLinks";
import { parseT6ProjectFile } from "@t6tools/shared/t6ProjectFile";
import {
  providerOptionDescriptors,
  refuseAgentModePick,
  resolveRuntimeMode,
} from "../../delegatedTaskModes.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as OrchestrationMcp from "../../OrchestratorMcpService.ts";
import { firstLineTitle } from "../../firstLineTitle.ts";
import * as SpawnGroup from "../../spawnGroup.ts";
import {
  launchCommandId,
  loadCaller,
  newCommandId,
  readCaller,
  resolveProjectId,
  unavailable,
} from "../../threadAccess.ts";
import { type ProjectListRow, ProjectToolkit } from "./tools.ts";

const isAboveCeilingError = Schema.is(OrchestratorRuntimeModeAboveCeilingError);

function projectFailure(error: Project.ProjectServiceError) {
  if (error._tag === "ProjectOperationError") return unavailable();
  const message =
    error._tag === "ProjectInvalidError"
      ? error.detail
      : error._tag === "ProjectNotFoundError"
        ? "The project was not found."
        : error._tag === "ProjectConflictError"
          ? "The workspace is already registered to a project."
          : "The project is not empty; force=true is required to delete it.";
  return new OrchestratorMcpFailure({ code: "invalid_request", message });
}

const deviceFailure = (error: { readonly message: string }) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });

const projectDevices = Effect.serviceOption(ProjectDeviceService.ProjectDeviceService).pipe(
  Effect.flatMap(
    Option.match({ onNone: () => Effect.fail(unavailable()), onSome: Effect.succeed }),
  ),
);

const deviceWorkerHost = Effect.serviceOption(DeviceWorkerHost.DeviceWorkerHost).pipe(
  Effect.flatMap(
    Option.match({ onNone: () => Effect.fail(unavailable()), onSome: Effect.succeed }),
  ),
);

function worktreeCheckHint(
  error:
    | ThreadLaunch.ThreadLaunchBaseRefError
    | ThreadLaunch.ThreadLaunchBranchExistsError
    | ThreadLaunch.ThreadLaunchBranchConflictError
    | ThreadLaunch.ThreadLaunchNotRepositoryError
    | ThreadLaunch.ThreadLaunchRepositoryUnusableError
    | TaskFolderError,
  strategy: { readonly startFromOrigin?: boolean | undefined },
) {
  if (error._tag === "TaskFolderError")
    return "Pass `repositories` paths from the project's tracked Git folders.";
  if (error._tag === "ThreadLaunchRepositoryUnusableError")
    return `Fix the repository's Git configuration, or use workspaceStrategy: {type: "root"}.`;
  if (error._tag === "ThreadLaunchNotRepositoryError")
    return `Use workspaceStrategy: {type: "root"}, or pass the projectId of a Git repository.`;
  if (error._tag === "ThreadLaunchBranchExistsError")
    return "Pass a branch name that does not exist yet, or omit branch to get a generated name.";
  if (error._tag === "ThreadLaunchBranchConflictError") {
    const sibling = error.branch.replaceAll("/", "-");
    return `Use a name that does not nest under or contain an existing branch${
      sibling === error.branch ? "" : `, such as "${sibling}"`
    }.`;
  }
  return `Pass a branch, tag, or commit that exists there${
    strategy.startFromOrigin === true
      ? "; no remote of the project has it either."
      : ", or set startFromOrigin:true if it exists only on a remote."
  }`;
}

/**
 * Require project worktrees so launches cannot target arbitrary host directories. Returns the
 * path Git registered, so the thread stays bound to that worktree.
 */
const projectWorktreePath = Effect.fn("mcp.assertProjectWorktree")(function* (
  workspaceRoot: string,
  worktreePath: string,
) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fileSystem = yield* FileSystem.FileSystem;
  const real = (path: string) => fileSystem.realPath(path).pipe(Effect.orElseSucceed(() => null));
  const registered = yield* git
    .listWorktreePaths(workspaceRoot)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  const requested = yield* real(worktreePath);
  for (const candidate of registered) {
    if (requested !== null && (yield* real(candidate)) === requested) return candidate;
  }
  return yield* new OrchestratorMcpFailure({
    code: "invalid_request",
    message:
      "worktreePath must be one of the project's git worktrees. t6_worktree_list shows them.",
  });
});

/** The composer falls back to the project's t6.json when no setting picks the mode. */
const projectFileThreadEnvMode = Effect.fn("mcp.projectFileThreadEnvMode")(function* (
  workspaceRoot: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const contents = yield* fileSystem
    .readFileString(`${workspaceRoot}/${T6_PROJECT_FILE_NAME}`)
    .pipe(Effect.orElseSucceed(() => null));
  return resolveProjectFileBackedSetting(
    "defaultThreadEnvMode",
    null,
    contents === null ? null : parseT6ProjectFile(contents),
  ).value;
});

// Anchored to the fatal line: other diagnostics, such as a dubious-ownership refusal, quote the path.
const NON_REPOSITORY_FATAL =
  /^fatal: (?:not a git repository|gitfile does not point to a valid repository)/im;

/** Branches from the checkout's current branch, as the composer does; a checkout with no commit or a detached HEAD stays shared. */
const defaultWorktreeStrategy = Effect.fn("mcp.defaultWorktreeStrategy")(function* (
  workspaceRoot: string,
): Effect.fn.Return<
  OrchestrationV2ThreadLaunchWorkspaceStrategy | undefined,
  OrchestratorMcpFailure,
  GitVcsDriver.GitVcsDriver
> {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const unreadable = new OrchestratorMcpFailure({
    code: "orchestration_error",
    message:
      "Could not read the project's current branch for the new worktree. No thread was created. Retry, or pass workspaceStrategy.",
  });
  const commit = yield* git
    .execute({
      operation: "mcp.defaultWorktreeStrategy",
      cwd: workspaceRoot,
      // Not peeled: a branch whose tip object is missing still resolves, so only an unborn HEAD exits 1.
      args: ["rev-parse", "--verify", "--quiet", "HEAD"],
      allowNonZeroExit: true,
      timeoutMs: 5_000,
    })
    .pipe(Effect.orElseSucceed(() => null));
  // Only Git saying "no commit yet" (exit 1) or "not a repository" keeps the launch shared.
  if (commit?.exitCode === 1 || (commit !== null && NON_REPOSITORY_FATAL.test(commit.stderr)))
    return undefined;
  if (commit?.exitCode !== 0) return yield* unreadable;
  // symbolic-ref skips the index, so a held index lock cannot drop the launch into the shared checkout.
  const head = yield* git
    .execute({
      operation: "mcp.defaultWorktreeStrategy",
      cwd: workspaceRoot,
      args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
      allowNonZeroExit: true,
      timeoutMs: 5_000,
    })
    .pipe(Effect.orElseSucceed(() => null));
  if (head?.exitCode === 1) return undefined;
  const branch = head?.exitCode === 0 ? head.stdout.trim() : "";
  if (branch.length === 0) return yield* unreadable;
  return { type: "worktree" as const, baseRef: branch };
});

const access = Effect.gen(function* () {
  yield* readCaller();
  return yield* Project.ProjectService;
});

/** Settings, not the project record, hold the default model and actions that new threads use. */
const withSavedProjectSettings = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService.pipe(
    Effect.flatMap((service) => service.getSettings),
    Effect.mapError(unavailable),
  );
  return (project: ProjectRecord) => {
    const resolved = resolveProjectSettings(settings, project.id, project);
    return {
      ...project,
      defaultModelSelection:
        resolved.sources.defaultModelSelection === "project"
          ? resolved.settings.defaultModelSelection
          : null,
      scripts: resolveProjectScripts(settings, project),
      autoPull: resolved.settings.defaultAutoPull,
    };
  };
});

// The project is already committed, so a failed Settings read must not report the create as failed.
const withSavedProjectSettingsAfterCreate = withSavedProjectSettings.pipe(
  Effect.orElseSucceed(() => (project: ProjectRecord) => project),
);

/** Clients outside a thread keep the full row: the CLI can run an older version. */
const agentProjectRow = ({
  id,
  title,
  workspaceRoot,
  repositoryIdentity,
  trackedFolders,
  pinnedAt,
  archivedAt,
}: ProjectListRow): ProjectListRow => ({
  id,
  title,
  workspaceRoot,
  ...(repositoryIdentity == null
    ? {}
    : { repositoryIdentity: { canonicalKey: repositoryIdentity.canonicalKey } }),
  ...(trackedFolders === undefined || trackedFolders.length === 0 ? {} : { trackedFolders }),
  ...(pinnedAt == null ? {} : { pinnedAt }),
  ...(archivedAt == null ? {} : { archivedAt }),
});

const NOTICE_WAIT_MS = 24 * 60 * 60 * 1000;

/**
 * For `notifyOnCompletion`: sends one message to the caller once the launch's first run and the
 * work it delegated end. Best effort and detached from the tool call: a restart or any error
 * drops it. Stable ids make a launch retry's second notice a replay.
 */
const notifyWhenLaunchEnds = Effect.fn("mcp.notifyWhenLaunchEnds")(
  function* (launched: {
    readonly callerId: ThreadId;
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly runId: RunId;
    readonly link: string | undefined;
  }) {
    const { threads } = yield* loadCaller();
    const status = yield* threads
      .waitForThread({
        threadId: launched.threadId,
        runId: launched.runId,
        projectId: launched.projectId,
        timeoutMs: NOTICE_WAIT_MS,
        untilDelegatedWorkSettled: true,
      })
      .pipe(
        Effect.map((result) => {
          const run = result.timedOut ? undefined : (result.resultRun ?? result.run);
          return run == null ? undefined : runOutcome(run);
        }),
      );
    // An archived or deleted caller is not woken; loadCaller refuses a deleted one.
    const { caller } = yield* loadCaller();
    if (status === undefined || caller === undefined || caller.archivedAt !== null) return;
    const key = `here:${launched.threadId}:${launched.runId}`;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:launch-notice:${key}`),
      threadId: launched.callerId,
      messageId: MessageId.make(`message:launch-notice:${key}`),
      text: `The thread you launched, ${launched.link ?? launched.threadId}, ended: ${status}. Read it with t6_thread_read threadId ${launched.threadId}.`,
      notification: {
        source: { kind: "system", launchedThreadId: launched.threadId },
        threads: [{ threadId: launched.threadId }],
        outcome:
          status === "completed" || status === "failed"
            ? status
            : status === "cancelled" || status === "interrupted"
              ? "cancelled"
              : "unknown",
        summary: `Launched thread ${status}`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  },
  (effect) => effect.pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach, Effect.asVoid),
);

const launchesThread = McpToolAccess.startsThreads(
  (input: Tool.Parameters<typeof ProjectToolkit.tools.t6_thread_launch>) => input,
  (input, { runtimeMode, interactionMode }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const context = yield* readCaller();
      const { caller } = context;
      if (input.reviewPullRequest !== undefined && !scope.capabilities.has("pull-requests")) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "A review thread requires pull request access.",
        });
      }
      const reviewPullRequest =
        input.reviewPullRequest === undefined
          ? undefined
          : yield* resolveTarget({ url: input.reviewPullRequest }, undefined).pipe(
              Effect.tapError((cause) =>
                Effect.logDebug("Invalid review pull request URL", { cause }),
              ),
              Effect.mapError(
                () =>
                  new OrchestratorMcpFailure({
                    code: "invalid_request",
                    message: "Pass a recognized pull request URL in reviewPullRequest.",
                  }),
              ),
            );
      // A retry with the same key replays the first launch: the ids derive
      // from the caller and the key, and the launch service replays a
      // command it already accepted.
      const commandId =
        input.clientRequestId === undefined
          ? yield* newCommandId()
          : yield* launchCommandId(scope.requestNamespace, input.clientRequestId);
      const threadId = ThreadId.make(commandId);
      const messageId = MessageId.make(commandId);
      const attachments = input.attachments ?? [];
      if (input.generateTitle === true && !input.message?.trim() && attachments.length === 0)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Title generation requires a message or attachments. No thread was created.",
        });
      const schemaProblem =
        input.outputSchema === undefined
          ? null
          : outputRequestProblem(input.outputSchema, {
              text: input.message ?? "",
              attachments: input.attachments,
            });
      if (schemaProblem !== null || (input.outputSchema !== undefined && !input.message?.trim()))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: schemaProblem ?? "outputSchema needs a message that asks for the result.",
        });
      if (attachments.some((attachment) => !Claims.attachmentIsPendingUpload(attachment)))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "A new thread accepts only pending attachment uploads.",
        });
      if (
        input.scratch === true &&
        (input.projectId !== undefined || input.workspaceStrategy !== undefined)
      )
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "scratch:true picks its own project and folder; omit projectId and workspaceStrategy.",
        });
      const projectId =
        input.scratch === true
          ? (yield* ManagedProjectFolders.ManagedProjectFolders.pipe(
              Effect.flatMap((folders) => folders.ensureScratchProject),
              Effect.mapError(
                (error) =>
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: error.message,
                  }),
              ),
            )).projectId
          : yield* resolveProjectId(context, input.projectId);
      // A retry of an accepted launch replays it: it keeps the model it started
      // with and skips the checks only a new launch needs, which the project
      // may no longer pass, such as a base branch deleted since.
      const launched =
        input.clientRequestId === undefined
          ? null
          : yield* context.threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
      const launchedModel =
        launched === null || launched.deletedAt !== null ? undefined : launched.modelSelection;
      const replaying = launchedModel !== undefined;
      if (launched !== null && replaying && launched.projectId !== projectId)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "A launch retry must use the original project.",
        });
      const project =
        replaying && input.workspaceStrategy?.type !== "existing_worktree"
          ? undefined
          : yield* Project.ProjectService.pipe(
              Effect.flatMap((projects) => projects.getById(projectId)),
              Effect.mapError(unavailable),
              Effect.flatMap(
                Option.match({
                  onNone: () =>
                    Effect.fail(
                      new OrchestratorMcpFailure({
                        code: "invalid_request",
                        message: "The project was not found.",
                      }),
                    ),
                  onSome: Effect.succeed,
                }),
              ),
            );
      let workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy | undefined;
      if (project !== undefined && input.workspaceStrategy?.type === "existing_worktree") {
        workspaceStrategy = {
          ...input.workspaceStrategy,
          worktreePath: yield* projectWorktreePath(
            project.workspaceRoot,
            input.workspaceStrategy.worktreePath,
          ),
        };
      } else if (input.workspaceStrategy?.type === "worktree") {
        if (input.workspaceStrategy.baseRef !== undefined) {
          workspaceStrategy = {
            ...input.workspaceStrategy,
            baseRef: input.workspaceStrategy.baseRef,
          };
        } else if (replaying) {
          workspaceStrategy = {
            ...input.workspaceStrategy,
            baseRef: GitRefName.make("HEAD"),
          };
        } else if (project !== undefined) {
          const git = yield* GitVcsDriver.GitVcsDriver;
          const remoteDefault = yield* git.resolvePrimaryRemoteName(project.workspaceRoot).pipe(
            Effect.flatMap((remoteName) =>
              git
                .resolveDefaultBranchName(project.workspaceRoot, remoteName)
                .pipe(
                  Effect.map((branch) =>
                    branch === null ? null : GitRefName.make(`${remoteName}/${branch}`),
                  ),
                ),
            ),
            Effect.orElseSucceed(() => null),
          );
          let baseRef: typeof GitRefName.Type;
          if (remoteDefault !== null) {
            baseRef = remoteDefault;
          } else {
            const fallback = yield* defaultWorktreeStrategy(project.workspaceRoot);
            baseRef = fallback?.type === "worktree" ? fallback.baseRef : GitRefName.make("HEAD");
          }
          workspaceStrategy = {
            ...input.workspaceStrategy,
            baseRef,
          };
        }
      } else {
        workspaceStrategy = input.workspaceStrategy;
      }
      const projectSettings =
        replaying || project === undefined
          ? undefined
          : yield* ServerSettings.ServerSettingsService.pipe(
              Effect.flatMap((settings) => settings.getSettings),
              Effect.mapError(unavailable),
              Effect.map(
                (settings) => resolveProjectSettings(settings, projectId, project).settings,
              ),
            );
      let validatedModelSelection = input.modelSelection;
      if (!replaying && input.modelSelection !== undefined) {
        const requestedSelection = input.modelSelection;
        const { instanceId, model } = requestedSelection;
        const registry = yield* ProviderRegistry.ProviderRegistry;
        // The thread runs in this folder, whose own provider config can add models.
        const cwd =
          workspaceStrategy?.type === "existing_worktree"
            ? workspaceStrategy.worktreePath
            : project?.workspaceRoot;
        const validateSelection = Effect.fn("mcp.validateLaunchModelSelection")(function* (
          providers: ReadonlyArray<ServerProvider>,
        ): Effect.fn.Return<ModelSelection, OrchestratorMcpFailure> {
          const provider = OrchestrationMcp.withWorkspaceModels(providers, cwd).find(
            (candidate) => candidate.instanceId === instanceId,
          );
          // Checked with the same provider snapshot that validates the options below.
          yield* refuseAgentModePick({
            callerRuntimeMode: context.limits.runtimeMode,
            picked: requestedSelection.options,
            descriptors: providerOptionDescriptors(provider),
            held:
              caller?.modelSelection.instanceId === instanceId
                ? caller.modelSelection.options
                : undefined,
          });
          if (provider === undefined) return requestedSelection;
          const optionCatalogModel = OrchestrationMcp.modelCatalogSwitchedByOptions(
            provider,
            model,
            requestedSelection.options,
          );
          if (optionCatalogModel === undefined) {
            yield* OrchestrationMcp.requireAdvertisedModel(provider, model);
          }
          const options = yield* OrchestrationMcp.validateModelOptions(
            provider,
            model,
            requestedSelection.options,
            optionCatalogModel,
          );
          return options === undefined || options === requestedSelection.options
            ? requestedSelection
            : { ...requestedSelection, options };
        });
        const checked = validateSelection(yield* registry.getProviders);
        validatedModelSelection = yield* cwd === undefined
          ? checked
          : checked.pipe(
              Effect.catchIf(
                (error) => error.code === "model_unavailable",
                () =>
                  Project.ProjectService.pipe(
                    Effect.flatMap((projects) => projects.workspaceScanDirectory(cwd)),
                    Effect.flatMap((scanCwd) =>
                      registry.refreshWorkspaceSnapshot({ instanceId, cwd, scanCwd }),
                    ),
                    Effect.flatMap(validateSelection),
                  ),
              ),
            );
      }
      // An outside caller that names no workspace follows the new-threads-in-a-worktree
      // default, as the composer does.
      const requestedStrategy =
        workspaceStrategy === undefined &&
        caller === undefined &&
        project !== undefined &&
        projectSettings !== undefined &&
        (projectSettings.defaultThreadEnvMode ??
          (yield* projectFileThreadEnvMode(project.workspaceRoot))) === "worktree"
          ? yield* defaultWorktreeStrategy(project.workspaceRoot)
          : workspaceStrategy;
      // An omitted startFromOrigin follows the new-worktree setting, as the composer and
      // t6_worktree_handoff do. Otherwise a stale local branch silently becomes the base.
      const strategy =
        projectSettings !== undefined &&
        requestedStrategy?.type === "worktree" &&
        requestedStrategy.startFromOrigin === undefined
          ? {
              ...requestedStrategy,
              startFromOrigin: projectSettings.newWorktreesStartFromOrigin,
            }
          : requestedStrategy;
      // Reject unresolved base refs and blocked branch names before accepting a launch; worktree provisioning happens later.
      if (!replaying && strategy?.type === "worktree")
        yield* ThreadLaunch.ThreadLaunchService.pipe(
          Effect.flatMap((launches) =>
            launches.checkWorktreeBase({ projectId, workspaceStrategy: strategy }),
          ),
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                code: "invalid_request",
                message: `${error.message} No thread was created. ${worktreeCheckHint(error, strategy)}`,
              }),
          ),
        );
      // A caller outside a thread has nothing to inherit, so it starts with the
      // project's effective defaults, as the composer does. Its mode stays
      // within the ceiling it was approved with.
      const projectDefaults = caller === undefined ? projectSettings : undefined;
      const modelSelection =
        launchedModel ??
        validatedModelSelection ??
        caller?.modelSelection ??
        (projectDefaults
          ? resolveNewThreadModelSelection({
              defaultSelection: projectDefaults.defaultModelSelection,
              fallbackSelection: projectDefaults.fallbackModelSelection,
              providers: yield* ProviderRegistry.ProviderRegistry.pipe(
                Effect.flatMap((registry) => registry.getProviders),
              ),
              settings: projectDefaults,
              projectId,
              now: DateTime.toEpochMillis(yield* DateTime.now),
            }).selection
          : null) ??
        undefined;
      if (modelSelection === undefined)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "Pass modelSelection: the project has no default model. orchestrator_capabilities lists providers and models.",
        });
      let startedRuntimeMode =
        projectDefaults !== undefined && input.runtimeMode === undefined
          ? yield* resolveRuntimeMode(runtimeMode, projectDefaults.defaultRuntimeMode).pipe(
              Effect.orElseSucceed(() => runtimeMode),
            )
          : runtimeMode;
      if (!replaying) {
        const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
        startedRuntimeMode = yield* resolveRuntimeMode(startedRuntimeMode, input.runtimeMode, {
          modelSelection,
          supportedRuntimeModes: providers.find(
            (provider) => provider.instanceId === modelSelection.instanceId,
          )?.supportedRuntimeModes,
        });
      }
      const launchedFrom = McpInvocationContext.callerThread(scope);
      const result = yield* ThreadMessageIntake.launchThread({
        commandId,
        threadId,
        projectId,
        ...(reviewPullRequest === undefined ? {} : { reviewPullRequest }),
        title: firstLineTitle(input.title) ?? input.title,
        ...(input.generateTitle === undefined ? {} : { generateTitle: input.generateTitle }),
        ...(input.generateTitle === true ? {} : { titleRenamed: true }),
        modelSelection,
        runtimeMode: startedRuntimeMode,
        interactionMode,
        // A worker gets its caller's tools as they are now; later changes stay with the caller.
        ...(caller?.toolOverrides === undefined ? {} : { toolOverrides: caller.toolOverrides }),
        workspaceStrategy: strategy ?? { type: "root" },
        // A blank message is no message: clients that fill every optional field send "".
        ...(!input.message?.trim() && attachments.length === 0
          ? {}
          : {
              initialMessage: {
                messageId,
                ...(caller === undefined ? {} : { senderThreadId: caller.id }),
                text: input.message ?? "",
                attachments,
                ...(input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema }),
              },
            }),
        createdBy: "agent",
        creationSource: "mcp",
        ...(launchedFrom === undefined ? {} : { launchedFrom }),
      }).pipe(
        Effect.mapError((error) => {
          if (error._tag === "AttachmentClaimError") {
            return new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: error.message,
            });
          }
          if (error._tag === "ThreadManagementProviderInstanceDisabledError") {
            return new OrchestratorMcpFailure({
              code: "invalid_request",
              message: error.message,
            });
          }
          // The administrator's ceiling refuses the mode; say so rather than "unavailable".
          if (error._tag === "ThreadLaunchError" && isAboveCeilingError(error.cause)) {
            return new OrchestratorMcpFailure({
              code: "invalid_request",
              message: error.cause.message,
            });
          }
          return unavailable();
        }),
      );
      const thread = result.projection.thread;
      const run = result.projection.runs.find((run) => run.userMessageId === messageId);
      // A retry leaves the thread's group to the user. One that raced the first call only
      // shows as resumed.
      if (caller !== undefined && !replaying && !result.resumed)
        yield* SpawnGroup.groupSpawnedThread(scope, context.threads, caller.id, (group) =>
          SpawnGroup.joinSpawnGroup(context.threads, thread.id, group),
        );
      const link = McpInvocationContext.threadLinkFor(scope, thread.id, thread.title);
      if (input.notifyOnCompletion === true && caller !== undefined && run !== undefined)
        yield* notifyWhenLaunchEnds({
          callerId: caller.id,
          threadId: thread.id,
          projectId: thread.projectId,
          runId: run.id,
          link,
        });
      return {
        threadId: thread.id,
        link,
        projectId: thread.projectId,
        modelSelection: thread.modelSelection,
        runId: run?.id ?? null,
        status: run?.status ?? null,
      };
    }),
);

export const layer = McpToolAccess.toLayer(ProjectToolkit, {
  t6_thread_launch: launchesThread,
  t6_project_list: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const projects = yield* access;
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const page = yield* projects
        .listPage({ cursor: input.cursor ?? 0, limit: input.limit ?? 20 })
        .pipe(Effect.mapError(unavailable));
      if (scope.thread !== undefined)
        return { ...page, projects: page.projects.map(agentProjectRow) };
      return { ...page, projects: page.projects.map(yield* withSavedProjectSettings) };
    }),
  ),
  t6_project_read: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const projects = yield* access;
      const result = yield* projects.getById(input.projectId).pipe(Effect.mapError(unavailable));
      if (Option.isNone(result))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The project was not found.",
        });
      return (yield* withSavedProjectSettings)(result.value);
    }),
  ),
  t6_project_create: McpToolAccess.writesEnvironment(({ workspaceRoot, ...input }) =>
    Effect.gen(function* () {
      const projects = yield* Project.ProjectService;
      if (workspaceRoot === undefined) {
        // Only updates record model defaults; reject defaults that creation would silently drop.
        if (
          (input.scripts?.length ?? 0) > 0 ||
          (input.trackedFolders?.length ?? 0) > 0 ||
          input.createWorkspaceRootIfMissing !== undefined ||
          (input.defaultModelSelection !== undefined && input.defaultModelSelection !== null)
        )
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "A project started from its title takes only a title; set scripts or defaultModelSelection afterwards with t6_project_update.",
          });
        const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
        const created = yield* folders
          .createNamedProject({
            name: input.title,
            ...(input.scripts === undefined ? {} : { scripts: input.scripts }),
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: error.message,
                }),
            ),
          );
        const project = yield* projects
          .getById(created.projectId)
          .pipe(
            Effect.mapError(unavailable),
            Effect.flatMap(
              Option.match({ onNone: () => Effect.fail(unavailable()), onSome: Effect.succeed }),
            ),
          );
        return {
          ...(yield* withSavedProjectSettingsAfterCreate)(project),
          ...(created.commitError === undefined ? {} : { commitError: created.commitError }),
        };
      }
      if (input.defaultModelSelection !== undefined && input.defaultModelSelection !== null)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "Creating a project does not set its default model; set defaultModelSelection afterwards with t6_project_update.",
        });
      const commandId = yield* newCommandId();
      const created = yield* projects
        .create({ ...input, workspaceRoot, commandId, projectId: ProjectId.make(commandId) })
        .pipe(Effect.mapError(projectFailure));
      return (yield* withSavedProjectSettingsAfterCreate)(created);
    }),
  ),
  t6_project_update: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const projects = yield* Project.ProjectService;
      const updated = yield* projects
        .update({ ...input, commandId: yield* newCommandId() })
        .pipe(Effect.mapError(projectFailure));
      return (yield* withSavedProjectSettings)(updated);
    }),
  ),
  t6_project_delete: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
      if (yield* folders.isScratchProject(input.projectId))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            '"No project" is the built-in scratch project and cannot be deleted through MCP. The user can remove it in Settings.',
        });
      const projects = yield* Project.ProjectService;
      const clones = yield* ProjectCloneTracker.ProjectCloneTracker;
      return yield* mutateProjectWithClone(projects, clones, {
        ...input,
        type: "project.delete",
        commandId: yield* newCommandId(),
      }).pipe(Effect.mapError(projectFailure));
    }),
  ),
  t6_project_clone: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const repositories = yield* Repositories.SourceControlRepositoryService;
      // Agents' MCP calls have their own long budget, and an aborted call interrupts git.
      return yield* repositories.cloneRepository(input, { timeoutMs: null }).pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: error.detail,
            }),
        ),
      );
    }),
  ),
  t6_project_context_read: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const projectContext = Option.getOrUndefined(
        yield* Effect.serviceOption(ProjectContextService.ProjectContextService),
      );
      if (projectContext === undefined) return yield* unavailable();
      const context = yield* readCaller();
      const projectId = yield* resolveProjectId(context, input.projectId);
      if (input.kind !== undefined) {
        return yield* projectContext
          .readEntry({
            projectId,
            kind: input.kind,
            ...(input.id === undefined ? {} : { id: input.id }),
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
            ),
          );
      }
      return yield* projectContext
        .read({ projectId })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
          ),
        );
    }),
  ),
  t6_project_context_write_artifact: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const projectContext = Option.getOrUndefined(
        yield* Effect.serviceOption(ProjectContextService.ProjectContextService),
      );
      if (projectContext === undefined) return yield* unavailable();
      const context = yield* loadCaller();
      const projectId = yield* resolveProjectId(context, input.projectId);
      return yield* projectContext
        .addFile({
          projectId,
          kind: "artifact",
          name: input.name,
          content: input.content,
          ...(input.summary === undefined ? {} : { summary: input.summary }),
          ...(context.caller === undefined ? {} : { sourceThreadId: context.caller.id }),
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
          ),
        );
    }),
  ),
  t6_project_knowledge_search: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const kb = Option.getOrUndefined(
        yield* Effect.serviceOption(ProjectKnowledgeSearchService.ProjectKnowledgeSearchService),
      );
      if (kb === undefined) return yield* unavailable();
      const context = yield* readCaller();
      const projectId = yield* resolveProjectId(context, input.projectId);
      return yield* kb
        .search({
          projectId,
          query: input.query,
          ...(input.kinds === undefined ? {} : { kinds: input.kinds }),
          ...(input.limit === undefined ? {} : { limit: input.limit }),
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
          ),
        );
    }),
  ),
  t6_project_knowledge_read_chunk: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const kb = Option.getOrUndefined(
        yield* Effect.serviceOption(ProjectKnowledgeSearchService.ProjectKnowledgeSearchService),
      );
      if (kb === undefined) return yield* unavailable();
      const context = yield* readCaller();
      const projectId = yield* resolveProjectId(context, input.projectId);
      return yield* kb
        .readChunk({
          projectId,
          kind: input.kind,
          id: input.id,
          ...(input.offsetBytes === undefined ? {} : { offsetBytes: input.offsetBytes }),
          ...(input.limitBytes === undefined ? {} : { limitBytes: input.limitBytes }),
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
          ),
        );
    }),
  ),
  t6_project_memory_read: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const projectContext = Option.getOrUndefined(
        yield* Effect.serviceOption(ProjectContextService.ProjectContextService),
      );
      if (projectContext === undefined) return yield* unavailable();
      const context = yield* readCaller();
      const projectId = yield* resolveProjectId(context, input.projectId);
      if (input.id !== undefined) {
        return yield* projectContext
          .readEntry({ projectId, kind: "memory", id: input.id })
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
            ),
          );
      }
      const snapshot = yield* projectContext
        .read({ projectId })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
          ),
        );
      const q = input.query?.toLowerCase();
      const memories =
        q === undefined
          ? snapshot.memories
          : snapshot.memories.filter(
              (entry) =>
                entry.title.toLowerCase().includes(q) ||
                entry.summary.toLowerCase().includes(q) ||
                entry.id.toLowerCase().includes(q),
            );
      return { memories };
    }),
  ),
  t6_project_memory_write: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const projectContext = Option.getOrUndefined(
        yield* Effect.serviceOption(ProjectContextService.ProjectContextService),
      );
      if (projectContext === undefined) return yield* unavailable();
      const context = yield* loadCaller();
      const projectId = yield* resolveProjectId(context, input.projectId);
      const source =
        context.caller?.projectRole === "coordinator"
          ? "coordinator"
          : context.caller !== undefined
            ? "worker"
            : "user";
      return yield* projectContext
        .upsertMemory({
          projectId,
          ...(input.id === undefined ? {} : { id: input.id }),
          title: input.title,
          summary: input.summary,
          content: input.content,
          ...(input.pinned === undefined ? {} : { pinned: input.pinned }),
          source,
          ...(context.caller === undefined ? {} : { sourceThreadId: context.caller.id }),
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
          ),
        );
    }),
  ),
  t6_project_workers_status: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const projectAssembly = Option.getOrUndefined(
        yield* Effect.serviceOption(ProjectAssemblyService.ProjectAssemblyService),
      );
      if (projectAssembly === undefined) return yield* unavailable();
      const context = yield* readCaller();
      const projectId = yield* resolveProjectId(context, input.projectId);
      return yield* projectAssembly
        .getStatus({ projectId })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
          ),
        );
    }),
  ),
  t6_project_tasks_list: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const projectTasks = Option.getOrUndefined(
        yield* Effect.serviceOption(ProjectTaskService.ProjectTaskService),
      );
      if (projectTasks === undefined) return yield* unavailable();
      const context = yield* readCaller();
      const projectId = yield* resolveProjectId(context, input.projectId);
      return yield* projectTasks
        .list({ projectId })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
          ),
        );
    }),
  ),
  t6_project_task_upsert: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const projectTasks = Option.getOrUndefined(
        yield* Effect.serviceOption(ProjectTaskService.ProjectTaskService),
      );
      if (projectTasks === undefined) return yield* unavailable();
      const context = yield* loadCaller();
      const projectId = yield* resolveProjectId(context, input.projectId);
      return yield* projectTasks
        .upsert({
          projectId,
          ...(input.id === undefined ? {} : { id: input.id }),
          title: input.title,
          ...(input.objective === undefined ? {} : { objective: input.objective }),
          ...(input.acceptance === undefined ? {} : { acceptance: input.acceptance }),
          ...(input.role === undefined ? {} : { role: input.role }),
          ...(input.status === undefined ? {} : { status: input.status }),
          ...(input.dependsOn === undefined ? {} : { dependsOn: input.dependsOn }),
          ...(input.ownedPaths === undefined ? {} : { ownedPaths: input.ownedPaths }),
          ...(input.workerThreadId === undefined ? {} : { workerThreadId: input.workerThreadId }),
          ...(input.resultSummary === undefined ? {} : { resultSummary: input.resultSummary }),
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
          ),
        );
    }),
  ),
  t6_project_devices: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const devices = yield* projectDevices;
      const projectId = yield* resolveProjectId(yield* readCaller(), input.projectId);
      return yield* devices.read(projectId).pipe(Effect.mapError(deviceFailure));
    }),
  ),
  t6_project_device_add: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const devices = yield* projectDevices;
      const projectId = yield* resolveProjectId(yield* loadCaller(), input.projectId);
      return yield* devices
        .add({
          projectId,
          environmentId: input.environmentId,
          deviceProjectId: input.deviceProjectId,
        })
        .pipe(Effect.mapError(deviceFailure));
    }),
  ),
  t6_project_device_remove: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const devices = yield* projectDevices;
      const projectId = yield* resolveProjectId(yield* loadCaller(), input.projectId);
      return yield* devices
        .remove({ projectId, environmentId: input.environmentId })
        .pipe(Effect.mapError(deviceFailure));
    }),
  ),
  t6_project_device_launch: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const devices = yield* projectDevices;
      const { caller } = yield* loadCaller();
      if (caller === undefined) return yield* unavailable();
      const launched = yield* devices
        .launchWorker({
          ...input,
          coordinatorThreadId: caller.id,
          // Never broader than the thread that asked, on any device.
          runtimeMode: caller.runtimeMode,
        })
        .pipe(Effect.mapError(deviceFailure));
      const { environmentId, threadId, title } = launched.worker;
      return { ...launched, link: formatThreadLink({ environmentId, threadId }, title) };
    }),
  ),
  t6_project_device_message: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { caller } = yield* loadCaller();
      if (caller === undefined) return yield* unavailable();
      if (input.threadId === undefined && input.environmentId === undefined) {
        const host = yield* deviceWorkerHost;
        const sent = yield* host
          .sendHome({ threadId: caller.id, text: input.text })
          .pipe(Effect.mapError(deviceFailure));
        return { sentTo: `the coordinator on ${sent.homeLabel}` };
      }
      if (input.threadId === undefined || input.environmentId === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Pass both environmentId and threadId, or neither to reach your coordinator.",
        });
      }
      const devices = yield* projectDevices;
      yield* devices
        .message({
          fromThreadId: caller.id,
          environmentId: input.environmentId,
          threadId: input.threadId,
          text: input.text,
        })
        .pipe(Effect.mapError(deviceFailure));
      return { sentTo: input.threadId };
    }),
  ),
  t6_project_device_read: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const devices = yield* projectDevices;
      const { caller } = yield* readCaller();
      if (caller === undefined) return yield* unavailable();
      return yield* devices
        .readThread({
          projectId: caller.projectId,
          environmentId: input.environmentId,
          threadId: input.threadId,
          limit: input.limit ?? 10,
        })
        .pipe(Effect.mapError(deviceFailure));
    }),
  ),
  t6_project_device_stop: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const devices = yield* projectDevices;
      const { caller } = yield* loadCaller();
      if (caller === undefined) return yield* unavailable();
      yield* devices
        .stopWorker({
          projectId: caller.projectId,
          environmentId: input.environmentId,
          threadId: input.threadId,
        })
        .pipe(Effect.mapError(deviceFailure));
      return { stopping: true as const };
    }),
  ),
});
