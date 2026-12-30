import {
  CommandId,
  EnvironmentId,
  IsoDateTime,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t6tools/contracts/baseSchemas";
import { DEFAULT_MODEL_BY_PROVIDER } from "@t6tools/contracts/model";
import type { ModelSelection } from "@t6tools/contracts/modelSelection";
import type { OrchestrationV2AppThread } from "@t6tools/contracts/orchestrationV2";
import type { Project } from "@t6tools/contracts/project";
import {
  type DeviceOutboxAckInput,
  type DeviceOutboxMessage,
  type DeviceOutboxSubscribeInput,
  type DeviceWorkerLaunchInput,
  type DeviceWorkerLaunchResult,
  type DeviceWorkerMessageInput,
  type DeviceWorkerStopInput,
  ProjectDeviceError,
  type ProjectDeviceSetHomeInput,
  type ProjectDeviceSetHomeResult,
} from "@t6tools/contracts/projectDevice";
import {
  resolveProviderToolGatingCapability,
  satisfiesHardToolGating,
} from "@t6tools/contracts/providerToolGating";
import { resolveReportedProviderEnabled } from "@t6tools/contracts/settings";
import {
  normalizeSelectionOptions,
  automaticModelProviders,
  preferredAutomaticModelSelection,
} from "@t6tools/shared/model";
import { resolveProjectSettings } from "@t6tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t6tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectService from "./ProjectService.ts";

const failure = (code: ProjectDeviceError["code"], message: string, cause?: unknown) =>
  new ProjectDeviceError({ code, message, ...(cause === undefined ? {} : { cause }) });

const operationFailed = (message: string) => (cause: unknown) =>
  failure("operation_failed", message, cause);

interface OutboxRow {
  readonly id: string;
  readonly fromThreadId: string;
  readonly fromProjectId: string;
  readonly fromTitle: string;
  readonly text: string;
  readonly createdAt: string;
}

/** This server's part when a project's coordinator is on another of the user's devices. */
export class DeviceWorkerHost extends Context.Service<
  DeviceWorkerHost,
  {
    readonly setHome: (
      input: ProjectDeviceSetHomeInput,
    ) => Effect.Effect<ProjectDeviceSetHomeResult, ProjectDeviceError>;
    readonly launch: (
      input: DeviceWorkerLaunchInput,
    ) => Effect.Effect<DeviceWorkerLaunchResult, ProjectDeviceError>;
    readonly message: (input: DeviceWorkerMessageInput) => Effect.Effect<void, ProjectDeviceError>;
    readonly stop: (input: DeviceWorkerStopInput) => Effect.Effect<void, ProjectDeviceError>;
    /** Leaves a message for the coordinator. It waits here until the home device takes it. */
    readonly sendHome: (input: {
      readonly threadId: ThreadId;
      readonly text: string;
    }) => Effect.Effect<{ readonly homeLabel: string }, ProjectDeviceError>;
    readonly outbox: (
      input: DeviceOutboxSubscribeInput,
    ) => Stream.Stream<DeviceOutboxMessage, ProjectDeviceError>;
    readonly ackOutbox: (input: DeviceOutboxAckInput) => Effect.Effect<void, ProjectDeviceError>;
  }
>()("t6/project/DeviceWorkerHost") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const launches = yield* ThreadLaunchService.ThreadLaunchService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const random = yield* SecureRandom.SecureRandom;
  const outboxChanges = yield* PubSub.unbounded<string>();

  const requireProject = Effect.fn("DeviceWorkerHost.requireProject")(function* (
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

  /** A thread the home device may act on: one in a project that has it as its home. */
  const requireSharedThread = Effect.fn("DeviceWorkerHost.requireSharedThread")(function* (
    threadId: ThreadId,
    homeEnvironmentId: EnvironmentId,
  ) {
    const thread = yield* threads
      .getThreadShell(threadId)
      .pipe(Effect.mapError(operationFailed("The thread could not be read.")));
    const project =
      thread === null || thread.deletedAt !== null ? null : yield* requireProject(thread.projectId);
    if (thread === null || project?.deviceHome?.environmentId !== homeEnvironmentId) {
      return yield* failure("thread_not_found", `Thread ${threadId} was not found.`);
    }
    return thread;
  });

  const setHome: DeviceWorkerHost["Service"]["setHome"] = Effect.fn("DeviceWorkerHost.setHome")(
    function* (input) {
      const project = yield* requireProject(input.projectId);
      const result = {
        projectId: project.id,
        title: project.title,
        workspaceRoot: project.workspaceRoot,
      };
      const current = project.deviceHome ?? null;
      if (input.home === null) {
        // The project may have joined another home since, which this leave is not about.
        if (
          current === null ||
          (input.expected !== undefined && input.expected !== current.environmentId)
        ) {
          return result;
        }
      } else {
        if ((project.devices ?? []).length > 0) {
          return yield* failure(
            "invalid_request",
            `"${project.title}" already has devices of its own. Remove them first.`,
          );
        }
        if (
          current !== null &&
          (current.environmentId !== input.home.environmentId ||
            current.projectId !== input.home.projectId)
        ) {
          return yield* failure(
            "invalid_request",
            `"${project.title}" already belongs to a project on ${current.label}. Remove it there first.`,
          );
        }
      }
      yield* projects
        .update({
          commandId: CommandId.make(`project-device-home:${yield* random.uuidV4()}`),
          projectId: project.id,
          deviceHome: input.home,
        })
        .pipe(Effect.mapError(operationFailed("The project could not be updated.")));
      return result;
    },
  );

  const resolveModel = Effect.fn("DeviceWorkerHost.resolveModel")(function* (
    project: Project,
    requested: ModelSelection | undefined,
  ) {
    const resolved = yield* settings.getSettings.pipe(
      Effect.map((value) => resolveProjectSettings(value, project.id, project).settings),
      Effect.mapError(operationFailed("The settings could not be read.")),
    );
    const available = (yield* providers.getProviders).filter(
      (provider) =>
        provider.enabled &&
        provider.status === "ready" &&
        provider.installed &&
        provider.availability !== "unavailable" &&
        provider.auth.status !== "unauthenticated" &&
        resolveReportedProviderEnabled(resolved, project.id, provider),
    );
    const match = (selection: ModelSelection | null | undefined) => {
      if (!selection) return null;
      const provider = available.find((entry) => entry.instanceId === selection.instanceId);
      if (
        !provider ||
        (Object.hasOwn(DEFAULT_MODEL_BY_PROVIDER, selection.instanceId) &&
          String(provider.driver) !== selection.instanceId)
      )
        return null;
      const model = provider.models.find((entry) => entry.slug === selection.model);
      if (!model) return null;
      return normalizeSelectionOptions(selection, provider.driver, model.capabilities);
    };
    const candidates = automaticModelProviders(available, resolved, project.id);
    const selection =
      match(requested) ??
      match(project.workerDefaultModelSelection) ??
      match(
        resolveNewThreadModelSelection({
          defaultSelection:
            resolved.defaultModelSelection ?? preferredAutomaticModelSelection(candidates),
          fallbackSelection: resolved.fallbackModelSelection,
          providers: available,
          settings: resolved,
          projectId: project.id,
          now: DateTime.toEpochMillis(yield* DateTime.now),
        }).selection,
      );
    if (selection !== null) return selection;
    const first = candidates.find((provider) => provider.models.length > 0);
    const model = first?.models[0];
    if (first === undefined || model === undefined) {
      return yield* failure("invalid_request", "This device has no provider that is ready.");
    }
    return { instanceId: first.instanceId, model: model.slug };
  });

  const launch: DeviceWorkerHost["Service"]["launch"] = Effect.fn("DeviceWorkerHost.launch")(
    function* (input) {
      const project = yield* requireProject(input.projectId);
      if (project.deviceHome?.environmentId !== input.coordinator.environmentId) {
        return yield* failure(
          "invalid_request",
          `"${project.title}" is not shared with ${input.coordinator.environmentLabel}.`,
        );
      }
      const modelSelection = yield* resolveModel(project, input.modelSelection);
      const requireHardGating =
        input.requireEnforcedToolGating === true ||
        project.worktreePolicy?.requireEnforcedToolGating === true;
      if (requireHardGating) {
        const allProviders = yield* providers.getProviders.pipe(
          Effect.mapError(operationFailed("The providers could not be read.")),
        );
        const targetDriver =
          allProviders.find((entry) => entry.instanceId === modelSelection.instanceId)?.driver ??
          modelSelection.instanceId;
        if (!satisfiesHardToolGating(targetDriver)) {
          const cap = resolveProviderToolGatingCapability(targetDriver);
          return yield* failure(
            "invalid_request",
            `Project requires enforced Layer-2 tool gating, but remote provider '${targetDriver}' only supports '${cap.level}' (${cap.summary}). Pick an enforced provider such as claudeAgent or pi.`,
          );
        }
      }
      const workspaceStrategy =
        input.baseCommit === null
          ? { type: "root" as const }
          : {
              type: "worktree" as const,
              baseRef: input.baseCommit,
              startFromOrigin: false,
            };
      yield* launches
        .checkWorktreeBase({
          commandId: input.commandId,
          projectId: project.id,
          workspaceStrategy,
        })
        .pipe(Effect.mapError((cause) => failure("invalid_request", cause.message, cause)));
      const result = yield* launches
        .launch({
          commandId: input.commandId,
          threadId: input.threadId,
          projectId: project.id,
          title: input.title,
          titleRenamed: true,
          modelSelection,
          runtimeMode: input.runtimeMode,
          interactionMode: "default",
          workspaceStrategy,
          initialMessage: { messageId: input.messageId, text: input.task, attachments: [] },
          createdBy: "agent",
          creationSource: "mcp",
          projectRole: "worker",
          launchedFrom: {
            threadId: input.coordinator.threadId,
            environmentId: input.coordinator.environmentId,
            title: input.coordinator.title,
          },
        })
        .pipe(
          Effect.mapError((cause) =>
            failure("operation_failed", `The worker could not start: ${cause.message}`, cause),
          ),
        );
      const { thread, runs } = result.projection;
      return {
        threadId: thread.id,
        runId: runs.find((run) => run.userMessageId === input.messageId)?.id ?? null,
        modelSelection: thread.modelSelection,
      };
    },
  );

  const message: DeviceWorkerHost["Service"]["message"] = Effect.fn("DeviceWorkerHost.message")(
    function* (input) {
      const thread = yield* requireSharedThread(input.threadId, input.from.environmentId);
      yield* threads
        .sendToThread({
          projectId: thread.projectId,
          commandId: input.commandId,
          threadId: thread.id,
          messageId: input.messageId,
          text: input.text,
          attachments: [],
          mode: "auto",
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(
          Effect.mapError((cause) =>
            failure("operation_failed", `The message was not sent: ${cause.message}`, cause),
          ),
        );
    },
  );

  const readOrigin = (threadId: ThreadId) =>
    threads.getThreadRecords(threadId, []).pipe(
      Effect.map(
        ({ thread }): Pick<OrchestrationV2AppThread, "launchedFrom" | "projectRole"> => thread,
      ),
      Effect.mapError(operationFailed("The thread could not be read.")),
    );

  const stop: DeviceWorkerHost["Service"]["stop"] = Effect.fn("DeviceWorkerHost.stop")(
    function* (input) {
      const thread = yield* requireSharedThread(input.threadId, input.homeEnvironmentId);
      const { launchedFrom } = yield* readOrigin(thread.id);
      if (launchedFrom?.environmentId !== input.homeEnvironmentId) {
        return yield* failure(
          "invalid_request",
          "Only a worker the coordinator started can be stopped from its device.",
        );
      }
      yield* threads
        .interruptThread({
          projectId: thread.projectId,
          commandId: input.commandId,
          threadId: thread.id,
          stoppedBy: launchedFrom,
        })
        .pipe(
          Effect.mapError((cause) =>
            failure("operation_failed", `The worker was not stopped: ${cause.message}`, cause),
          ),
        );
    },
  );

  const sendHome: DeviceWorkerHost["Service"]["sendHome"] = Effect.fn("DeviceWorkerHost.sendHome")(
    function* (input) {
      const thread = yield* threads
        .getThreadShell(input.threadId)
        .pipe(Effect.mapError(operationFailed("The thread could not be read.")));
      const home =
        thread === null ? null : ((yield* requireProject(thread.projectId)).deviceHome ?? null);
      if (thread === null || home === null) {
        return yield* failure(
          "invalid_request",
          "This project has no coordinator on another device.",
        );
      }
      yield* sql`
        INSERT INTO project_device_outbox
          (id, home_environment_id, from_thread_id, from_project_id, from_title, text, created_at)
        VALUES (
          ${`device-message:${yield* random.uuidV4()}`}, ${home.environmentId}, ${thread.id},
          ${thread.projectId}, ${thread.title}, ${input.text},
          ${DateTime.formatIso(yield* DateTime.now)}
        )
      `.pipe(Effect.mapError(operationFailed("The message could not be saved.")));
      yield* PubSub.publish(outboxChanges, home.environmentId);
      return { homeLabel: home.label };
    },
  );

  const readOutbox = (homeEnvironmentId: EnvironmentId) =>
    sql<OutboxRow>`
      SELECT id, from_thread_id AS "fromThreadId", from_project_id AS "fromProjectId",
        from_title AS "fromTitle", text, created_at AS "createdAt"
      FROM project_device_outbox
      WHERE home_environment_id = ${homeEnvironmentId}
      ORDER BY created_at, id
    `.pipe(
      Effect.map((rows) =>
        rows.map((row) => ({
          id: MessageId.make(row.id),
          fromThreadId: ThreadId.make(row.fromThreadId),
          fromProjectId: ProjectId.make(row.fromProjectId),
          fromTitle: row.fromTitle,
          text: row.text,
          createdAt: IsoDateTime.make(row.createdAt),
        })),
      ),
      Effect.mapError(operationFailed("The messages could not be read.")),
    );

  const outbox: DeviceWorkerHost["Service"]["outbox"] = ({ homeEnvironmentId }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Before the first read, so a message saved in between is not missed.
        const changes = yield* PubSub.subscribe(outboxChanges);
        const sent = new Set<string>();
        const unsent = readOutbox(homeEnvironmentId).pipe(
          Effect.map((messages) => {
            const next = messages.filter(({ id }) => !sent.has(id));
            for (const { id } of next) sent.add(id);
            return next;
          }),
        );
        return Stream.concat(
          Stream.succeed(homeEnvironmentId as string),
          Stream.fromSubscription(changes),
        ).pipe(
          Stream.filter((home) => home === homeEnvironmentId),
          Stream.mapEffect(() => unsent),
          Stream.flatMap(Stream.fromIterable),
        );
      }),
    );

  const ackOutbox: DeviceWorkerHost["Service"]["ackOutbox"] = Effect.fn(
    "DeviceWorkerHost.ackOutbox",
  )(function* (input) {
    if (input.ids.length === 0) return;
    yield* sql`
      DELETE FROM project_device_outbox
      WHERE home_environment_id = ${input.homeEnvironmentId} AND ${sql.in("id", input.ids)}
    `.pipe(Effect.mapError(operationFailed("The messages could not be cleared.")));
  });

  return DeviceWorkerHost.of({ setHome, launch, message, stop, sendHome, outbox, ackOutbox });
});

export const layer = Layer.effect(DeviceWorkerHost, make);
