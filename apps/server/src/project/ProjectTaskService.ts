import {
  CommandId,
  GitRefName,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  ProjectId,
  ThreadId,
} from "@t6tools/contracts/baseSchemas";
import { ProjectWorkerTaskRole } from "@t6tools/contracts/project";
import {
  type ProjectTask,
  type ProjectTaskDeleteInput,
  type ProjectTaskDeleteResult,
  ProjectTaskError,
  type ProjectTaskHandBackInput,
  type ProjectTaskHandBackResult,
  type ProjectTaskListInput,
  type ProjectTaskListResult,
  ProjectTaskRepositoryBaseline,
  ProjectTaskStatus,
  type ProjectTaskUpsertInput,
} from "@t6tools/contracts/projectTask";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ProjectService from "./ProjectService.ts";

const StringArrayJson = Schema.fromJsonString(Schema.Array(Schema.String));
const RepositoriesJson = Schema.fromJsonString(Schema.Array(ProjectTaskRepositoryBaseline));

const decodeStringArray = Schema.decodeUnknownEffect(StringArrayJson);
const encodeStringArray = Schema.encodeEffect(StringArrayJson);
const decodeRepositories = Schema.decodeUnknownEffect(RepositoriesJson);
const encodeRepositories = Schema.encodeEffect(RepositoriesJson);

const textEncoder = new TextEncoder();
const TASK_HANDOFF_MAX_BYTES = 1_200;

interface ProjectTaskSqlRow {
  readonly id: string;
  readonly project_id: string;
  readonly title: string;
  readonly objective: string;
  readonly acceptance: string;
  readonly role: string;
  readonly status: string;
  readonly depends_on_json: string;
  readonly owned_paths_json: string;
  readonly worker_thread_id: string | null;
  readonly repositories_json: string;
  readonly result_summary: string | null;
  readonly human_steered: number;
  readonly revision: number;
  readonly created_at: string;
  readonly updated_at: string;
}

function truncateLineUtf8(value: string, maxBytes: number): string {
  if (textEncoder.encode(value).length <= maxBytes) return value;
  let low = 0;
  let high = value.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (textEncoder.encode(value.slice(0, mid)).length <= maxBytes - 3) low = mid;
    else high = mid - 1;
  }
  if (low > 0) {
    const lastUnit = value.charCodeAt(low - 1);
    if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
      low -= 1;
    }
  }
  return `${value.slice(0, low).trimEnd()}...`;
}

function compactTaskDisplayId(id: string): string {
  if (id.startsWith("delegated:")) {
    return id.slice(-8);
  }
  return id.slice(0, 8);
}

/** Reads open tasks first (prioritizing human-steered tasks) and caps UTF-8 bytes for Codex safety. */
export const readProjectTaskHandoffSummary = Effect.fn(
  "ProjectTaskService.readProjectTaskHandoffSummary",
)(function* (sql: SqlClient.SqlClient, projectId: ProjectId) {
  const openRows = yield* sql<ProjectTaskSqlRow>`
    SELECT * FROM project_tasks
    WHERE project_id = ${projectId}
      AND status NOT IN ('done', 'cancelled')
    ORDER BY human_steered DESC, updated_at DESC
    LIMIT 10
  `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ProjectTaskSqlRow>));
  const doneRows = yield* sql<ProjectTaskSqlRow>`
    SELECT * FROM project_tasks
    WHERE project_id = ${projectId}
      AND status = 'done'
    ORDER BY updated_at DESC
    LIMIT 5
  `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ProjectTaskSqlRow>));
  if (openRows.length === 0 && doneRows.length === 0) return "";
  const lines: Array<string> = ["### Project Task Ledger"];
  let usedBytes = textEncoder.encode(lines[0]!).length;
  for (const row of openRows) {
    const flags = [row.role, row.status, row.human_steered !== 0 ? "user-steered" : null]
      .filter((value): value is string => value !== null)
      .join(", ");
    // Place ID and status/steering flags BEFORE the title so truncation never clips status or user-steered.
    const prefix = `- [${compactTaskDisplayId(row.id)}] (${flags}) `;
    const titleBudget = Math.max(24, 140 - textEncoder.encode(prefix).length);
    const line = `${prefix}${truncateLineUtf8(row.title, titleBudget)}`;
    const cost = textEncoder.encode(line).length + 1;
    if (usedBytes + cost > TASK_HANDOFF_MAX_BYTES) break;
    lines.push(line);
    usedBytes += cost;
  }
  if (doneRows.length > 0) {
    const doneLine = truncateLineUtf8(
      `- Recently completed: ${doneRows.map((row) => row.title).join("; ")}`,
      220,
    );
    if (usedBytes + textEncoder.encode(doneLine).length + 1 <= TASK_HANDOFF_MAX_BYTES) {
      lines.push(doneLine);
    }
  }
  return lines.join("\n");
});

export class ProjectTaskService extends Context.Service<
  ProjectTaskService,
  {
    readonly list: (
      input: ProjectTaskListInput,
    ) => Effect.Effect<ProjectTaskListResult, ProjectTaskError>;
    readonly getByWorkerThreadId: (
      projectId: ProjectId,
      workerThreadId: ThreadId,
    ) => Effect.Effect<Option.Option<ProjectTask>, ProjectTaskError>;
    readonly upsert: (
      input: ProjectTaskUpsertInput,
    ) => Effect.Effect<ProjectTask, ProjectTaskError>;
    readonly bindWorker: (input: {
      readonly projectId: ProjectId;
      readonly taskId?: string | undefined;
      readonly title: string;
      readonly objective: string;
      readonly acceptance?: string | undefined;
      readonly role: ProjectWorkerTaskRole;
      readonly ownedPaths?: ReadonlyArray<string> | undefined;
      readonly workerThreadId: ThreadId;
      readonly status?: "running" | "done" | undefined;
      readonly branch?: string | null | undefined;
      readonly baseCwd?: string | undefined;
      readonly baseRevision?: string | undefined;
    }) => Effect.Effect<ProjectTask, ProjectTaskError>;
    readonly syncWorkerOutcome: (input: {
      readonly projectId: ProjectId;
      readonly workerThreadId: ThreadId;
      readonly status: ProjectTaskStatus;
      readonly resultSummary?: string | null | undefined;
      readonly branch?: string | null | undefined;
    }) => Effect.Effect<Option.Option<ProjectTask>>;
    readonly unbindWorker: (
      projectId: ProjectId,
      workerThreadId: ThreadId,
    ) => Effect.Effect<void, ProjectTaskError>;
    readonly markHumanSteered: (
      projectId: ProjectId,
      workerThreadId: ThreadId,
    ) => Effect.Effect<void>;
    readonly handBackToCoordinator: (
      input: ProjectTaskHandBackInput,
    ) => Effect.Effect<ProjectTaskHandBackResult, ProjectTaskError>;
    readonly delete: (
      input: ProjectTaskDeleteInput,
    ) => Effect.Effect<ProjectTaskDeleteResult, ProjectTaskError>;
    readonly formatHandoffSummary: (projectId: ProjectId) => Effect.Effect<string>;
  }
>()("t6/project/ProjectTaskService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const gitDriver = yield* GitVcsDriver.GitVcsDriver;
  const random = yield* SecureRandom.SecureRandom;
  const randomUuid = random.uuidV4();

  const fail =
    (projectId: ProjectId, code: ProjectTaskError["code"], message: string, taskId?: string) =>
    (cause?: unknown) =>
      new ProjectTaskError({
        projectId,
        ...(taskId === undefined ? {} : { taskId }),
        code,
        message,
        ...(cause === undefined ? {} : { cause }),
      });

  const decodeRole = Schema.decodeUnknownEffect(ProjectWorkerTaskRole);
  const decodeStatus = Schema.decodeUnknownEffect(ProjectTaskStatus);

  const rowToTask = Effect.fn("ProjectTaskService.rowToTask")(function* (row: ProjectTaskSqlRow) {
    const projectId = ProjectId.make(row.project_id);
    const [dependsOn, ownedPaths, repositories, role, status] = yield* Effect.all([
      decodeStringArray(row.depends_on_json).pipe(
        Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
      ),
      decodeStringArray(row.owned_paths_json).pipe(
        Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
      ),
      decodeRepositories(row.repositories_json).pipe(
        Effect.orElseSucceed(() => [] as ReadonlyArray<ProjectTaskRepositoryBaseline>),
      ),
      decodeRole(row.role).pipe(Effect.orElseSucceed(() => "general" as const)),
      decodeStatus(row.status).pipe(Effect.orElseSucceed(() => "planned" as const)),
    ]);
    return {
      id: row.id,
      projectId,
      title: row.title,
      objective: row.objective,
      acceptance: row.acceptance,
      role,
      status,
      dependsOn: [...dependsOn],
      ownedPaths: [...ownedPaths],
      workerThreadId: row.worker_thread_id === null ? null : ThreadId.make(row.worker_thread_id),
      repositories: [...repositories],
      resultSummary: row.result_summary,
      humanSteered: row.human_steered !== 0,
      revision: NonNegativeInt.make(Math.max(0, row.revision)),
      createdAt: IsoDateTime.make(row.created_at),
      updatedAt: IsoDateTime.make(row.updated_at),
    } satisfies ProjectTask;
  });

  const requireProject = Effect.fn("ProjectTaskService.requireProject")(function* (
    projectId: ProjectId,
  ) {
    const project = yield* projects
      .getById(projectId)
      .pipe(Effect.mapError(fail(projectId, "operation_failed", "Failed to load the project.")));
    if (Option.isNone(project) || project.value.deletedAt !== null) {
      return yield* new ProjectTaskError({
        projectId,
        code: "project_not_found",
        message: `Project ${projectId} was not found.`,
      });
    }
    return project.value;
  });

  const list: ProjectTaskService["Service"]["list"] = Effect.fn("ProjectTaskService.list")(
    function* (input) {
      yield* requireProject(input.projectId);
      const rows = yield* sql<ProjectTaskSqlRow>`
        SELECT * FROM project_tasks
        WHERE project_id = ${input.projectId}
        ORDER BY updated_at DESC, created_at DESC
      `.pipe(
        Effect.mapError(fail(input.projectId, "operation_failed", "Failed to list project tasks.")),
      );
      const tasks = yield* Effect.forEach(rows, rowToTask);
      return {
        projectId: input.projectId,
        tasks,
      } satisfies ProjectTaskListResult;
    },
  );

  const getByWorkerThreadId: ProjectTaskService["Service"]["getByWorkerThreadId"] = Effect.fn(
    "ProjectTaskService.getByWorkerThreadId",
  )(function* (projectId, workerThreadId) {
    const rows = yield* sql<ProjectTaskSqlRow>`
      SELECT * FROM project_tasks
      WHERE project_id = ${projectId}
        AND worker_thread_id = ${workerThreadId}
      ORDER BY updated_at DESC
      LIMIT 1
    `.pipe(
      Effect.mapError(
        fail(projectId, "operation_failed", "Failed to query task for worker thread."),
      ),
    );
    const row = rows[0];
    if (row === undefined) return Option.none();
    return Option.some(yield* rowToTask(row));
  });

  const assertWorkerBelongsToProject = Effect.fn("ProjectTaskService.assertWorkerBelongsToProject")(
    function* (projectId: ProjectId, workerThreadId: ThreadId, taskId?: string) {
      const shell = yield* projections
        .getThreadShell(workerThreadId)
        .pipe(
          Effect.mapError(
            fail(
              projectId,
              "operation_failed",
              "Failed to verify worker thread ownership.",
              taskId,
            ),
          ),
        );
      if (
        shell === null ||
        shell.deletedAt !== null ||
        shell.projectId !== projectId ||
        shell.projectRole !== "worker"
      ) {
        return yield* new ProjectTaskError({
          projectId,
          ...(taskId === undefined ? {} : { taskId }),
          code: "operation_failed",
          message: `Thread '${workerThreadId}' is not an active worker of project '${projectId}'.`,
        });
      }
      return shell;
    },
  );

  const upsert: ProjectTaskService["Service"]["upsert"] = Effect.fn("ProjectTaskService.upsert")(
    function* (input) {
      yield* requireProject(input.projectId);
      if (input.workerThreadId !== undefined && input.workerThreadId !== null) {
        yield* assertWorkerBelongsToProject(input.projectId, input.workerThreadId, input.id);
      }
      const now = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
      const existingRows =
        input.id === undefined
          ? []
          : yield* sql<ProjectTaskSqlRow>`
              SELECT * FROM project_tasks
              WHERE project_id = ${input.projectId} AND id = ${input.id}
              LIMIT 1
            `.pipe(
              Effect.mapError(
                fail(input.projectId, "operation_failed", "Failed to load task.", input.id),
              ),
            );
      const existing = existingRows[0] ? yield* rowToTask(existingRows[0]) : null;
      const id = existing?.id ?? input.id ?? (yield* randomUuid);
      const next: ProjectTask = {
        id,
        projectId: input.projectId,
        title: input.title,
        objective: input.objective ?? existing?.objective ?? "",
        acceptance: input.acceptance ?? existing?.acceptance ?? "",
        role: input.role ?? existing?.role ?? "general",
        status: input.status ?? existing?.status ?? "planned",
        dependsOn: input.dependsOn ? [...input.dependsOn] : (existing?.dependsOn ?? []),
        ownedPaths: input.ownedPaths ? [...input.ownedPaths] : (existing?.ownedPaths ?? []),
        workerThreadId:
          input.workerThreadId !== undefined
            ? input.workerThreadId
            : (existing?.workerThreadId ?? null),
        repositories: input.repositories ? [...input.repositories] : (existing?.repositories ?? []),
        resultSummary:
          input.resultSummary !== undefined
            ? input.resultSummary
            : (existing?.resultSummary ?? null),
        humanSteered: input.humanSteered ?? existing?.humanSteered ?? false,
        revision: NonNegativeInt.make((existing?.revision ?? 0) + 1),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      const [dependsOnJson, ownedPathsJson, repositoriesJson] = yield* Effect.all([
        encodeStringArray(next.dependsOn),
        encodeStringArray(next.ownedPaths),
        encodeRepositories(next.repositories),
      ]).pipe(
        Effect.mapError(fail(input.projectId, "operation_failed", "Failed to encode task.", id)),
      );
      // Only update columns that were explicitly provided so concurrent updates (e.g. markHumanSteered / unbindWorker) are not clobbered.
      const hasObjective = input.objective !== undefined ? 1 : 0;
      const hasAcceptance = input.acceptance !== undefined ? 1 : 0;
      const hasRole = input.role !== undefined ? 1 : 0;
      const hasStatus = input.status !== undefined ? 1 : 0;
      const hasDependsOn = input.dependsOn !== undefined ? 1 : 0;
      const hasOwnedPaths = input.ownedPaths !== undefined ? 1 : 0;
      const hasWorkerThreadId = input.workerThreadId !== undefined ? 1 : 0;
      const hasRepositories = input.repositories !== undefined ? 1 : 0;
      const hasResultSummary = input.resultSummary !== undefined ? 1 : 0;
      const explicitHumanSteered =
        input.humanSteered === undefined ? null : input.humanSteered ? 1 : 0;
      yield* sql`
        INSERT INTO project_tasks (
          id, project_id, title, objective, acceptance, role, status,
          depends_on_json, owned_paths_json, worker_thread_id, repositories_json,
          result_summary, human_steered, revision, created_at, updated_at
        ) VALUES (
          ${next.id}, ${next.projectId}, ${next.title}, ${next.objective}, ${next.acceptance},
          ${next.role}, ${next.status}, ${dependsOnJson}, ${ownedPathsJson},
          ${next.workerThreadId}, ${repositoriesJson}, ${next.resultSummary},
          ${next.humanSteered ? 1 : 0}, ${next.revision}, ${next.createdAt}, ${next.updatedAt}
        )
        ON CONFLICT(project_id, id) DO UPDATE SET
          title = excluded.title,
          objective = CASE WHEN ${hasObjective} = 1 THEN excluded.objective ELSE project_tasks.objective END,
          acceptance = CASE WHEN ${hasAcceptance} = 1 THEN excluded.acceptance ELSE project_tasks.acceptance END,
          role = CASE WHEN ${hasRole} = 1 THEN excluded.role ELSE project_tasks.role END,
          status = CASE WHEN ${hasStatus} = 1 THEN excluded.status ELSE project_tasks.status END,
          depends_on_json = CASE WHEN ${hasDependsOn} = 1 THEN excluded.depends_on_json ELSE project_tasks.depends_on_json END,
          owned_paths_json = CASE WHEN ${hasOwnedPaths} = 1 THEN excluded.owned_paths_json ELSE project_tasks.owned_paths_json END,
          worker_thread_id = CASE WHEN ${hasWorkerThreadId} = 1 THEN excluded.worker_thread_id ELSE project_tasks.worker_thread_id END,
          repositories_json = CASE WHEN ${hasRepositories} = 1 THEN excluded.repositories_json ELSE project_tasks.repositories_json END,
          result_summary = CASE WHEN ${hasResultSummary} = 1 THEN excluded.result_summary ELSE project_tasks.result_summary END,
          human_steered = COALESCE(${explicitHumanSteered}, project_tasks.human_steered),
          revision = project_tasks.revision + 1,
          updated_at = excluded.updated_at
      `.pipe(
        Effect.mapError(fail(input.projectId, "operation_failed", "Failed to save task.", id)),
      );
      const savedRows = yield* sql<ProjectTaskSqlRow>`
        SELECT * FROM project_tasks
        WHERE project_id = ${input.projectId} AND id = ${id}
        LIMIT 1
      `.pipe(
        Effect.mapError(
          fail(input.projectId, "operation_failed", "Failed to reload saved task.", id),
        ),
      );
      return savedRows[0] ? yield* rowToTask(savedRows[0]) : next;
    },
  );

  const bindWorker: ProjectTaskService["Service"]["bindWorker"] = Effect.fn(
    "ProjectTaskService.bindWorker",
  )(function* (input) {
    const project = yield* requireProject(input.projectId);
    const workerShell = yield* assertWorkerBelongsToProject(
      input.projectId,
      input.workerThreadId,
      input.taskId,
    );
    const repoCwd = input.baseCwd ?? project.workspaceRoot;
    const baseCommit = yield* gitDriver
      .resolveCommit({ cwd: repoCwd, revision: input.baseRevision ?? "HEAD" })
      .pipe(
        Effect.map((resolved) => resolved.commitSha),
        Effect.orElseSucceed(() => null),
      );
    const effectiveBranch = input.branch ?? workerShell.branch ?? null;
    const repositories: Array<ProjectTaskRepositoryBaseline> = [
      {
        path: project.workspaceRoot,
        baseCommit,
        branch: effectiveBranch ? GitRefName.make(effectiveBranch) : null,
      },
    ];
    return yield* upsert({
      projectId: input.projectId,
      ...(input.taskId === undefined ? {} : { id: input.taskId }),
      title: input.title,
      objective: input.objective,
      ...(input.acceptance === undefined ? {} : { acceptance: input.acceptance }),
      role: input.role,
      status: input.status ?? "running",
      ...(input.ownedPaths === undefined ? {} : { ownedPaths: [...input.ownedPaths] }),
      workerThreadId: input.workerThreadId,
      repositories,
      humanSteered: false,
    });
  });

  const syncWorkerOutcome: ProjectTaskService["Service"]["syncWorkerOutcome"] = Effect.fn(
    "ProjectTaskService.syncWorkerOutcome",
  )(function* (input) {
    const existingOpt = yield* getByWorkerThreadId(input.projectId, input.workerThreadId).pipe(
      Effect.orElseSucceed(() => Option.none<ProjectTask>()),
    );
    if (Option.isNone(existingOpt)) return Option.none();
    const existing = existingOpt.value;
    // Never revive/clobber a task that a user manually reopened to planned or already closed/reviewed.
    if (existing.status !== "running" && existing.status !== "needs_input") {
      return Option.some(existing);
    }
    const nextBranch =
      input.branch !== undefined && input.branch !== null ? GitRefName.make(input.branch) : null;
    const nextRepos =
      nextBranch !== null && existing.repositories.length > 0
        ? existing.repositories.map((repo, index) =>
            index === 0 ? { ...repo, branch: nextBranch } : repo,
          )
        : existing.repositories;
    const nextSummary =
      input.resultSummary !== undefined ? input.resultSummary : existing.resultSummary;
    const unchanged =
      existing.status === input.status &&
      existing.resultSummary === nextSummary &&
      (nextBranch === null || existing.repositories[0]?.branch === nextBranch);
    if (unchanged) {
      return Option.some(existing);
    }
    const reposJson = yield* encodeRepositories(nextRepos).pipe(Effect.orElseSucceed(() => null));
    if (reposJson === null) return Option.none();
    const now = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    // Conditional atomic UPDATE scoped by project + worker + active status so stale reads never overwrite newer state.
    yield* sql`
      UPDATE project_tasks
      SET
        status = ${input.status},
        repositories_json = ${reposJson},
        result_summary = ${nextSummary},
        revision = revision + 1,
        updated_at = ${now}
      WHERE project_id = ${existing.projectId}
        AND id = ${existing.id}
        AND worker_thread_id = ${input.workerThreadId}
        AND status IN ('running', 'needs_input')
    `.pipe(Effect.ignore);
    return yield* getByWorkerThreadId(input.projectId, input.workerThreadId).pipe(
      Effect.orElseSucceed(() => Option.none<ProjectTask>()),
    );
  });

  const unbindWorker: ProjectTaskService["Service"]["unbindWorker"] = Effect.fn(
    "ProjectTaskService.unbindWorker",
  )(function* (projectId, workerThreadId) {
    const now = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    yield* sql`
      UPDATE project_tasks
      SET worker_thread_id = NULL,
          human_steered = 0,
          revision = revision + 1,
          updated_at = ${now}
      WHERE project_id = ${projectId}
        AND worker_thread_id = ${workerThreadId}
    `.pipe(
      Effect.mapError(
        fail(projectId, "operation_failed", "Failed to unbind worker thread from project tasks."),
      ),
    );
  });

  const markHumanSteered: ProjectTaskService["Service"]["markHumanSteered"] = Effect.fn(
    "ProjectTaskService.markHumanSteered",
  )(function* (projectId, workerThreadId) {
    const now = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    yield* sql`
      UPDATE project_tasks
      SET human_steered = 1,
          revision = revision + 1,
          updated_at = ${now}
      WHERE project_id = ${projectId}
        AND worker_thread_id = ${workerThreadId}
        AND status NOT IN ('done', 'cancelled')
    `.pipe(Effect.ignore);
  });

  const handBackToCoordinator: ProjectTaskService["Service"]["handBackToCoordinator"] = Effect.fn(
    "ProjectTaskService.handBackToCoordinator",
  )(function* (input) {
    const project = yield* requireProject(input.projectId);
    const taskOpt =
      input.taskId !== undefined
        ? yield* sql<ProjectTaskSqlRow>`
            SELECT * FROM project_tasks
            WHERE project_id = ${input.projectId} AND id = ${input.taskId}
            LIMIT 1
          `.pipe(
            Effect.mapError(
              fail(input.projectId, "operation_failed", "Failed to load task.", input.taskId),
            ),
            Effect.flatMap((rows) =>
              rows[0] ? rowToTask(rows[0]).pipe(Effect.asSome) : Effect.succeedNone,
            ),
          )
        : input.workerThreadId !== undefined
          ? yield* getByWorkerThreadId(input.projectId, input.workerThreadId)
          : Option.none<ProjectTask>();
    if (Option.isNone(taskOpt)) {
      return yield* new ProjectTaskError({
        projectId: input.projectId,
        ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
        code: "task_not_found",
        message: "Project task was not found.",
      });
    }
    const existing = taskOpt.value;
    if (existing.workerThreadId !== null) {
      yield* assertWorkerBelongsToProject(input.projectId, existing.workerThreadId, existing.id);
    }

    let notifiedCoordinator = false;
    const coordinatorThreadId = project.coordinatorThreadId ?? null;
    if (coordinatorThreadId !== null) {
      const coordShell = yield* projections
        .getThreadShell(coordinatorThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (coordShell !== null && coordShell.deletedAt === null && coordShell.archivedAt === null) {
        const workerShell =
          existing.workerThreadId !== null
            ? yield* projections
                .getThreadShell(existing.workerThreadId)
                .pipe(Effect.orElseSucceed(() => null))
            : null;
        const messageText = [
          `[Worker handed back to Coordinator] Task "${existing.title}" (${existing.status})`,
          workerShell?.branch ? `Branch: ${workerShell.branch}` : null,
          input.note ? `User note: ${input.note}` : null,
          "The user finished direct follow-up in this worker thread. Inspect its latest status (`t6_project_workers_status`) and integrate into your plan/summary.",
        ]
          .filter((line): line is string => line !== null)
          .join("\n");
        const commandId = CommandId.make(`project-task-handback:${yield* randomUuid}`);
        const messageId = MessageId.make(yield* randomUuid);
        notifiedCoordinator = yield* threads
          .dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId,
            threadId: coordinatorThreadId,
            messageId,
            text: messageText,
            attachments: [],
            dispatchMode:
              coordShell.activeRunId !== null
                ? { type: "queue_after_active" }
                : { type: "start_immediately" },
          })
          .pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
      }
    }

    // Keep humanSteered true when the coordinator could not be notified so the user can retry.
    const task = yield* upsert({
      projectId: input.projectId,
      id: existing.id,
      title: existing.title,
      ...(notifiedCoordinator ? { humanSteered: false } : {}),
      ...(input.note !== undefined ? { resultSummary: input.note } : {}),
    });

    return {
      projectId: input.projectId,
      task,
      notifiedCoordinator,
    } satisfies ProjectTaskHandBackResult;
  });

  const deleteTask: ProjectTaskService["Service"]["delete"] = Effect.fn(
    "ProjectTaskService.delete",
  )(function* (input) {
    yield* requireProject(input.projectId);
    yield* sql`
      DELETE FROM project_tasks
      WHERE project_id = ${input.projectId} AND id = ${input.taskId}
    `.pipe(
      Effect.mapError(
        fail(input.projectId, "operation_failed", "Failed to delete project task.", input.taskId),
      ),
    );
    return {
      projectId: input.projectId,
      taskId: input.taskId,
      deleted: true,
    } satisfies ProjectTaskDeleteResult;
  });

  const formatHandoffSummary: ProjectTaskService["Service"]["formatHandoffSummary"] = Effect.fn(
    "ProjectTaskService.formatHandoffSummary",
  )(function* (projectId) {
    return yield* readProjectTaskHandoffSummary(sql, projectId);
  });

  return ProjectTaskService.of({
    list,
    getByWorkerThreadId,
    upsert,
    bindWorker,
    syncWorkerOutcome,
    unbindWorker,
    markHumanSteered,
    handBackToCoordinator,
    delete: deleteTask,
    formatHandoffSummary,
  });
});

export const layer = Layer.effect(ProjectTaskService, make);
