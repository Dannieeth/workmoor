import {
  CommandId,
  EnvironmentId,
  GitRefName,
  IsoDateTime,
  MessageId,
  ProjectId,
  type RunId,
  ThreadId,
} from "@t6tools/contracts/baseSchemas";
import type { ModelSelection } from "@t6tools/contracts/modelSelection";
import {
  OrchestrationV2ShellThreadStatus,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
} from "@t6tools/contracts/orchestrationV2";
import {
  PROJECT_DEVICES_MAX,
  type Project,
  type ProjectDevice,
  ProjectWorkerTaskRole,
} from "@t6tools/contracts/project";
import {
  type DeviceConnectionStatus,
  type DeviceLink,
  type DeviceOutboxMessage,
  type ProjectDeviceAddInput,
  ProjectDeviceError,
  type ProjectDeviceRemoveInput,
  type ProjectDevicesSnapshot,
  type ProjectDeviceWorker,
} from "@t6tools/contracts/projectDevice";
import type { RuntimeMode } from "@t6tools/contracts/providerPolicy";
import * as KeyedLock from "@t6tools/shared/KeyedLock";
import { formatThreadLink } from "@t6tools/shared/threadLinks";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Hex from "effect/encoding/Hex";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as DeviceConnector from "./DeviceConnector.ts";
import * as deviceGit from "./deviceGit.ts";
import * as ProjectContextService from "./ProjectContextService.ts";
import * as ProjectLifecycleHookService from "./ProjectLifecycleHookService.ts";
import * as ProjectService from "./ProjectService.ts";

const DEFAULT_PROJECT_MAX_CONCURRENT_WORKERS = 4;

const RETRY_INITIAL_SECONDS = 2;
const RETRY_MAX_SECONDS = 60;
const REPORT_MAX_LENGTH = 12_000;
const READ_MAX_LENGTH = 12_000;

const ENDED_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

const failure = (code: ProjectDeviceError["code"], message: string, cause?: unknown) =>
  new ProjectDeviceError({ code, message, ...(cause === undefined ? {} : { cause }) });

const operationFailed = (message: string) => (cause: unknown) =>
  failure("operation_failed", message, cause);

const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max)}\n[cut: ${text.length - max} more characters]`;

const WorkerRow = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  projectId: ProjectId,
  deviceProjectId: ProjectId,
  coordinatorThreadId: ThreadId,
  title: Schema.String,
  role: Schema.NullOr(ProjectWorkerTaskRole),
  status: OrchestrationV2ShellThreadStatus,
  baseCommit: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(GitRefName),
  fetchedRef: Schema.NullOr(Schema.String),
  fetchedCommitSha: Schema.NullOr(Schema.String),
  fetchedRunId: Schema.NullOr(Schema.String),
  latestRunId: Schema.NullOr(Schema.String),
  fetchError: Schema.NullOr(Schema.String),
  reportedRunId: Schema.NullOr(Schema.String),
  reportedRequestId: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
type WorkerRow = typeof WorkerRow.Type;
const decodeWorkerRows = Schema.decodeUnknownEffect(Schema.Array(WorkerRow));

interface Connection {
  readonly link: DeviceLink;
  status: DeviceConnectionStatus;
  session: DeviceConnector.DeviceSession | null;
  readonly roots: Map<string, string>;
  fiber: Fiber.Fiber<unknown> | null;
}

export interface DeviceWorkerRequest {
  readonly coordinatorThreadId: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly task: string;
  readonly role?: ProjectWorkerTaskRole | undefined;
  readonly isolation?: "shared" | "worktree" | undefined;
  /** A ref in this computer's repository. Default: the coordinator's commit. */
  readonly baseBranch?: string | undefined;
  readonly modelSelection?: ModelSelection | undefined;
  readonly runtimeMode: RuntimeMode;
  readonly clientRequestId?: string | undefined;
}

export interface DeviceThreadReading {
  readonly threadId: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly status: string;
  readonly branch: string | null;
  readonly messages: ReadonlyArray<{
    readonly role: string;
    readonly text: string;
    readonly createdAt: string;
  }>;
}

/**
 * A project's other devices, for the device its coordinator is on. This server opens every
 * connection: a device answers on it and never needs a way back in here.
 */
export class ProjectDeviceService extends Context.Service<
  ProjectDeviceService,
  {
    readonly syncLinks: (links: ReadonlyArray<DeviceLink>) => Effect.Effect<number>;
    readonly read: (
      projectId: ProjectId,
    ) => Effect.Effect<ProjectDevicesSnapshot, ProjectDeviceError>;
    /** Every worker of the project on its other devices, as last heard. */
    readonly workers: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<ProjectDeviceWorker>, ProjectDeviceError>;
    readonly add: (
      input: ProjectDeviceAddInput,
    ) => Effect.Effect<ProjectDevicesSnapshot, ProjectDeviceError>;
    readonly remove: (
      input: ProjectDeviceRemoveInput,
    ) => Effect.Effect<ProjectDevicesSnapshot, ProjectDeviceError>;
    readonly launchWorker: (
      input: DeviceWorkerRequest,
    ) => Effect.Effect<
      { readonly worker: ProjectDeviceWorker; readonly modelSelection: ModelSelection },
      ProjectDeviceError
    >;
    readonly message: (input: {
      readonly fromThreadId: ThreadId;
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly text: string;
    }) => Effect.Effect<void, ProjectDeviceError>;
    readonly readThread: (input: {
      readonly projectId: ProjectId;
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly limit: number;
    }) => Effect.Effect<DeviceThreadReading, ProjectDeviceError>;
    readonly stopWorker: (input: {
      readonly projectId: ProjectId;
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
    }) => Effect.Effect<void, ProjectDeviceError>;
  }
>()("t6/project/ProjectDeviceService") {}

const workerPrompt = (input: {
  readonly homeLabel: string;
  readonly title: string;
  readonly isolated: boolean;
  readonly context: string;
  readonly task: string;
}) =>
  [
    // First, because a thread's title and preview are read from the start.
    input.task,
    `<device_worker>
You are a worker for a project coordinator on another device, ${input.homeLabel}. You work on this device, with its files and tools. Nothing on ${input.homeLabel} is reachable from here.
${
  input.isolated
    ? "- Code: you have your own Git branch. Commit your work before you finish: the coordinator receives this branch's commits and nothing else. Do not push it."
    : "- Code: you work in this device's project folder, which may differ from the coordinator's. Do not change files unless the task says so."
}
- Result: your last message goes to the coordinator by itself. Say what you did, how you checked it, and what is left.
- Before that, use t6_project_device_message without a threadId to tell the coordinator something it needs now, or to ask it. Its answer arrives here as a message, so end your turn if you cannot go on without it.
</device_worker>`,
    ...(input.context === "" ? [] : [input.context]),
  ].join("\n\n");

const lastAnswer = (projection: OrchestrationV2ThreadProjection, runId: RunId | null) => {
  const answers = projection.messages.filter(
    (message) => message.role === "assistant" && message.text.trim() !== "",
  );
  return (answers.findLast((message) => message.runId === runId) ?? answers.at(-1))?.text ?? "";
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const projects = yield* ProjectService.ProjectService;
  const projectContext = yield* ProjectContextService.ProjectContextService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const connector = yield* DeviceConnector.DeviceConnector;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const layerScope = yield* Scope.Scope;
  const homeId = yield* environment.getEnvironmentId;

  const connections = new Map<EnvironmentId, Connection>();
  const linkChanges = yield* Semaphore.make(1);
  const projectChanges = yield* Semaphore.make(1);
  const workerLocks = yield* KeyedLock.make<string>();
  const projectLaunchLocks = yield* KeyedLock.make<ProjectId>();
  /** Launches sent and not answered yet: their threads can be missing on the device. */
  const launching = new Set<string>();

  const now = DateTime.now.pipe(Effect.map((time) => IsoDateTime.make(DateTime.formatIso(time))));

  const selectWorkers = (where: Statement.Fragment) =>
    sql`
      SELECT environment_id AS "environmentId", thread_id AS "threadId",
        project_id AS "projectId", device_project_id AS "deviceProjectId",
        coordinator_thread_id AS "coordinatorThreadId", title, role, status,
        base_commit AS "baseCommit", branch, fetched_ref AS "fetchedRef",
        fetched_commit_sha AS "fetchedCommitSha", fetched_run_id AS "fetchedRunId",
        latest_run_id AS "latestRunId", fetch_error AS "fetchError",
        reported_run_id AS "reportedRunId", reported_request_id AS "reportedRequestId",
        created_at AS "createdAt", updated_at AS "updatedAt"
      FROM project_device_workers
      WHERE ${where}
      ORDER BY created_at DESC, thread_id
    `.pipe(
      Effect.flatMap(decodeWorkerRows),
      Effect.mapError(operationFailed("The workers on other devices could not be read.")),
    );

  const findWorker = (environmentId: EnvironmentId, threadId: ThreadId) =>
    selectWorkers(sql`environment_id = ${environmentId} AND thread_id = ${threadId}`).pipe(
      Effect.map((rows) => rows[0] ?? null),
    );

  const saveWorker = (row: WorkerRow) =>
    sql`
      INSERT INTO project_device_workers (
        environment_id, thread_id, project_id, device_project_id, coordinator_thread_id, title,
        role, status, base_commit, branch, fetched_ref, fetched_commit_sha, fetched_run_id,
        latest_run_id, fetch_error, reported_run_id, reported_request_id, created_at, updated_at
      ) VALUES (
        ${row.environmentId}, ${row.threadId}, ${row.projectId}, ${row.deviceProjectId},
        ${row.coordinatorThreadId}, ${row.title}, ${row.role}, ${row.status}, ${row.baseCommit},
        ${row.branch}, ${row.fetchedRef}, ${row.fetchedCommitSha}, ${row.fetchedRunId},
        ${row.latestRunId}, ${row.fetchError}, ${row.reportedRunId}, ${row.reportedRequestId},
        ${row.createdAt}, ${row.updatedAt}
      )
      ON CONFLICT (environment_id, thread_id) DO UPDATE SET
        title = excluded.title, status = excluded.status, branch = excluded.branch,
        fetched_ref = excluded.fetched_ref, fetched_commit_sha = excluded.fetched_commit_sha,
        fetched_run_id = excluded.fetched_run_id, latest_run_id = excluded.latest_run_id,
        fetch_error = excluded.fetch_error, reported_run_id = excluded.reported_run_id,
        reported_request_id = excluded.reported_request_id, updated_at = excluded.updated_at
    `.pipe(
      Effect.asVoid,
      Effect.mapError(operationFailed("The worker on another device could not be saved.")),
    );

  const labelOf = (environmentId: EnvironmentId) =>
    connections.get(environmentId)?.link.label ?? null;

  const presentWorker = (row: WorkerRow, label: string): ProjectDeviceWorker => ({
    threadId: row.threadId,
    environmentId: row.environmentId,
    deviceLabel: label,
    projectId: row.projectId,
    coordinatorThreadId: row.coordinatorThreadId,
    title: row.title,
    role: row.role,
    status: row.status,
    branch: row.branch,
    fetchedRef: row.fetchedRef,
    fetchedCommitSha: row.fetchedCommitSha,
    fetchedRunId: row.fetchedRunId,
    latestRunId: row.latestRunId,
    fetchError: row.fetchError,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });

  const requireProject = Effect.fn("ProjectDeviceService.requireProject")(function* (
    projectId: ProjectId,
  ) {
    const project = yield* projects
      .getById(projectId)
      .pipe(Effect.mapError(operationFailed("The project could not be read.")));
    if (Option.isNone(project) || project.value.deletedAt !== null) {
      return yield* failure("project_not_found", `Project ${projectId} was not found.`);
    }
    return project.value;
  });

  const requireDevice = (project: Project, environmentId: EnvironmentId) => {
    const device = project.devices?.find((entry) => entry.environmentId === environmentId);
    return device === undefined
      ? Effect.fail(
          failure(
            "device_not_found",
            `"${project.title}" has no device ${environmentId}. Call t6_project_devices for its devices.`,
          ),
        )
      : Effect.succeed(device);
  };

  const requireSession = (environmentId: EnvironmentId, label: string) => {
    const connection = connections.get(environmentId);
    if (connection?.status === "outdated") {
      return Effect.fail(
        failure(
          "device_outdated",
          `Update Workmoor on ${label}: its version cannot share a project.`,
        ),
      );
    }
    return connection === undefined || connection.session === null
      ? Effect.fail(
          failure(
            "device_unreachable",
            `${label} is not connected. Check it in Settings → Environments, in the desktop app.`,
          ),
        )
      : Effect.succeed({ connection, session: connection.session });
  };

  /** The worker's coordinator, or the one that replaced it. Null when nobody is left to tell. */
  const resolveCoordinator = Effect.fn("ProjectDeviceService.resolveCoordinator")(function* (
    projectId: ProjectId,
    threadId: ThreadId | null,
  ) {
    const live = (id: ThreadId | null) =>
      id === null
        ? Effect.succeed(null)
        : threads.getThreadShell(id).pipe(
            Effect.map((thread) =>
              thread !== null && thread.deletedAt === null && thread.archivedAt === null
                ? thread
                : null,
            ),
            Effect.mapError(operationFailed("The coordinator could not be read.")),
          );
    const own = yield* live(threadId);
    if (own !== null) return own;
    const project = yield* projects
      .getById(projectId)
      .pipe(Effect.mapError(operationFailed("The project could not be read.")));
    return Option.isNone(project) || project.value.deletedAt !== null
      ? null
      : yield* live(project.value.coordinatorThreadId ?? null);
  });

  /** `key` names what is told, so telling it again after a crash changes nothing. */
  const tellCoordinator = Effect.fn("ProjectDeviceService.tellCoordinator")(function* (input: {
    readonly coordinator: OrchestrationV2ThreadShell;
    readonly key: string;
    readonly from: {
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly title: string;
    };
    readonly text: string;
    readonly summary: string;
    readonly outcome: "completed" | "failed" | "cancelled" | "unknown";
  }) {
    yield* threads
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:device:${input.key}`),
        messageId: MessageId.make(`message:device:${input.key}`),
        threadId: input.coordinator.id,
        text: input.text,
        notification: {
          source: { kind: "system", launchedThreadId: input.from.threadId },
          threads: [input.from],
          outcome: input.outcome,
          summary: input.summary,
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(Effect.mapError(operationFailed("The coordinator could not be told.")));
  });

  const fetchWork = Effect.fn("ProjectDeviceService.fetchWork")(function* (
    connection: Connection,
    row: WorkerRow,
    branch: string | null,
  ) {
    if (row.baseCommit === null || branch === null) {
      return { fetchedRef: null, fetchedCommitSha: null, fetchError: null };
    }
    const devicePath = connection.roots.get(row.deviceProjectId);
    const project = yield* requireProject(row.projectId);
    if (devicePath === undefined) {
      return {
        fetchedRef: null,
        fetchedCommitSha: null,
        fetchError: `The project is gone from ${connection.link.label}.`,
      };
    }
    return yield* deviceGit
      .fetchBranch(git, {
        link: connection.link,
        cwd: project.workspaceRoot,
        devicePath,
        branch,
      })
      .pipe(
        Effect.flatMap((ref) =>
          Effect.gen(function* () {
            const hasCommits = yield* git
              .execute({
                operation: "ProjectDeviceService.fetchWork",
                cwd: project.workspaceRoot,
                args: ["rev-list", "--count", `${row.baseCommit}..${ref}`],
              })
              .pipe(
                Effect.map(({ stdout }) => stdout.trim() !== "0"),
                Effect.orElseSucceed(() => true),
              );
            if (!hasCommits) {
              return { fetchedRef: null, fetchedCommitSha: null, fetchError: null };
            }
            const shaOut = yield* git
              .execute({
                operation: "ProjectDeviceService.fetchWork.revParse",
                cwd: project.workspaceRoot,
                args: ["rev-parse", "--verify", ref],
              })
              .pipe(Effect.map(({ stdout }) => stdout.trim()));
            if (shaOut === "") {
              return {
                fetchedRef: null,
                fetchedCommitSha: null,
                fetchError: `Fetched ref '${ref}' could not be resolved to a commit SHA.`,
              };
            }
            return { fetchedRef: ref, fetchedCommitSha: shaOut, fetchError: null };
          }),
        ),
        // Never keep a stale fetchedRef/SHA after a failed fetch (P1-1).
        Effect.catch((error) =>
          Effect.succeed({
            fetchedRef: null,
            fetchedCommitSha: null,
            fetchError: error.message,
          }),
        ),
      );
  });

  const reportWorker = Effect.fn("ProjectDeviceService.reportWorker")(function* (
    connection: Connection,
    session: DeviceConnector.DeviceSession,
    shell: OrchestrationV2ThreadShell,
  ) {
    const { environmentId, label } = connection.link;
    const row = yield* findWorker(environmentId, shell.id);
    if (row === null) return;
    const from = { environmentId, threadId: shell.id, title: shell.title };
    const name = `${formatThreadLink({ environmentId, threadId: shell.id }, shell.title)} on ${label}`;
    const address = `environmentId ${environmentId}, threadId ${shell.id}`;
    const latestRunId = shell.latestRunId ?? row.latestRunId;
    let next: WorkerRow = {
      ...row,
      title: shell.title,
      status: shell.status,
      branch: shell.branch,
      latestRunId,
      // If a newer run is active, invalidate stale fetched markers from earlier runs (P1-1).
      ...(shell.activeRunId !== null && shell.activeRunId !== row.fetchedRunId
        ? { fetchedCommitSha: null, fetchedRunId: null }
        : {}),
    };

    const request = shell.pendingRuntimeRequest;
    if (
      request !== null &&
      request.blocking !== false &&
      request.id !== row.reportedRequestId &&
      shell.activeRunId !== null
    ) {
      const coordinator = yield* resolveCoordinator(row.projectId, row.coordinatorThreadId);
      if (coordinator !== null) {
        yield* tellCoordinator({
          coordinator,
          key: `${environmentId}:${shell.id}:request:${request.id}`,
          from,
          text: `The worker ${name} waits for the user: it asked a question or needs an approval. Tell the user to open that thread and answer there. You cannot answer it.`,
          summary: `Worker on ${label} needs an answer`,
          outcome: "unknown",
        });
      }
      next = { ...next, reportedRequestId: request.id };
    }

    const ended =
      shell.activeRunId === null &&
      shell.latestRunId !== null &&
      ENDED_STATUSES.has(shell.status) &&
      (shell.pendingBackgroundTasks ?? []).length === 0;
    const needsFetchOrReport =
      ended && (shell.latestRunId !== row.reportedRunId || row.fetchError !== null);
    if (needsFetchOrReport && shell.latestRunId !== null) {
      const work = yield* fetchWork(connection, row, shell.branch);
      const answer = lastAnswer(yield* session.readThread(shell.id), shell.latestRunId);
      const coordinator = yield* resolveCoordinator(row.projectId, row.coordinatorThreadId);
      if (coordinator !== null) {
        const keySuffix = work.fetchError === null ? "" : ":fetch-error";
        yield* tellCoordinator({
          coordinator,
          key: `${environmentId}:${shell.id}:run:${shell.latestRunId}${keySuffix}`,
          from,
          text: [
            `The worker ${name} ended: ${shell.status}. (${address})`,
            ...(row.baseCommit === null || work.fetchError !== null
              ? []
              : [
                  work.fetchedRef === null
                    ? `It has committed nothing. Uncommitted changes stayed on ${label}.`
                    : `Its commits are in this repository at ${work.fetchedRef}. Compare or merge that ref. Uncommitted changes stayed on ${label}.`,
                ]),
            ...(work.fetchError === null ? [] : [`Its commits did not arrive: ${work.fetchError}`]),
            answer === ""
              ? "It left no message."
              : `Its last message:\n\n${clip(answer, REPORT_MAX_LENGTH)}`,
          ].join("\n"),
          summary: `Worker on ${label} ${shell.status}`,
          outcome:
            shell.status === "completed"
              ? "completed"
              : shell.status === "failed"
                ? "failed"
                : "cancelled",
        });
      }
      // Only mark reportedRunId & fetchedRunId when fetch succeeded; on fetch failure, allow retry (P1-1).
      next = {
        ...next,
        fetchedRef: work.fetchedRef,
        fetchedCommitSha: work.fetchedCommitSha,
        fetchedRunId: work.fetchError === null ? shell.latestRunId : null,
        fetchError: work.fetchError,
        reportedRunId: work.fetchError === null ? shell.latestRunId : row.reportedRunId,
      };
    }

    if (!Equal.equals(next, row)) yield* saveWorker({ ...next, updatedAt: yield* now });
  });

  const workerKey = (environmentId: EnvironmentId, threadId: ThreadId) =>
    `${environmentId}:${threadId}`;

  /** A device removed while it was offline still names this home, and no other project could use it. */
  const releaseRemoved = Effect.fn("ProjectDeviceService.releaseRemoved")(
    function* (
      session: DeviceConnector.DeviceSession,
      environmentId: EnvironmentId,
      deviceProjects: ReadonlyArray<Pick<Project, "id" | "deviceHome">>,
    ) {
      const claimed = deviceProjects.filter(
        (project) => project.deviceHome?.environmentId === homeId,
      );
      if (claimed.length === 0) return;
      const { projects: own } = yield* projects.snapshot;
      yield* Effect.forEach(
        claimed.filter(
          (copy) =>
            !own.some((project) =>
              project.devices?.some(
                (device) => device.environmentId === environmentId && device.projectId === copy.id,
              ),
            ),
        ),
        (copy) => session.setProjectHome({ projectId: copy.id, home: null, expected: homeId }),
        { discard: true },
      );
    },
    projectChanges.withPermits(1),
    Effect.catch((error) =>
      Effect.logWarning("a removed device still lists its home", { error: error.message }),
    ),
  );

  /** Holds one connection's work. Only ever ends by failing. */
  const runSession = Effect.fn("ProjectDeviceService.runSession")(function* (
    connection: Connection,
    session: DeviceConnector.DeviceSession,
  ) {
    const { environmentId, label } = connection.link;

    // Git and the coordinator's thread can be slow, and the stream must keep moving meanwhile.
    const follow = (shell: OrchestrationV2ThreadShell) =>
      workerLocks
        .withLock(
          workerKey(environmentId, shell.id),
          reportWorker(connection, session, shell).pipe(
            Effect.catch((error) =>
              Effect.logWarning("could not follow a worker on another device", {
                device: label,
                threadId: shell.id,
                error: error.message,
              }),
            ),
          ),
        )
        .pipe(Effect.forkScoped, Effect.asVoid);

    const followSnapshot = Effect.fn("ProjectDeviceService.followSnapshot")(function* (
      shells: ReadonlyArray<OrchestrationV2ThreadShell>,
    ) {
      const byId = new Map(shells.map((shell) => [shell.id, shell]));
      for (const row of yield* selectWorkers(sql`environment_id = ${environmentId}`)) {
        const shell = byId.get(row.threadId);
        if (shell !== undefined) {
          yield* follow(shell);
        } else if (
          !ENDED_STATUSES.has(row.status) &&
          !launching.has(workerKey(environmentId, row.threadId))
        ) {
          // Archived, deleted, or never started because the launch did not arrive.
          yield* saveWorker({ ...row, status: "interrupted", updatedAt: yield* now });
        }
      }
    });

    const shells = session.shell.pipe(
      Stream.runForEach((item) => {
        switch (item.kind) {
          case "snapshot":
            // A marked snapshot only names repositories: other projects and all threads are left out.
            if (item.resolvedRepositoryIdentityRoots !== undefined) return Effect.void;
            connection.roots.clear();
            for (const project of item.snapshot.projects) {
              connection.roots.set(project.id, project.workspaceRoot);
            }
            return releaseRemoved(session, environmentId, item.snapshot.projects).pipe(
              Effect.andThen(followSnapshot(item.snapshot.threads)),
            );
          case "project.updated":
            connection.roots.set(item.project.id, item.project.workspaceRoot);
            return Effect.void;
          case "project.removed":
            connection.roots.delete(item.projectId);
            return Effect.void;
          case "thread.updated":
            return findWorker(environmentId, item.thread.id).pipe(
              Effect.flatMap((row) => (row === null ? Effect.void : follow(item.thread))),
            );
          default:
            return Effect.void;
        }
      }),
    );

    const receive = Effect.fn("ProjectDeviceService.receive")(function* (
      message: DeviceOutboxMessage,
    ) {
      const row = yield* findWorker(environmentId, message.fromThreadId);
      const shared = (yield* projects.snapshot.pipe(
        Effect.mapError(operationFailed("The projects could not be read.")),
      )).projects.find((project) =>
        project.devices?.some(
          (device) =>
            device.environmentId === environmentId && device.projectId === message.fromProjectId,
        ),
      );
      const coordinator =
        shared === undefined
          ? null
          : yield* resolveCoordinator(shared.id, row?.coordinatorThreadId ?? null);
      if (coordinator !== null) {
        const ref = { environmentId, threadId: message.fromThreadId };
        yield* tellCoordinator({
          coordinator,
          key: `${environmentId}:${message.id}`,
          from: { ...ref, title: message.fromTitle },
          text: `Message from ${formatThreadLink(ref, message.fromTitle)} on ${label}. To answer, call t6_project_device_message with environmentId ${environmentId}, threadId ${message.fromThreadId}.\n\n${message.text}`,
          summary: `Message from ${label}`,
          outcome: "unknown",
        });
      }
      yield* session.ackOutbox({ homeEnvironmentId: homeId, ids: [message.id] });
    });

    const outbox = session.outbox({ homeEnvironmentId: homeId }).pipe(
      Stream.runForEach((message) =>
        receive(message).pipe(
          // It stays on the device for the next connection. This one still serves its other workers.
          Effect.catch((error) =>
            Effect.logWarning("could not pass on a message from another device", {
              device: label,
              error: error.message,
            }),
          ),
        ),
      ),
    );

    yield* Effect.all([shells, outbox], { concurrency: "unbounded", discard: true });
    return yield* failure("device_unreachable", `${label} closed the connection.`);
  }, Effect.scoped);

  const keepConnected = Effect.fnUntraced(function* (connection: Connection) {
    let attempt = 0;
    while (true) {
      const error = yield* Effect.gen(function* () {
        const session = yield* connector.connect(connection.link);
        connection.session = session;
        connection.status = "connected";
        attempt = 0;
        return yield* runSession(connection, session);
      }).pipe(
        Effect.scoped,
        Effect.flip,
        Effect.ensuring(
          Effect.sync(() => {
            connection.session = null;
          }),
        ),
      );
      connection.status = error.code === "device_outdated" ? "outdated" : "connecting";
      if (attempt === 0) {
        yield* Effect.logInfo("lost a project device", {
          device: connection.link.label,
          error: error.message,
        });
      }
      const seconds = Math.min(RETRY_MAX_SECONDS, RETRY_INITIAL_SECONDS * 2 ** attempt);
      attempt = Math.min(attempt + 1, 10);
      yield* Effect.sleep(Duration.seconds(seconds));
    }
  });

  const syncLinks: ProjectDeviceService["Service"]["syncLinks"] = Effect.fn(
    "ProjectDeviceService.syncLinks",
  )(function* (links) {
    const wanted = new Map(
      links
        .filter((link) => link.environmentId !== homeId)
        .map((link) => [link.environmentId, link]),
    );
    for (const [environmentId, connection] of connections) {
      if (Equal.equals(wanted.get(environmentId), connection.link)) {
        wanted.delete(environmentId);
        continue;
      }
      connections.delete(environmentId);
      if (connection.fiber !== null) yield* Fiber.interrupt(connection.fiber);
    }
    for (const link of wanted.values()) {
      const connection: Connection = {
        link,
        status: "connecting",
        session: null,
        roots: new Map(),
        fiber: null,
      };
      connections.set(link.environmentId, connection);
      connection.fiber = yield* Effect.forkIn(keepConnected(connection), layerScope);
    }
    return connections.size;
  }, linkChanges.withPermits(1));

  const listWorkers = Effect.fn("ProjectDeviceService.listWorkers")(function* (project: Project) {
    const saved = new Map(
      (project.devices ?? []).map((device) => [device.environmentId, device.label]),
    );
    return (yield* selectWorkers(sql`project_id = ${project.id}`)).map((row) =>
      presentWorker(
        row,
        labelOf(row.environmentId) ?? saved.get(row.environmentId) ?? row.environmentId,
      ),
    );
  });

  const read: ProjectDeviceService["Service"]["read"] = Effect.fn("ProjectDeviceService.read")(
    function* (projectId) {
      const project = yield* requireProject(projectId);
      const devices = yield* Effect.forEach(
        project.devices ?? [],
        (device) => {
          const connection = connections.get(device.environmentId);
          const session = connection?.session ?? null;
          return (
            session === null
              ? Effect.succeed([])
              : session.providers.pipe(
                  Effect.timeout("5 seconds"),
                  Effect.orElseSucceed(() => []),
                )
          ).pipe(
            Effect.map((providers) => ({
              ...device,
              label: connection?.link.label ?? device.label,
              status: connection?.status ?? ("unlinked" as const),
              workspaceRoot: connection?.roots.get(device.projectId) ?? null,
              providers,
            })),
          );
        },
        { concurrency: "unbounded" },
      );
      const labels = new Map(devices.map((device) => [device.environmentId, device.label]));
      return {
        projectId,
        home: project.deviceHome ?? null,
        devices,
        available: [...connections.values()]
          .filter(({ link }) => !labels.has(link.environmentId))
          .map(({ link }) => ({ environmentId: link.environmentId, label: link.label })),
        workers: yield* listWorkers(project),
      };
    },
  );

  const saveDevices = Effect.fn("ProjectDeviceService.saveDevices")(function* (
    projectId: ProjectId,
    devices: ReadonlyArray<ProjectDevice>,
  ) {
    yield* projects
      .update({
        commandId: CommandId.make(`project-devices:${yield* random.uuidV4()}`),
        projectId,
        devices,
      })
      .pipe(Effect.mapError(operationFailed("The project's devices could not be saved.")));
  });

  const add: ProjectDeviceService["Service"]["add"] = Effect.fn("ProjectDeviceService.add")(
    function* (input) {
      const project = yield* requireProject(input.projectId);
      if (project.deviceHome != null) {
        return yield* failure(
          "invalid_request",
          `"${project.title}" is itself a copy of a project on ${project.deviceHome.label}. Add devices there.`,
        );
      }
      const devices = project.devices ?? [];
      if (devices.some((device) => device.environmentId === input.environmentId)) {
        return yield* failure("invalid_request", "The project already uses this device.");
      }
      if (devices.length >= PROJECT_DEVICES_MAX) {
        return yield* failure(
          "invalid_request",
          `A project can use at most ${PROJECT_DEVICES_MAX} other devices.`,
        );
      }
      const { connection, session } = yield* requireSession(input.environmentId, "The device");
      const { label } = yield* environment.getDescriptor;
      // The device agrees first: a device listed here that refuses every worker helps nobody.
      yield* session.setProjectHome({
        projectId: input.deviceProjectId,
        home: { environmentId: homeId, projectId: project.id, label },
      });
      yield* saveDevices(project.id, [
        ...devices,
        {
          environmentId: input.environmentId,
          projectId: input.deviceProjectId,
          label: connection.link.label,
        },
      ]).pipe(
        Effect.tapError(() =>
          session
            .setProjectHome({ projectId: input.deviceProjectId, home: null, expected: homeId })
            .pipe(Effect.ignore),
        ),
      );
      return yield* read(project.id);
    },
    projectChanges.withPermits(1),
  );

  const remove: ProjectDeviceService["Service"]["remove"] = Effect.fn(
    "ProjectDeviceService.remove",
  )(function* (input) {
    const project = yield* requireProject(input.projectId);
    const device = yield* requireDevice(project, input.environmentId);
    const session = connections.get(input.environmentId)?.session ?? null;
    const working = (yield* selectWorkers(
      sql`project_id = ${project.id} AND environment_id = ${input.environmentId}`,
    )).filter((row) => !ENDED_STATUSES.has(row.status) && row.status !== "idle");
    // An offline device cannot be asked to stop, and it may never come back.
    if (session !== null && working.length > 0) {
      return yield* failure(
        "invalid_request",
        `${working.length} worker(s) still run on ${device.label}. Stop them first.`,
      );
    }
    yield* saveDevices(
      project.id,
      (project.devices ?? []).filter((entry) => entry.environmentId !== input.environmentId),
    );
    if (session !== null) {
      yield* session
        .setProjectHome({ projectId: device.projectId, home: null, expected: homeId })
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("a removed device still lists its home", { error: error.message }),
          ),
        );
    }
    return yield* read(project.id);
  }, projectChanges.withPermits(1));

  const coordinatorReference = Effect.fn("ProjectDeviceService.coordinatorReference")(function* (
    thread: OrchestrationV2ThreadShell,
  ) {
    const { label } = yield* environment.getDescriptor;
    return {
      environmentId: homeId,
      environmentLabel: label,
      threadId: thread.id,
      title: thread.title,
    };
  });

  const requireThread = Effect.fn("ProjectDeviceService.requireThread")(function* (
    threadId: ThreadId,
  ) {
    const thread = yield* threads
      .getThreadShell(threadId)
      .pipe(Effect.mapError(operationFailed("The thread could not be read.")));
    if (thread === null || thread.deletedAt !== null) {
      return yield* failure("thread_not_found", `Thread ${threadId} was not found.`);
    }
    return thread;
  });

  const requestId = Effect.fn("ProjectDeviceService.requestId")(
    function* (threadId: ThreadId, clientRequestId: string | undefined) {
      if (clientRequestId === undefined) return yield* random.uuidV4();
      const bytes = new TextEncoder().encode(`${threadId}\0${clientRequestId}`);
      return Hex.encode(yield* digest.digest(Digest.sha256, bytes)).slice(0, 32);
    },
    Effect.mapError(operationFailed("The request could not be identified.")),
  );

  const launchWorker: ProjectDeviceService["Service"]["launchWorker"] = Effect.fn(
    "ProjectDeviceService.launchWorker",
  )(function* (input) {
    const coordinator = yield* requireThread(input.coordinatorThreadId);
    const project = yield* requireProject(coordinator.projectId);
    return yield* projectLaunchLocks.withLock(
      project.id,
      Effect.gen(function* () {
        const device = yield* requireDevice(project, input.environmentId);
        const { connection, session } = yield* requireSession(input.environmentId, device.label);
        const { label } = connection.link;
        const devicePath = connection.roots.get(device.projectId);
        if (devicePath === undefined) {
          return yield* failure("device_unreachable", `The project was not found on ${label}.`);
        }

        const id = yield* requestId(coordinator.id, input.clientRequestId);
        const threadId = ThreadId.make(`device-worker:${id}`);
        const key = workerKey(input.environmentId, threadId);
        const known = yield* findWorker(input.environmentId, threadId);

        // Unified dispatch policy with local OrchestratorMcpService (P1-3):
        // role profile, worktree isolation default (including research/review), concurrency cap,
        // Layer-2 tool gating propagation, and beforeWorkerDispatch lifecycle hooks.
        const requestedRole: ProjectWorkerTaskRole = input.role ?? "general";
        const roleProfile = project.worktreePolicy?.roleProfiles?.[requestedRole] ?? null;
        const modelSelection =
          input.modelSelection ?? project.workerDefaultModelSelection ?? coordinator.modelSelection;
        const explicitIsolation = input.isolation ?? roleProfile?.isolation ?? undefined;
        const effectiveIsolation: "shared" | "worktree" =
          explicitIsolation ?? project.worktreePolicy?.workerDefaultIsolation ?? "worktree";
        const isolated = effectiveIsolation === "worktree";
        const requireEnforcedToolGating =
          roleProfile?.requireEnforcedToolGating === true ||
          project.worktreePolicy?.requireEnforcedToolGating === true;

        if (known === null) {
          const maxWorkers =
            project.worktreePolicy?.maxConcurrentWorkers ?? DEFAULT_PROJECT_MAX_CONCURRENT_WORKERS;
          const activeRemoteWorkers = (yield* selectWorkers(
            sql`project_id = ${project.id}`,
          )).filter((row) => !ENDED_STATUSES.has(row.status) && row.status !== "idle");
          let activeLocalCount = 0;
          const projectionStoreOpt = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
          if (Option.isSome(projectionStoreOpt)) {
            const snapshot = yield* Effect.flatten(
              projectionStoreOpt.value.readShellSnapshot({ projectId: project.id }),
            ).pipe(
              Effect.mapError(
                operationFailed("Unable to verify project worker concurrency limit."),
              ),
            );
            activeLocalCount = snapshot.threads.filter(
              (candidate) =>
                candidate.deletedAt === null &&
                candidate.archivedAt === null &&
                candidate.projectRole === "worker" &&
                candidate.activeRunId !== null,
            ).length;
          }
          const activeTotal = activeLocalCount + activeRemoteWorkers.length;
          if (activeTotal >= maxWorkers) {
            return yield* failure(
              "invalid_request",
              `Project "${project.title}" already has ${activeTotal}/${maxWorkers} active workers (local + remote). Wait for a worker to finish or raise maxConcurrentWorkers in Project Settings.`,
            );
          }

          const hooksOpt = yield* Effect.serviceOption(
            ProjectLifecycleHookService.ProjectLifecycleHookService,
          );
          if (Option.isSome(hooksOpt)) {
            const hookResults = yield* hooksOpt.value
              .runForEvent({
                projectId: project.id,
                event: "beforeWorkerDispatch",
                cwd: coordinator.worktreePath ?? project.workspaceRoot,
                env: {
                  T6_WORKER_ROLE: requestedRole,
                  T6_WORKER_TARGET_DEVICE: input.environmentId,
                },
              })
              .pipe(Effect.orElseSucceed(() => []));
            const failedHook = hookResults.find((r) => r.executed && r.exitCode !== 0);
            if (failedHook !== undefined) {
              return yield* failure(
                "invalid_request",
                `Lifecycle hook '${failedHook.hookId}' (beforeWorkerDispatch) rejected dispatch (exit ${failedHook.exitCode ?? "timeout"}): ${failedHook.stderr.trim() || failedHook.stdout.trim() || "no output"}`,
              );
            }
          }
        }

        let baseCommit: typeof GitRefName.Type | null = null;
        if (isolated) {
          const cwd = coordinator.worktreePath ?? project.workspaceRoot;
          const { commitSha } = yield* git
            .resolveCommit({ cwd, revision: input.baseBranch ?? "HEAD" })
            .pipe(
              Effect.mapError((cause) =>
                failure(
                  "invalid_request",
                  `${input.baseBranch ?? "The coordinator's checkout"} has no commit to start from. For a project without Git, pass isolation "shared".`,
                  cause,
                ),
              ),
            );
          yield* deviceGit.pushCommit(git, {
            link: connection.link,
            cwd,
            devicePath,
            commit: commitSha,
          });
          baseCommit = GitRefName.make(commitSha);
        }

        const time = yield* now;
        const row: WorkerRow = known ?? {
          environmentId: input.environmentId,
          threadId,
          projectId: project.id,
          deviceProjectId: device.projectId,
          coordinatorThreadId: coordinator.id,
          title: input.title,
          role: requestedRole,
          status: "preparing",
          baseCommit,
          branch: null,
          fetchedRef: null,
          fetchedCommitSha: null,
          fetchedRunId: null,
          latestRunId: null,
          fetchError: null,
          reportedRunId: null,
          reportedRequestId: null,
          createdAt: time,
          updatedAt: time,
        };
        const reference = yield* coordinatorReference(coordinator);
        const taskWithRole =
          roleProfile?.instructions && roleProfile.instructions.trim() !== ""
            ? `${input.task}\n\nRole instructions:\n${roleProfile.instructions.trim()}`
            : input.task;
        launching.add(key);
        // Saved first: a worker that ends before the answer arrives must still be reported.
        const launched = yield* saveWorker(row).pipe(
          Effect.andThen(
            session.launchWorker({
              commandId: CommandId.make(`device-worker:launch:${id}`),
              messageId: MessageId.make(`message:device-worker:${id}`),
              threadId,
              projectId: device.projectId,
              coordinator: reference,
              title: input.title,
              task: workerPrompt({
                homeLabel: reference.environmentLabel,
                title: input.title,
                isolated,
                context: yield* projectContext.compilePromptBlock(project.id),
                task: taskWithRole,
              }),
              modelSelection,
              runtimeMode: input.runtimeMode,
              role: requestedRole,
              ...(requireEnforcedToolGating ? { requireEnforcedToolGating: true } : {}),
              baseCommit,
            }),
          ),
          Effect.tapError((error) =>
            // Without an answer it may have started, so the next snapshot decides.
            error.code === "device_unreachable" || known !== null
              ? Effect.void
              : sql`
                  DELETE FROM project_device_workers
                  WHERE environment_id = ${input.environmentId} AND thread_id = ${threadId}
                `.pipe(Effect.ignore),
          ),
          Effect.ensuring(Effect.sync(() => launching.delete(key))),
        );
        return {
          worker: presentWorker((yield* findWorker(input.environmentId, threadId)) ?? row, label),
          modelSelection: launched.modelSelection,
        };
      }),
    );
  });

  const message: ProjectDeviceService["Service"]["message"] = Effect.fn(
    "ProjectDeviceService.message",
  )(function* (input) {
    const sender = yield* requireThread(input.fromThreadId);
    const project = yield* requireProject(sender.projectId);
    const device = yield* requireDevice(project, input.environmentId);
    const { session } = yield* requireSession(input.environmentId, device.label);
    const id = yield* random.uuidV4();
    const from = yield* coordinatorReference(sender);
    yield* session.messageWorker({
      commandId: CommandId.make(`device-worker:message:${id}`),
      messageId: MessageId.make(`message:device-worker:${id}`),
      threadId: input.threadId,
      from,
      text: `Message from "${sender.title}" on ${from.environmentLabel}. To answer, call t6_project_device_message without a threadId.\n\n${input.text}`,
    });
  });

  const readThread: ProjectDeviceService["Service"]["readThread"] = Effect.fn(
    "ProjectDeviceService.readThread",
  )(function* (input) {
    const project = yield* requireProject(input.projectId);
    const device = yield* requireDevice(project, input.environmentId);
    const { session } = yield* requireSession(input.environmentId, device.label);
    const projection = yield* session.readThread(input.threadId);
    if (projection.thread.projectId !== device.projectId) {
      return yield* failure("thread_not_found", `Thread ${input.threadId} was not found.`);
    }
    return {
      threadId: projection.thread.id,
      environmentId: input.environmentId,
      title: projection.thread.title,
      status: projection.runs.at(-1)?.status ?? "idle",
      branch: projection.thread.branch,
      messages: projection.messages.slice(-input.limit).map((entry) => ({
        role: entry.role,
        text: clip(entry.text, READ_MAX_LENGTH),
        createdAt: DateTime.formatIso(entry.createdAt),
      })),
    };
  });

  const stopWorker: ProjectDeviceService["Service"]["stopWorker"] = Effect.fn(
    "ProjectDeviceService.stopWorker",
  )(function* (input) {
    const project = yield* requireProject(input.projectId);
    const device = yield* requireDevice(project, input.environmentId);
    const { session } = yield* requireSession(input.environmentId, device.label);
    yield* session.stopWorker({
      commandId: CommandId.make(`device-worker:stop:${yield* random.uuidV4()}`),
      threadId: input.threadId,
      homeEnvironmentId: homeId,
    });
  });

  return ProjectDeviceService.of({
    workers: Effect.fn("ProjectDeviceService.workers")(function* (projectId) {
      return yield* listWorkers(yield* requireProject(projectId));
    }),
    syncLinks,
    read,
    add,
    remove,
    launchWorker,
    message,
    readThread,
    stopWorker,
  });
});

export const layer = Layer.effect(ProjectDeviceService, make);
