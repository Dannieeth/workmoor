import type { EnvironmentId } from "@t6tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t6tools/contracts/environment";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";

import { environmentMismatchError, mapRemoteEnvironmentError } from "../connection/errors.ts";
import type { ConnectionAttemptError, PreparedHttpAuthorization } from "../connection/model.ts";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";
import { resolveRemoteWebSocketConnectionUrl } from "./remote.ts";

export interface AuthorizedRemoteEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly httpBaseUrl: string;
  readonly socketUrl: string;
  readonly descriptor: ExecutionEnvironmentDescriptor;
  readonly httpAuthorization: PreparedHttpAuthorization;
}

export class RemoteEnvironmentAuthorization extends Context.Service<
  RemoteEnvironmentAuthorization,
  {
    readonly authorizeBearer: (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      readonly httpBaseUrl: string;
      readonly wsBaseUrl: string;
      readonly bearerToken: string;
    }) => Effect.Effect<AuthorizedRemoteEnvironment, ConnectionAttemptError>;
    /** Lets the next authorization of this address skip its own descriptor read. */
    readonly rememberCheckedDescriptor: (
      httpBaseUrl: string,
      descriptor: Option.Option<ExecutionEnvironmentDescriptor>,
    ) => Effect.Effect<void>;
  }
>()("@t6tools/client-runtime/authorization/service/RemoteEnvironmentAuthorization") {}

const CHECKED_DESCRIPTOR_TTL_NANOS = 5_000_000_000n;
// A loopback host answers well inside this, so a dead one frees its attempt sooner.
const DESCRIPTOR_TIMEOUT_MS = 3_000;

/** @public */
export const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;

  // A host check hands its descriptor to the connect it leads to, once, so the
  // connect skips a round trip.
  const checkedDescriptors = new Map<
    string,
    { readonly descriptor: ExecutionEnvironmentDescriptor; readonly at: bigint }
  >();

  const readDescriptor = Effect.fn("clientRuntime.connection.remote.readDescriptor")(
    function* (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      readonly httpBaseUrl: string;
    }) {
      const checked = checkedDescriptors.get(input.httpBaseUrl);
      checkedDescriptors.delete(input.httpBaseUrl);
      // A remembered mismatch still reads again, so a host that answers for the
      // right environment a moment later is not blocked.
      const descriptor =
        checked !== undefined &&
        checked.descriptor.environmentId === input.expectedEnvironmentId &&
        (yield* Clock.monotonicTimeNanos) - checked.at <= CHECKED_DESCRIPTOR_TTL_NANOS
          ? checked.descriptor
          : yield* fetchRemoteEnvironmentDescriptor({
              httpBaseUrl: input.httpBaseUrl,
              timeoutMs: DESCRIPTOR_TIMEOUT_MS,
            }).pipe(
              Effect.mapError(mapRemoteEnvironmentError),
              Effect.provideService(HttpClient.HttpClient, httpClient),
            );
      if (descriptor.environmentId !== input.expectedEnvironmentId) {
        return yield* environmentMismatchError({
          expected: input.expectedEnvironmentId,
          actual: descriptor.environmentId,
        });
      }
      return descriptor;
    },
  );

  const authorizeBearer: RemoteEnvironmentAuthorization["Service"]["authorizeBearer"] = Effect.fn(
    "clientRuntime.connection.remote.authorizeBearer",
  )(function* (input) {
    const descriptor = yield* readDescriptor(input);
    const socketUrl = yield* resolveRemoteWebSocketConnectionUrl({
      wsBaseUrl: input.wsBaseUrl,
      httpBaseUrl: input.httpBaseUrl,
      bearerToken: input.bearerToken,
    }).pipe(
      Effect.mapError(mapRemoteEnvironmentError),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    return {
      environmentId: descriptor.environmentId,
      label: descriptor.label,
      httpBaseUrl: input.httpBaseUrl,
      socketUrl,
      descriptor,
      httpAuthorization: { _tag: "Bearer", token: input.bearerToken },
    };
  });

  const rememberCheckedDescriptor = (
    httpBaseUrl: string,
    descriptor: Option.Option<ExecutionEnvironmentDescriptor>,
  ) =>
    Option.match(descriptor, {
      onNone: () => Effect.sync(() => void checkedDescriptors.delete(httpBaseUrl)),
      onSome: (value) =>
        Effect.map(Clock.monotonicTimeNanos, (at) => {
          checkedDescriptors.set(httpBaseUrl, { descriptor: value, at });
        }),
    });

  return RemoteEnvironmentAuthorization.of({ authorizeBearer, rememberCheckedDescriptor });
});

export const layer = Layer.effect(RemoteEnvironmentAuthorization, make);
