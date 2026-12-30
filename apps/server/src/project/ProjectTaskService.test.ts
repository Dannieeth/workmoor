import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { CommandId, ProjectId, ThreadId } from "@t6tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { combineProjectContextWithBudget } from "../orchestration-v2/RuntimePolicy.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES } from "../provider/CodexDeveloperInstructions.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as ProjectService from "./ProjectService.ts";
import * as ProjectTaskService from "./ProjectTaskService.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";

const layerEnrichment = ProjectEnrichmentService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: () => Effect.succeed(null),
      }),
      Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
        invalidate: () => Effect.void,
        resolvePath: () => Effect.succeed(null),
      }),
    ),
  ),
);

const makeTestLayer = (baseDir: string, workerThreadIds: ReadonlyMap<ThreadId, ProjectId>) =>
  ProjectTaskService.layer.pipe(
    Layer.provideMerge(
      Layer.succeed(ThreadManagementService.ThreadManagementService, {
        dispatch: () => Effect.fail({ _tag: "Stub" } as never),
      } as unknown as ThreadManagementService.ThreadManagementService["Service"]),
    ),
    Layer.provideMerge(
      Layer.succeed(ProjectionStore.ProjectionStoreV2, {
        getThreadShell: (threadId: ThreadId) => {
          const ownerProjectId = workerThreadIds.get(threadId);
          if (ownerProjectId === undefined) return Effect.succeed(null);
          return Effect.succeed({
            id: threadId,
            projectId: ownerProjectId,
            projectRole: "worker" as const,
            title: "Auth Worker",
            branch: "t6/auth-middleware",
            deletedAt: null,
            archivedAt: null,
          } as unknown as ReturnType<
            ProjectionStore.ProjectionStoreV2["Service"]["getThreadShell"]
          > extends Effect.Effect<infer A, unknown, unknown>
            ? A
            : never);
        },
      } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
    ),
    Layer.provideMerge(RuntimeLayer.layerProjectService),
    Layer.provideMerge(layerEnrichment),
    Layer.provideMerge(WorkspacePaths.layer),
    Layer.provideMerge(
      GitWorkflow.layerGitOnly.pipe(
        Layer.provide(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer))),
      ),
    ),
    Layer.provideMerge(GitVcsDriver.layer.pipe(Layer.provide(VcsProcess.layer))),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provideMerge(ServerConfig.layerTest(baseDir, baseDir)),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

describe("ProjectTaskService", () => {
  it.live(
    "persists tasks, tracks worker binding, human steering, handback, and handoff summaries",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const tempRoot = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t6-proj-task-" });
        const projectId = ProjectId.make("proj-task-1");

        yield* Effect.gen(function* () {
          const projects = yield* ProjectService.ProjectService;
          const tasks = yield* ProjectTaskService.ProjectTaskService;
          const sql = yield* SqlClient.SqlClient;

          yield* projects.create({
            commandId: CommandId.make("cmd-proj-task-create"),
            projectId,
            title: "Task Demo",
            workspaceRoot: tempRoot,
          });

          const created = yield* tasks.upsert({
            projectId,
            title: "Implement auth middleware",
            objective: "Add JWT check",
            acceptance: "Unit tests pass",
            role: "implementation",
            status: "planned",
            ownedPaths: ["apps/server/src/auth/**"],
          });
          expect(created.revision).toBe(1);
          expect(created.humanSteered).toBe(false);

          const workerId = ThreadId.make("thread-worker-1");
          const bound = yield* tasks.bindWorker({
            projectId,
            taskId: created.id,
            title: created.title,
            objective: created.objective,
            role: "implementation",
            ownedPaths: ["apps/server/src/auth/**"],
            workerThreadId: workerId,
            branch: "t6/auth-middleware",
          });
          expect(bound.status).toBe("running");
          expect(bound.workerThreadId).toBe(workerId);
          expect(bound.revision).toBe(2);

          // Binding a thread that is NOT an active worker of this project is rejected (P0-1).
          const nonWorkerFail = yield* tasks
            .bindWorker({
              projectId,
              title: "Spoofed bind",
              objective: "Must fail",
              role: "implementation",
              workerThreadId: ThreadId.make("thread-not-a-worker"),
            })
            .pipe(Effect.flip);
          expect(nonWorkerFail._tag).toBe("ProjectTaskError");

          yield* tasks.markHumanSteered(projectId, workerId);
          const steered = yield* tasks.getByWorkerThreadId(projectId, workerId);
          expect(Option.isSome(steered)).toBe(true);
          if (Option.isSome(steered)) {
            expect(steered.value.humanSteered).toBe(true);
          }

          // Concurrent upsert without explicit humanSteered must NOT clobber humanSteered=true (P1-10).
          const updatedDuringSteer = yield* tasks.upsert({
            projectId,
            id: created.id,
            title: created.title,
            status: "review",
          });
          expect(updatedDuringSteer.humanSteered).toBe(true);

          // Re-reading an old worker completion NEVER revives a task moved out of running/needs_input (P1-N1).
          const afterStaleSync = yield* tasks.syncWorkerOutcome({
            projectId,
            workerThreadId: workerId,
            status: "done",
            resultSummary: "Stale done",
          });
          expect(Option.isSome(afterStaleSync)).toBe(true);
          if (Option.isSome(afterStaleSync)) {
            expect(afterStaleSync.value.status).toBe("review");
          }

          const summary = yield* ProjectTaskService.readProjectTaskHandoffSummary(sql, projectId);
          expect(summary).toContain("Implement auth middleware");
          expect(summary).toContain("user-steered");
          // Flags must appear BEFORE the title so truncation never clips status/user-steered (P2-N1).
          expect(summary.indexOf("user-steered")).toBeLessThan(
            summary.indexOf("Implement auth middleware"),
          );

          // Combined context + emoji surrogate pairs must stay well-formed AND under Codex 4,000-byte cap (P1-3 + P2-N2).
          const combined = combineProjectContextWithBudget(
            `<project_context>\n${"🚀规则".repeat(450)}\n</project_context>`,
            `### Project Task Ledger\n${Array.from({ length: 10 }, (_, idx) => `- [delegated:cmd-0000000${idx}] (implementation, running) ${"🚀超长中文任务标题".repeat(20)}`).join("\n")}`,
          );
          expect(new TextEncoder().encode(combined).length).toBeLessThan(
            CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
          );
          expect(combined.isWellFormed()).toBe(true);
          expect(combined.endsWith("</project_context>")).toBe(true);

          // Handback when coordinator cannot be notified keeps humanSteered=true for retry (P1-9).
          const handedBack = yield* tasks.handBackToCoordinator({
            projectId,
            taskId: created.id,
            note: "Ready for review",
          });
          expect(handedBack.notifiedCoordinator).toBe(false);
          expect(handedBack.task.humanSteered).toBe(true);
          expect(handedBack.task.resultSummary).toBe("Ready for review");

          // Two projects using the exact same task ID ("build") stay completely isolated (P0-1).
          const otherProjectId = ProjectId.make("proj-task-2");
          const otherWorkspaceRoot = `${tempRoot}/other`;
          yield* fileSystem.makeDirectory(otherWorkspaceRoot, { recursive: true });
          yield* projects.create({
            commandId: CommandId.make("cmd-proj-task-create-2"),
            projectId: otherProjectId,
            title: "Other Demo",
            workspaceRoot: otherWorkspaceRoot,
          });
          const taskA = yield* tasks.upsert({
            projectId,
            id: "build",
            title: "Project A build",
          });
          const taskB = yield* tasks.upsert({
            projectId: otherProjectId,
            id: "build",
            title: "Project B build",
          });
          expect(taskA.title).toBe("Project A build");
          expect(taskB.title).toBe("Project B build");
          const listA = yield* tasks.list({ projectId });
          expect(listA.tasks.find((t) => t.id === "build")?.title).toBe("Project A build");

          // Unbinding clears worker association cleanly (P1-9).
          yield* tasks.unbindWorker(projectId, workerId);
          const afterUnbind = yield* tasks.getByWorkerThreadId(projectId, workerId);
          expect(Option.isNone(afterUnbind)).toBe(true);

          yield* tasks.delete({ projectId, taskId: created.id });
          yield* tasks.delete({ projectId, taskId: "build" });
          const afterDelete = yield* tasks.list({ projectId });
          expect(afterDelete.tasks).toHaveLength(0);
        }).pipe(
          Effect.provide(
            makeTestLayer(tempRoot, new Map([[ThreadId.make("thread-worker-1"), projectId]])),
          ),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
