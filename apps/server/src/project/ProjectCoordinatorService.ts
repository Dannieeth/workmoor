import { CommandId, ProjectId, ThreadId } from "@t6tools/contracts/baseSchemas";
import type { ModelSelection } from "@t6tools/contracts/modelSelection";
import type { RuntimeMode } from "@t6tools/contracts/providerPolicy";
import {
  type ProjectAdoptThreadInput,
  type ProjectAdoptThreadResult,
  ProjectCoordinatorError,
  type ProjectEnsureCoordinatorInput,
  type ProjectEnsureCoordinatorResult,
  type ProjectReleaseThreadInput,
  type ProjectReleaseThreadResult,
  type ProjectResetCoordinatorInput,
  type ProjectResetCoordinatorResult,
} from "@t6tools/contracts/project";
import type { ServerProvider } from "@t6tools/contracts/server";
import * as KeyedLock from "@t6tools/shared/KeyedLock";
import { automaticModelProviders, preferredAutomaticModelSelection } from "@t6tools/shared/model";
import { resolveProjectSettings } from "@t6tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectLifecycleHookService from "./ProjectLifecycleHookService.ts";
import * as ManagedProjectFolders from "./ManagedProjectFolders.ts";
import * as ProjectService from "./ProjectService.ts";
import * as ProjectTaskService from "./ProjectTaskService.ts";

function pickFallbackModelSelection(
  providers: ReadonlyArray<ServerProvider>,
): ModelSelection | null {
  const ready =
    providers.find((provider) => provider.enabled && provider.status === "ready") ??
    providers.find((provider) => provider.enabled);
  if (ready === undefined) return null;
  const model = ready.models[0];
  if (model === undefined) return null;
  return {
    instanceId: ready.instanceId,
    model: model.slug,
  };
}

export class ProjectCoordinatorService extends Context.Service<
  ProjectCoordinatorService,
  {
    readonly convergeProjectThreads: (
      projectId: ProjectId,
    ) => Effect.Effect<void, ProjectCoordinatorError>;
    readonly convergeAllProjects: () => Effect.Effect<void>;
    readonly ensureCoordinator: (
      input: ProjectEnsureCoordinatorInput,
    ) => Effect.Effect<ProjectEnsureCoordinatorResult, ProjectCoordinatorError>;
    readonly resetCoordinator: (
      input: ProjectResetCoordinatorInput,
    ) => Effect.Effect<ProjectResetCoordinatorResult, ProjectCoordinatorError>;
    readonly adoptThreadAsWorker: (
      input: ProjectAdoptThreadInput,
    ) => Effect.Effect<ProjectAdoptThreadResult, ProjectCoordinatorError>;
    readonly releaseWorkerFromProject: (
      input: ProjectReleaseThreadInput,
    ) => Effect.Effect<ProjectReleaseThreadResult, ProjectCoordinatorError>;
  }
>()("t6/project/ProjectCoordinatorService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const projectTasks = Option.getOrUndefined(
    yield* Effect.serviceOption(ProjectTaskService.ProjectTaskService),
  );
  const random = yield* SecureRandom.SecureRandom;
  const projectLocks = yield* KeyedLock.make<ProjectId>();

  const randomUuid = random.uuidV4();

  const resolveCoordinatorDefaults = Effect.fn(
    "ProjectCoordinatorService.resolveCoordinatorDefaults",
  )(function* (
    projectId: ProjectId,
    requested: ModelSelection | undefined,
    projectCoordinatorModel: ModelSelection | null | undefined,
    projectDefaultModel: ModelSelection | null,
  ) {
    const rawSettings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new ProjectCoordinatorError({
            projectId,
            code: "operation_failed",
            message: "Failed to load effective project settings for the coordinator.",
            cause,
          }),
      ),
    );
    const effectiveSettings = resolveProjectSettings(rawSettings, projectId, {
      defaultModelSelection: projectDefaultModel,
    }).settings;
    const runtimeMode: RuntimeMode = effectiveSettings.defaultRuntimeMode;
    const configured =
      requested ??
      projectCoordinatorModel ??
      effectiveSettings.defaultModelSelection ??
      projectDefaultModel;
    if (configured !== null) {
      return { modelSelection: configured, runtimeMode };
    }
    const available = yield* providers.getProviders.pipe(
      Effect.mapError(
        (cause) =>
          new ProjectCoordinatorError({
            projectId,
            code: "operation_failed",
            message: "Failed to inspect available providers for the project coordinator.",
            cause,
          }),
      ),
    );
    const candidates = automaticModelProviders(available, rawSettings, projectId);
    const fallback =
      preferredAutomaticModelSelection(candidates) ?? pickFallbackModelSelection(candidates);
    if (fallback === null) {
      return yield* new ProjectCoordinatorError({
        projectId,
        code: "no_provider_available",
        message:
          "No enabled provider with an available model was found to start the project coordinator.",
      });
    }
    return { modelSelection: fallback, runtimeMode };
  });

  const createCoordinatorThread = Effect.fn("ProjectCoordinatorService.createCoordinatorThread")(
    function* (input: {
      readonly projectId: ProjectId;
      readonly projectTitle: string;
      readonly modelSelection: ModelSelection;
      readonly runtimeMode: RuntimeMode;
    }) {
      const id = yield* randomUuid;
      const coordinatorThreadId = ThreadId.make(id);
      const createCommandId = CommandId.make(`project-coordinator-create:${id}`);
      yield* threads
        .dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: createCommandId,
          threadId: coordinatorThreadId,
          projectId: input.projectId,
          title: input.projectTitle,
          titleRenamed: true,
          modelSelection: input.modelSelection,
          runtimeMode: input.runtimeMode,
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          projectRole: "coordinator",
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProjectCoordinatorError({
                projectId: input.projectId,
                threadId: coordinatorThreadId,
                code: "operation_failed",
                message: "Failed to create the project coordinator thread.",
                cause,
              }),
          ),
        );
      const updateCommandId = CommandId.make(`project-coordinator-bind:${id}`);
      yield* projects
        .update({
          commandId: updateCommandId,
          projectId: input.projectId,
          coordinatorThreadId,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProjectCoordinatorError({
                projectId: input.projectId,
                threadId: coordinatorThreadId,
                code: "operation_failed",
                message: "Failed to bind the coordinator thread to the project.",
                cause,
              }),
          ),
        );
      return coordinatorThreadId;
    },
  );

  const requireActiveProject = Effect.fn("ProjectCoordinatorService.requireActiveProject")(
    function* (projectId: ProjectId) {
      const project = yield* projects.getById(projectId).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectCoordinatorError({
              projectId,
              code: "operation_failed",
              message: "Failed to load the project.",
              cause,
            }),
        ),
      );
      if (Option.isNone(project) || project.value.deletedAt !== null) {
        return yield* new ProjectCoordinatorError({
          projectId,
          code: "project_not_found",
          message: `Project ${projectId} was not found.`,
        });
      }
      return project.value;
    },
  );

  const convergeProjectThreadsUnlocked = Effect.fn(
    "ProjectCoordinatorService.convergeProjectThreadsUnlocked",
  )(
    function* (projectId: ProjectId) {
      const [pending] = yield* sql<{
        coordinator_thread_id: string | null;
        workspace_root: string;
      }>`
        SELECT coordinator_thread_id, workspace_root FROM projection_projects
        WHERE project_id = ${projectId} AND deleted_at IS NULL AND threads_converged_at IS NULL
      `;
      if (!pending) return;
      const scratchRoot = yield* managedFolders.settledScratchRoot;
      // isScratchProject treats a failed project lookup as false. Keep the root check as a fallback.
      const isScratch =
        (yield* managedFolders.isScratchProject(projectId)) ||
        Option.contains(scratchRoot, pending.workspace_root);
      if (!isScratch) {
        const candidates = yield* sql<{ thread_id: string }>`
          SELECT thread_id FROM orchestration_v2_projection_threads
          WHERE project_id = ${projectId} AND deleted_at IS NULL
            AND thread_id != COALESCE(${pending.coordinator_thread_id}, '')
            AND json_extract(payload_json, '$.projectRole') IS NULL
            AND COALESCE(json_extract(payload_json, '$.lineage.relationshipToParent'), '') != 'subagent'
            AND COALESCE(json_extract(payload_json, '$.lineage.sideChat'), 0) != 1
            AND COALESCE(json_extract(payload_json, '$.lineage.workflowStep'), 0) != 1
        `;
        for (const row of candidates) {
          const threadId = ThreadId.make(row.thread_id);
          yield* threads.dispatch({
            type: "thread.project.converge-worker",
            commandId: CommandId.make(`project-converge-worker:${projectId}:${threadId}`),
            projectId,
            threadId,
          });
        }
      }
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`UPDATE projection_projects SET threads_converged_at = ${now}
        WHERE project_id = ${projectId} AND threads_converged_at IS NULL`;
    },
    (effect, projectId) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectCoordinatorError({
              projectId,
              code: "operation_failed",
              message: "Failed to migrate project threads.",
              cause,
            }),
        ),
      ),
  );

  const convergeProjectThreads = (projectId: ProjectId) =>
    projectLocks.withLock(projectId, convergeProjectThreadsUnlocked(projectId));

  const convergeAllProjects = Effect.fn("ProjectCoordinatorService.convergeAllProjects")(
    function* () {
      const projectsToMigrate = yield* sql<{ project_id: string }>`
        SELECT project_id FROM projection_projects
        WHERE deleted_at IS NULL AND threads_converged_at IS NULL
      `;
      for (const row of projectsToMigrate) {
        yield* convergeProjectThreads(ProjectId.make(row.project_id)).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("project.thread-convergence-failed", { cause }),
          ),
        );
      }
    },
    (effect) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("project.thread-convergence-scan-failed", { cause }),
        ),
      ),
  );

  const ensureCoordinatorUnlocked = Effect.fn(
    "ProjectCoordinatorService.ensureCoordinatorUnlocked",
  )(function* (input: ProjectEnsureCoordinatorInput) {
    const project = yield* requireActiveProject(input.projectId);
    yield* convergeProjectThreadsUnlocked(input.projectId);
    const existingId = project.coordinatorThreadId ?? null;
    if (existingId !== null) {
      const existing = yield* projections.getThreadShell(existingId).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectCoordinatorError({
              projectId: input.projectId,
              threadId: existingId,
              code: "operation_failed",
              message: "Failed to inspect the existing project coordinator thread.",
              cause,
            }),
        ),
      );
      if (existing !== null && existing.deletedAt === null && existing.archivedAt === null) {
        return {
          projectId: input.projectId,
          coordinatorThreadId: existingId,
          created: false,
        } satisfies ProjectEnsureCoordinatorResult;
      }
    }
    const { modelSelection, runtimeMode } = yield* resolveCoordinatorDefaults(
      input.projectId,
      input.modelSelection,
      project.coordinatorModelSelection,
      project.defaultModelSelection,
    );
    const coordinatorThreadId = yield* createCoordinatorThread({
      projectId: input.projectId,
      projectTitle: project.title,
      modelSelection,
      runtimeMode,
    });
    return {
      projectId: input.projectId,
      coordinatorThreadId,
      created: true,
    } satisfies ProjectEnsureCoordinatorResult;
  });

  const ensureCoordinator: ProjectCoordinatorService["Service"]["ensureCoordinator"] = Effect.fn(
    "ProjectCoordinatorService.ensureCoordinator",
  )(function* (input) {
    return yield* projectLocks.withLock(input.projectId, ensureCoordinatorUnlocked(input));
  });

  const resetCoordinator: ProjectCoordinatorService["Service"]["resetCoordinator"] = Effect.fn(
    "ProjectCoordinatorService.resetCoordinator",
  )(function* (input) {
    return yield* projectLocks.withLock(
      input.projectId,
      Effect.gen(function* () {
        const project = yield* requireActiveProject(input.projectId);
        const previousCoordinatorThreadId = project.coordinatorThreadId ?? null;
        if (previousCoordinatorThreadId !== null) {
          const prev = yield* projections.getThreadShell(previousCoordinatorThreadId).pipe(
            Effect.mapError(
              (cause) =>
                new ProjectCoordinatorError({
                  projectId: input.projectId,
                  threadId: previousCoordinatorThreadId,
                  code: "operation_failed",
                  message: "Failed to inspect the previous coordinator thread.",
                  cause,
                }),
            ),
          );
          if (prev !== null && prev.deletedAt === null && prev.archivedAt === null) {
            if (prev.activeRunId !== null) {
              return yield* new ProjectCoordinatorError({
                projectId: input.projectId,
                threadId: previousCoordinatorThreadId,
                code: "invalid_thread_state",
                message:
                  "Stop the active coordinator run before starting a new coordinator session.",
              });
            }
            const archiveCommandId = CommandId.make(
              `project-coordinator-archive:${yield* randomUuid}`,
            );
            yield* threads
              .dispatch({
                type: "thread.archive",
                commandId: archiveCommandId,
                threadId: previousCoordinatorThreadId,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ProjectCoordinatorError({
                      projectId: input.projectId,
                      threadId: previousCoordinatorThreadId,
                      code: "operation_failed",
                      message: "Failed to archive the previous coordinator thread.",
                      cause,
                    }),
                ),
              );
          }
        }
        const { modelSelection, runtimeMode } = yield* resolveCoordinatorDefaults(
          input.projectId,
          input.modelSelection,
          project.coordinatorModelSelection,
          project.defaultModelSelection,
        );
        const coordinatorThreadId = yield* createCoordinatorThread({
          projectId: input.projectId,
          projectTitle: project.title,
          modelSelection,
          runtimeMode,
        });
        return {
          projectId: input.projectId,
          previousCoordinatorThreadId,
          coordinatorThreadId,
        } satisfies ProjectResetCoordinatorResult;
      }),
    );
  });

  const adoptThreadAsWorker: ProjectCoordinatorService["Service"]["adoptThreadAsWorker"] =
    Effect.fn("ProjectCoordinatorService.adoptThreadAsWorker")(function* (input) {
      return yield* projectLocks.withLock(
        input.projectId,
        Effect.gen(function* () {
          const { coordinatorThreadId } = yield* ensureCoordinatorUnlocked({
            projectId: input.projectId,
          });
          const commandId = CommandId.make(`project-adopt-worker:${yield* randomUuid}`);
          yield* threads
            .dispatch({
              type: "thread.project.adopt-worker",
              commandId,
              threadId: input.threadId,
              projectId: input.projectId,
              coordinatorThreadId,
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectCoordinatorError({
                    projectId: input.projectId,
                    threadId: input.threadId,
                    code: "invalid_thread_state",
                    message: "Failed to add this thread to the project.",
                    cause,
                  }),
              ),
            );
          const adoptedShell = yield* projections
            .getThreadShell(input.threadId)
            .pipe(Effect.orElseSucceed(() => null));
          if (projectTasks !== undefined) {
            const existingTask = yield* projectTasks
              .getByWorkerThreadId(input.projectId, input.threadId)
              .pipe(Effect.orElseSucceed(() => Option.none()));
            if (Option.isNone(existingTask)) {
              yield* projectTasks
                .bindWorker({
                  projectId: input.projectId,
                  taskId: `adopted:${input.threadId}`,
                  title: adoptedShell?.title ?? "Adopted worker",
                  objective: adoptedShell?.title ?? "Adopted worker thread",
                  role: "general",
                  status: "done",
                  workerThreadId: input.threadId,
                  branch: adoptedShell?.branch ?? null,
                })
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProjectCoordinatorError({
                        projectId: input.projectId,
                        threadId: input.threadId,
                        code: "operation_failed",
                        message:
                          "Thread was adopted, but creating its project task binding failed.",
                        cause,
                      }),
                  ),
                );
            }
          }
          return {
            projectId: input.projectId,
            coordinatorThreadId,
            threadId: input.threadId,
          } satisfies ProjectAdoptThreadResult;
        }),
      );
    });

  const releaseWorkerFromProject: ProjectCoordinatorService["Service"]["releaseWorkerFromProject"] =
    Effect.fn("ProjectCoordinatorService.releaseWorkerFromProject")(function* (input) {
      return yield* projectLocks.withLock(
        input.projectId,
        Effect.gen(function* () {
          const project = yield* requireActiveProject(input.projectId);
          yield* convergeProjectThreadsUnlocked(input.projectId);
          // Unbind tasks BEFORE removing the worker role so a failed unbind can be cleanly retried (P1-9).
          if (projectTasks !== undefined) {
            yield* projectTasks.unbindWorker(input.projectId, input.threadId).pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectCoordinatorError({
                    projectId: input.projectId,
                    threadId: input.threadId,
                    code: "operation_failed",
                    message: "Failed to unbind released worker from project task ledger.",
                    cause,
                  }),
              ),
            );
          }
          const commandId = CommandId.make(`project-release-worker:${yield* randomUuid}`);
          yield* threads
            .dispatch({
              type: "thread.project.release-worker",
              commandId,
              threadId: input.threadId,
              projectId: input.projectId,
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectCoordinatorError({
                    projectId: input.projectId,
                    threadId: input.threadId,
                    code: "invalid_thread_state",
                    message: "Failed to remove this thread from project workers.",
                    cause,
                  }),
              ),
            );
          const hooksOpt = yield* Effect.serviceOption(
            ProjectLifecycleHookService.ProjectLifecycleHookService,
          );
          if (Option.isSome(hooksOpt)) {
            yield* hooksOpt.value
              .runForEvent({
                projectId: input.projectId,
                event: "onSettle",
                cwd: project.workspaceRoot,
                env: {
                  T6_THREAD_ID: input.threadId,
                },
              })
              .pipe(Effect.ignore);
          }
          return {
            projectId: input.projectId,
            threadId: input.threadId,
          } satisfies ProjectReleaseThreadResult;
        }),
      );
    });

  return ProjectCoordinatorService.of({
    convergeProjectThreads,
    convergeAllProjects,
    ensureCoordinator,
    resetCoordinator,
    adoptThreadAsWorker,
    releaseWorkerFromProject,
  });
});

export const layer = Layer.effect(ProjectCoordinatorService, make);
