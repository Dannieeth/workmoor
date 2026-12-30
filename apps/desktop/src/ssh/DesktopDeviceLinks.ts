import { makeEnvironmentHttpApiGroupClient } from "@t6tools/client-runtime/rpc";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";

import * as DesktopObservability from "../app/DesktopObservability.ts";
import type * as DesktopBackendManager from "../backend/DesktopBackendManager.ts";
import * as DesktopLocalEnvironmentAuth from "../backend/DesktopLocalEnvironmentAuth.ts";
import * as DesktopSshMachines from "./DesktopSshMachines.ts";

const CHECK_INTERVAL = Duration.seconds(1);
/** The server keeps links in memory only, so one that restarted gets them again this soon. */
const RESEND_AFTER_CHECKS = 30;

const { logWarning } = DesktopObservability.makeComponentLogger("desktop-device-links");

/** Gives the local server the way to each connected machine, for projects that use several. */
export const keepDeviceLinksSynced = Effect.fn("desktop.keepDeviceLinksSynced")(function* (
  backend: DesktopBackendManager.DesktopBackendInstance,
) {
  const machines = yield* DesktopSshMachines.DesktopSshMachines;
  const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
  let sent: Effect.Success<typeof machines.links> | null = null;
  let checksSinceSent = 0;
  let failing = false;

  const send = Effect.fnUntraced(function* (links: Effect.Success<typeof machines.links>) {
    const token = yield* auth.getBearerToken;
    const config = yield* backend.currentConfig;
    if (Option.isNone(config)) return;
    const client = yield* makeEnvironmentHttpApiGroupClient(
      config.value.httpBaseUrl.href,
      "projects",
    );
    yield* client.syncDeviceLinks({
      headers: { authorization: `Bearer ${token}` },
      payload: { links },
    });
  });

  while (true) {
    const links = yield* machines.links;
    checksSinceSent += 1;
    const changed = sent === null ? links.length > 0 : !Equal.equals(sent, links);
    if (changed || (links.length > 0 && checksSinceSent >= RESEND_AFTER_CHECKS)) {
      checksSinceSent = 0;
      yield* send(links).pipe(
        Effect.timeout(Duration.seconds(10)),
        Effect.matchEffect({
          onSuccess: () =>
            Effect.sync(() => {
              sent = links;
              failing = false;
            }),
          onFailure: (error) => {
            sent = null;
            if (failing) return Effect.void;
            failing = true;
            return logWarning("could not give the local server its device links", {
              error: error.message,
            });
          },
        }),
      );
    }
    yield* Effect.sleep(CHECK_INTERVAL);
  }
});
