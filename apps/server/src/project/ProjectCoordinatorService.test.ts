import { expect, it } from "@effect/vitest";
import { CommandId, ProjectId, RunId, ThreadId } from "@t6tools/contracts/baseSchemas";
import { OrchestrationV2Command } from "@t6tools/contracts/orchestrationV2";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import {
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
  TEST_MODEL_SELECTION,
} from "../../testkit/PersistenceFixtures.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "./ManagedProjectFolders.ts";
import * as ProjectCoordinatorService from "./ProjectCoordinatorService.ts";
import * as ProjectService from "./ProjectService.ts";
import * as ProjectTaskService from "./ProjectTaskService.ts";

const isClientCommand = Schema.is(OrchestrationV2Command);

const layer = ProjectCoordinatorService.layer.pipe(
  Layer.provideMerge(ProjectTaskService.layer),
  Layer.provideMerge(makeMcpTestBaseLayer()),
);

it.layer(layer)("legacy project threads", (it) => {
  it.effect("migrates listed threads once without changing history or creating tasks", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const coordinator = yield* ProjectCoordinatorService.ProjectCoordinatorService;
      const tasks = yield* ProjectTaskService.ProjectTaskService;
      const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("legacy");
      yield* projects.create({
        projectId,
        commandId: CommandId.make("legacy-create"),
        title: "Legacy",
        workspaceRoot: yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped(),
      });
      const unopened = ProjectId.make("unopened");
      yield* projects.create({
        projectId: unopened,
        commandId: CommandId.make("unopened-create"),
        title: "Unopened",
        workspaceRoot: yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped(),
      });
      const { projectId: scratch } = yield* folders.ensureScratchProject;
      const { coordinatorThreadId } = yield* coordinator.ensureCoordinator({
        projectId,
        modelSelection: TEST_MODEL_SELECTION,
      });
      const at = DateTime.makeUnsafe("2025-04-01T12:00:00Z");
      const idle = ThreadId.make("idle");
      const active = ThreadId.make("active");
      const lineage = {
        rootThreadId: idle,
        parentThreadId: idle,
        relationshipToParent: "fork",
      } as const;
      const unopenedThread = makeThread(ThreadId.make("unopened-thread"), at, {
        projectId: unopened,
      });
      const eligible = [
        makeThread(idle, at, { projectId, projectRole: null }),
        makeThread(active, at, { projectId }),
        makeThread(ThreadId.make("fork"), at, { projectId, lineage }),
        makeThread(ThreadId.make("settled"), at, {
          projectId,
          settledOverride: "settled",
          settledAt: at,
        }),
        makeThread(ThreadId.make("archived"), at, { projectId, archivedAt: at }),
      ];
      const excluded = [
        makeThread(ThreadId.make("scratch"), at, { projectId: scratch }),
        makeThread(ThreadId.make("deleted"), at, { projectId, deletedAt: at }),
        makeThread(ThreadId.make("subagent"), at, {
          projectId,
          lineage: { ...lineage, relationshipToParent: "subagent" },
        }),
        makeThread(ThreadId.make("side"), at, {
          projectId,
          lineage: { ...lineage, sideChat: true },
        }),
        makeThread(ThreadId.make("step"), at, {
          projectId,
          lineage: { ...lineage, workflowStep: true },
        }),
      ];
      yield* sink.write({
        events: [
          ...[unopenedThread, ...eligible, ...excluded].map((thread) =>
            threadCreatedEvent(`create-${thread.id}`, thread),
          ),
          runEvent(
            "running",
            "run.created",
            makeRun(active, RunId.make("active-run"), at, { status: "running" }),
          ),
        ],
      });
      const pending = sql`SELECT project_id FROM projection_projects WHERE threads_converged_at IS NULL`;
      expect(yield* pending).toHaveLength(0);
      yield* sql`UPDATE projection_projects SET threads_converged_at = NULL`;
      yield* sql`CREATE TEMP TRIGGER fail_worker BEFORE INSERT ON orchestration_v2_projection_threads
        WHEN NEW.thread_id = 'fork' AND json_extract(NEW.payload_json, '$.projectRole') = 'worker'
        BEGIN SELECT RAISE(ABORT, 'interrupted migration'); END`;
      yield* coordinator.convergeProjectThreads(projectId).pipe(Effect.flip);
      expect(yield* pending).toHaveLength(3);
      yield* sql`DROP TRIGGER fail_worker`;
      const existing = yield* coordinator.ensureCoordinator({ projectId });
      expect(existing.coordinatorThreadId).toBe(coordinatorThreadId);
      expect(yield* pending).toHaveLength(2);
      yield* coordinator.convergeAllProjects();
      expect(yield* pending).toHaveLength(0);
      expect((yield* projections.getThread(unopenedThread.id)).projectRole).toBe("worker");
      expect((yield* projections.getThread(coordinatorThreadId)).projectRole).toBe("coordinator");
      for (const thread of eligible) {
        expect(yield* projections.getThread(thread.id)).toMatchObject({
          ...thread,
          projectRole: "worker",
        });
      }
      for (const thread of excluded) {
        expect((yield* projections.getThread(thread.id)).projectRole ?? null).toBeNull();
      }
      const threads = yield* ThreadManagementService.ThreadManagementService;
      for (const threadId of [
        ThreadId.make("missing"),
        coordinatorThreadId,
        idle,
        ...excluded.map((thread) => thread.id),
      ]) {
        const command = {
          type: "thread.project.converge-worker",
          commandId: CommandId.make(`stale-${threadId}`),
          projectId,
          threadId,
        } as const;
        expect(isClientCommand(command)).toBe(false);
        const before = yield* projections.findThread(threadId);
        yield* threads.dispatch(command);
        expect(yield* projections.findThread(threadId)).toEqual(before);
      }
      expect(yield* sql`SELECT * FROM project_tasks`).toHaveLength(0);
      yield* coordinator.releaseWorkerFromProject({ projectId, threadId: idle });
      yield* coordinator.convergeAllProjects();
      yield* coordinator.ensureCoordinator({ projectId });
      expect((yield* projections.getThread(idle)).projectRole ?? null).toBeNull();
      yield* coordinator.adoptThreadAsWorker({ projectId, threadId: idle });
      expect(Option.getOrThrow(yield* tasks.getByWorkerThreadId(projectId, idle)).status).toBe(
        "done",
      );
    }),
  );
});
