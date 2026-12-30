import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

export const DESKTOP_LOOPBACK_HOST = "127.0.0.1";

export interface DesktopServerExposureBackendConfig {
  readonly port: number;
  readonly bindHost: string;
  readonly httpBaseUrl: URL;
}

/** Where the desktop's own backend listens. It is only ever reachable from this machine. */
export class DesktopServerExposure extends Context.Service<
  DesktopServerExposure,
  {
    readonly backendConfig: Effect.Effect<DesktopServerExposureBackendConfig>;
    readonly configure: (input: { readonly port: number }) => Effect.Effect<void>;
  }
>()("@t6tools/desktop/backend/DesktopServerExposure") {}

const resolve = (port: number): DesktopServerExposureBackendConfig => ({
  port,
  bindHost: DESKTOP_LOOPBACK_HOST,
  httpBaseUrl: new URL(`http://${DESKTOP_LOOPBACK_HOST}:${port}`),
});

const make = Effect.gen(function* () {
  const state = yield* Ref.make(resolve(0));
  return DesktopServerExposure.of({
    backendConfig: Ref.get(state),
    configure: Effect.fn("DesktopServerExposure.configure")(({ port }) =>
      Ref.set(state, resolve(port)),
    ),
  });
});

export const layer = Layer.effect(DesktopServerExposure, make);
