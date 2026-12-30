import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  ExecutionEnvironmentDescriptor,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t6tools/contracts/environment";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadProjection,
} from "@t6tools/contracts/orchestrationV2";
import {
  type DeviceLink,
  type DeviceOutboxAckInput,
  type DeviceOutboxMessage,
  type DeviceOutboxSubscribeInput,
  type DeviceWorkerLaunchInput,
  type DeviceWorkerLaunchResult,
  type DeviceWorkerMessageInput,
  type DeviceWorkerStopInput,
  ProjectDeviceError,
  type ProjectDeviceProvider,
  type ProjectDeviceSetHomeInput,
  type ProjectDeviceSetHomeResult,
} from "@t6tools/contracts/projectDevice";
import type { ThreadId } from "@t6tools/contracts/baseSchemas";
import { WS_METHODS, WsRpcGroup } from "@t6tools/contracts/rpc";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

const REQUEST_TIMEOUT = "60 seconds";

const isProjectDeviceError = Schema.is(ProjectDeviceError);

/** One open connection to another device's server. Its streams fail when the connection ends. */
export interface DeviceSession {
  readonly shell: Stream.Stream<OrchestrationV2ShellStreamItem, ProjectDeviceError>;
  readonly outbox: (
    input: DeviceOutboxSubscribeInput,
  ) => Stream.Stream<DeviceOutboxMessage, ProjectDeviceError>;
  readonly ackOutbox: (input: DeviceOutboxAckInput) => Effect.Effect<void, ProjectDeviceError>;
  readonly providers: Effect.Effect<ReadonlyArray<ProjectDeviceProvider>, ProjectDeviceError>;
  readonly setProjectHome: (
    input: ProjectDeviceSetHomeInput,
  ) => Effect.Effect<ProjectDeviceSetHomeResult, ProjectDeviceError>;
  readonly launchWorker: (
    input: DeviceWorkerLaunchInput,
  ) => Effect.Effect<DeviceWorkerLaunchResult, ProjectDeviceError>;
  readonly messageWorker: (
    input: DeviceWorkerMessageInput,
  ) => Effect.Effect<void, ProjectDeviceError>;
  readonly stopWorker: (input: DeviceWorkerStopInput) => Effect.Effect<void, ProjectDeviceError>;
  readonly readThread: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ThreadProjection, ProjectDeviceError>;
}

export class DeviceConnector extends Context.Service<
  DeviceConnector,
  {
    readonly connect: (
      link: DeviceLink,
    ) => Effect.Effect<DeviceSession, ProjectDeviceError, Scope.Scope>;
  }
>()("t6/project/DeviceConnector") {}

const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;

  const connect = Effect.fn("DeviceConnector.connect")(function* (link: DeviceLink) {
    const unreachable = (cause: { readonly message: string }) =>
      isProjectDeviceError(cause)
        ? cause
        : new ProjectDeviceError({
            code: "device_unreachable",
            message: `${link.label} did not answer: ${cause.message}`,
            cause,
          });
    const descriptor = yield* httpClient
      .get(new URL("/.well-known/t6/environment", link.httpBaseUrl))
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(ExecutionEnvironmentDescriptor)),
        Effect.timeout("10 seconds"),
        Effect.mapError(unreachable),
      );
    if (descriptor.environmentId !== link.environmentId) {
      return yield* new ProjectDeviceError({
        code: "device_unreachable",
        message: `Another Workmoor server answers for ${link.label} now.`,
      });
    }
    if (
      descriptor.capabilities.projectDevices !== true ||
      descriptor.orchestrationProtocolVersion !== ORCHESTRATION_PROTOCOL_VERSION
    ) {
      return yield* new ProjectDeviceError({
        code: "device_outdated",
        message: `Update Workmoor on ${link.label}: its version cannot share a project.`,
      });
    }

    const url = new URL("/ws", link.httpBaseUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set(
      ORCHESTRATION_PROTOCOL_QUERY_PARAM,
      String(ORCHESTRATION_PROTOCOL_VERSION),
    );
    const protocol = yield* Layer.build(
      RpcClient.layerProtocolSocket({ retryTransientErrors: false }).pipe(
        Layer.provide(
          Socket.layerWebSocket(url.toString(), {
            headers: { authorization: `Bearer ${link.bearerToken}` },
          }).pipe(Layer.provide(NodeWS.layerWebSocketConstructor)),
        ),
        Layer.provide(RpcSerialization.layerJson),
      ),
    );
    const client = yield* RpcClient.make(WsRpcGroup).pipe(Effect.provide(protocol));
    const request = <A, E extends { readonly message: string }>(effect: Effect.Effect<A, E>) =>
      effect.pipe(Effect.timeout(REQUEST_TIMEOUT), Effect.mapError(unreachable));

    return {
      shell: client[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}).pipe(
        Stream.mapError(unreachable),
      ),
      outbox: (input) =>
        client[WS_METHODS.deviceOutboxSubscribe](input).pipe(Stream.mapError(unreachable)),
      ackOutbox: (input) => request(client[WS_METHODS.deviceOutboxAck](input)),
      providers: request(client[WS_METHODS.serverGetConfig]({})).pipe(
        Effect.map((config) =>
          config.providers
            .filter((provider) => provider.enabled && provider.status === "ready")
            .map((provider) => ({
              instanceId: provider.instanceId,
              models: provider.models.map((model) => model.slug),
            })),
        ),
      ),
      setProjectHome: (input) => request(client[WS_METHODS.projectsDevicesSetHome](input)),
      launchWorker: (input) => request(client[WS_METHODS.deviceWorkerLaunch](input)),
      messageWorker: (input) => request(client[WS_METHODS.deviceWorkerMessage](input)),
      stopWorker: (input) => request(client[WS_METHODS.deviceWorkerStop](input)),
      readThread: (threadId) =>
        request(
          client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
            threadId,
            fields: ["messages", "runs"],
          }),
        ),
    } satisfies DeviceSession;
  });

  return DeviceConnector.of({ connect });
});

export const layer = Layer.effect(DeviceConnector, make).pipe(Layer.provide(FetchHttpClient.layer));
