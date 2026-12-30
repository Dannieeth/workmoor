import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t6tools/contracts/baseSchemas";
import type { DeviceLink } from "@t6tools/contracts/projectDevice";
import { ProviderDriverKind } from "@t6tools/contracts/providerInstance";
import type { ServerProvider } from "@t6tools/contracts/server";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import {
  makeThread,
  TEST_MODEL_SELECTION,
  TEST_PROVIDER_INSTANCE_ID,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as DeviceConnector from "./DeviceConnector.ts";
import * as DeviceWorkerHost from "./DeviceWorkerHost.ts";
import * as ProjectContextService from "./ProjectContextService.ts";
import * as ProjectDeviceService from "./ProjectDeviceService.ts";
import * as ProjectService from "./ProjectService.ts";

const homeId = EnvironmentId.make("home");
const deviceId = EnvironmentId.make("device");
const homeProjectId = ProjectId.make("shop");
const copyId = ProjectId.make("shop-on-device");
const coordinatorId = ThreadId.make("coordinator");
const workerId = ThreadId.make("worker");

/** One machine: its own database and services, with one project and one thread in it. */
const makeMachine = Effect.fn("makeMachine")(function* (
  environmentId: EnvironmentId,
  projectId: ProjectId,
  threadId: ThreadId,
) {
  const codexProvider: ServerProvider = {
    instanceId: TEST_PROVIDER_INSTANCE_ID,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "test",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-07-01T00:00:00.000Z",
    models: [
      {
        slug: TEST_MODEL_SELECTION.model,
        name: TEST_MODEL_SELECTION.model,
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "reasoningEffort",
              label: "Effort",
              type: "select",
              options: [{ id: "xhigh", label: "Extra high" }],
            },
          ],
        },
      },
    ],
    slashCommands: [],
    skills: [],
  };
  const layerMachine = Layer.mergeAll(DeviceWorkerHost.layer, ProjectContextService.layer).pipe(
    Layer.provideMerge(
      McpToolkitSupport.makeMcpTestBaseLayer({
        prefix: `t6-${environmentId}-`,
        providerRegistry: ProviderRegistryMock.layer([codexProvider]),
        adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([
          McpToolkitSupport.makeScriptedProviderAdapter({
            instanceId: TEST_PROVIDER_INSTANCE_ID,
            driver: ProviderDriverKind.make("codex"),
            model: TEST_MODEL_SELECTION.model,
            cwd: "/work",
            capabilities: CodexProviderCapabilities,
            turns: [],
          }),
        ]),
        environmentDescriptor: {
          environmentId,
          label: environmentId,
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0",
          capabilities: { repositoryIdentity: false, projectDevices: true },
        },
      }),
    ),
  );
  const services = yield* Layer.build(Layer.fresh(layerMachine));
  const at = "2026-07-01T00:00:00.000Z";
  yield* Context.get(services, ProjectStore.ProjectStoreV2).apply({
    sequence: 1,
    eventId: EventId.make(`seed:${projectId}`),
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: at,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: projectId,
      workspaceRoot: `/work/${projectId}`,
      defaultModelSelection: null,
      ...(environmentId === homeId
        ? {
            workerRoleModelSelections: { review: TEST_MODEL_SELECTION },
            workerDefaultModelSelection: {
              ...TEST_MODEL_SELECTION,
              options: [{ id: "reasoningEffort", value: "xhigh" }],
            },
            worktreePolicy: {
              workerDefaultIsolation: "shared" as const,
              includePatterns: [],
              maxConcurrentWorkers: 4,
              roleProfiles: { review: { instructions: "Review carefully" } },
            },
          }
        : {}),
      coordinatorThreadId: threadId,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });
  const now = yield* DateTime.now;
  yield* Context.get(services, EventSink.EventSinkV2).write({
    events: [threadCreatedEvent(`seed:${threadId}`, makeThread(threadId, now, { projectId }), now)],
  });
  return services;
});

const link = (port: number): DeviceLink => ({
  environmentId: deviceId,
  label: "Device",
  httpBaseUrl: `http://127.0.0.1:${port}`,
  bearerToken: "token",
  ssh: { address: "device", args: [] },
});

it.effect("a device's message reaches the coordinator once, however the connection drops", () =>
  Effect.gen(function* () {
    const homeMachine = yield* makeMachine(homeId, homeProjectId, coordinatorId);
    const device = yield* makeMachine(deviceId, copyId, workerId);
    const host = Context.get(device, DeviceWorkerHost.DeviceWorkerHost);
    const deviceProjects = Context.get(device, ProjectService.ProjectService);
    const homeOfCopy = deviceProjects
      .getById(copyId)
      .pipe(Effect.map((copy) => Option.getOrThrow(copy).deviceHome ?? null));

    const opened = yield* Deferred.make<void>();
    const droppedBeforeClear = yield* Deferred.make<void>();
    const cleared = yield* Deferred.make<void>();
    const released = yield* Deferred.make<void>();
    const devices = Context.get(
      yield* Layer.build(
        ProjectDeviceService.layer.pipe(
          Layer.provide(
            Layer.succeed(DeviceConnector.DeviceConnector, {
              connect: ({ httpBaseUrl }) =>
                Effect.succeed({
                  shell: Stream.unwrap(
                    Effect.gen(function* () {
                      const { projects } = yield* deviceProjects.snapshot.pipe(Effect.orDie);
                      const snapshot = {
                        schemaVersion: 1,
                        eventLogId: "device",
                        snapshotSequence: 0,
                        projects,
                        threads: [],
                        archivedThreads: [],
                      };
                      return Stream.make(
                        { kind: "snapshot" as const, snapshot },
                        // A repository was identified: this names that one and nothing else.
                        {
                          kind: "snapshot" as const,
                          snapshot: { ...snapshot, projects: [] },
                          resolvedRepositoryIdentityRoots: ["/work/another"],
                        },
                      ).pipe(
                        Stream.concat(
                          Stream.unwrap(
                            Deferred.succeed(opened, undefined).pipe(Effect.as(Stream.never)),
                          ),
                        ),
                      );
                    }),
                  ),
                  outbox: host.outbox,
                  ackOutbox: (input) =>
                    httpBaseUrl === link(1).httpBaseUrl
                      ? Deferred.succeed(droppedBeforeClear, undefined).pipe(
                          Effect.andThen(Effect.never),
                        )
                      : host
                          .ackOutbox(input)
                          .pipe(Effect.andThen(Deferred.succeed(cleared, undefined))),
                  setProjectHome: (input) =>
                    host
                      .setHome(input)
                      .pipe(
                        Effect.tap(() =>
                          input.home === null ? Deferred.succeed(released, undefined) : Effect.void,
                        ),
                      ),
                  providers: Effect.succeed([]),
                  launchWorker: host.launch,
                  messageWorker: host.message,
                  stopWorker: host.stop,
                  readThread: () => Effect.die("unused"),
                }),
            }),
          ),
          Layer.provide(Layer.succeedContext(homeMachine)),
        ),
      ),
      ProjectDeviceService.ProjectDeviceService,
    );

    yield* devices.syncLinks([link(1)]);
    yield* Deferred.await(opened);
    const added = yield* devices.add({
      projectId: homeProjectId,
      environmentId: deviceId,
      deviceProjectId: copyId,
    });
    expect(added.devices).toMatchObject([
      { status: "connected", workspaceRoot: "/work/shop-on-device" },
    ]);
    expect(yield* homeOfCopy).toMatchObject({ environmentId: homeId, projectId: homeProjectId });

    const request = {
      coordinatorThreadId: coordinatorId,
      environmentId: deviceId,
      title: "Review",
      task: "Review",
      role: "review" as const,
      runtimeMode: "auto" as const,
    };
    expect((yield* devices.launchWorker(request)).modelSelection).toEqual({
      ...TEST_MODEL_SELECTION,
      options: [{ id: "reasoningEffort", value: "xhigh" }],
    });
    expect(
      (yield* devices.launchWorker({
        ...request,
        modelSelection: { ...TEST_MODEL_SELECTION, options: [] },
      })).modelSelection,
    ).toEqual({ ...TEST_MODEL_SELECTION, options: [] });
    expect(
      (yield* devices.launchWorker({
        ...request,
        modelSelection: {
          ...TEST_MODEL_SELECTION,
          model: "missing",
          options: [{ id: "effort", value: "high" }],
        },
      })).modelSelection,
    ).toEqual({
      instanceId: TEST_PROVIDER_INSTANCE_ID,
      model: TEST_MODEL_SELECTION.model,
    });
    yield* host.sendHome({ threadId: workerId, text: "Which port?" });
    yield* Deferred.await(droppedBeforeClear);
    yield* devices.syncLinks([link(2)]);
    yield* Deferred.await(cleared);
    const { messages } = yield* Context.get(
      homeMachine,
      ThreadManagementService.ThreadManagementService,
    ).getThreadProjection(coordinatorId);
    expect(messages.map(({ text }) => text)).toEqual([expect.stringContaining("Which port?")]);

    // Removed while offline, the copy learns of it when the device is back.
    yield* devices.syncLinks([]);
    yield* devices.remove({ projectId: homeProjectId, environmentId: deviceId });
    expect(yield* homeOfCopy).not.toBeNull();
    yield* devices.syncLinks([link(3)]);
    yield* Deferred.await(released);
    expect(yield* homeOfCopy).toBeNull();
  }).pipe(Effect.scoped),
);

it.effect("a device lets only its project's home act, and only on the workers it started", () =>
  Effect.gen(function* () {
    const device = yield* makeMachine(deviceId, copyId, workerId);
    const host = Context.get(device, DeviceWorkerHost.DeviceWorkerHost);
    const stop = (homeEnvironmentId: EnvironmentId) =>
      host
        .stop({ threadId: workerId, homeEnvironmentId, commandId: CommandId.make("stop") })
        .pipe(Effect.flip);
    expect(yield* stop(homeId)).toMatchObject({ code: "thread_not_found" });
    yield* host.setHome({
      projectId: copyId,
      home: { environmentId: homeId, projectId: homeProjectId, label: "Home" },
    });
    expect(yield* stop(homeId)).toMatchObject({ code: "invalid_request" });
    expect(yield* stop(EnvironmentId.make("stranger"))).toMatchObject({ code: "thread_not_found" });

    // P1-3: Remote host refuses launch when requireEnforcedToolGating is requested on non-enforced provider (codex).
    const gatedErr = yield* host
      .launch({
        commandId: CommandId.make("launch-gated"),
        threadId: ThreadId.make("device-worker:gated"),
        messageId: MessageId.make("msg-gated"),
        projectId: copyId,
        coordinator: {
          environmentId: homeId,
          environmentLabel: "Home",
          threadId: coordinatorId,
          title: "Coordinator",
        },
        title: "Gated Worker",
        task: "Check policy",
        runtimeMode: "auto",
        requireEnforcedToolGating: true,
        baseCommit: null,
      })
      .pipe(Effect.flip);
    expect(gatedErr.code).toBe("invalid_request");
    expect(gatedErr.message).toContain("enforced Layer-2 tool gating");
  }).pipe(Effect.scoped),
);
