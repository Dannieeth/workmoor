import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/** Tokens of the secondary local backends, held in memory while they run. */
export class PlatformCredentials extends Context.Service<
  PlatformCredentials,
  {
    readonly get: (connectionId: string) => Effect.Effect<string | undefined>;
    readonly set: (connectionId: string, token: string) => Effect.Effect<void>;
    readonly remove: (connectionId: string) => Effect.Effect<void>;
  }
>()("@t6tools/client-runtime/connection/platformCredentials") {}

export const layer = Layer.sync(PlatformCredentials, () => {
  const tokens = new Map<string, string>();
  return PlatformCredentials.of({
    get: Effect.fn("PlatformCredentials.get")((connectionId: string) =>
      Effect.sync(() => tokens.get(connectionId)),
    ),
    set: Effect.fn("PlatformCredentials.set")((connectionId: string, token: string) =>
      Effect.sync(() => void tokens.set(connectionId, token)),
    ),
    remove: Effect.fn("PlatformCredentials.remove")((connectionId: string) =>
      Effect.sync(() => void tokens.delete(connectionId)),
    ),
  });
});
