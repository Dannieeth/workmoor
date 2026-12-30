import { msg, useGT, useMessages } from "gt-react";
import { thrownErrorMessage } from "@t6tools/client-runtime/errors";

import { useStableCallback } from "../../hooks/useStableCallback";
import type { EnvironmentId } from "@t6tools/contracts/baseSchemas";
import { type EnvironmentConnectionPresentation } from "@t6tools/client-runtime/connection";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t6tools/client-runtime/state/runtime";
import { WifiOffIcon } from "lucide-react";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { environmentCatalog } from "../../connection/catalog";
import { useEnvironmentStateHeldFor } from "../../hooks/useEnvironmentDisconnectDelay";
import { type EnvironmentPresentation } from "../../state/environments";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import { ENVIRONMENT_RECONNECT_WARNING_GRACE_MS } from "../ChatView.logic";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";

export type EnvironmentUnavailableState = {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connection: EnvironmentConnectionPresentation;
};

interface SystemComposerBannersInput {
  readonly activeEnvironment: EnvironmentPresentation | null;
  readonly activeEnvironmentUnavailable: boolean;
  readonly activeEnvironmentUnavailableState: EnvironmentUnavailableState | null;
}

/**
 * The composer banner about the environment itself being offline or reconnecting.
 */
export function useSystemComposerBanners(input: SystemComposerBannersInput) {
  const { activeEnvironment, activeEnvironmentUnavailableState } = input;
  const gt = useGT();
  const messages = useMessages();
  const retryEnvironment = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });
  const activeEnvironmentConnectionPhase = activeEnvironment?.connection.phase ?? "available";
  const activeReconnectingEnvironmentId =
    activeEnvironmentConnectionPhase === "connecting" ||
    activeEnvironmentConnectionPhase === "reconnecting"
      ? (activeEnvironment?.environmentId ?? null)
      : null;
  // Each reconnect attempt gets its own grace period, including a later one to
  // the same environment.
  const reconnectWarningGraceElapsed = useEnvironmentStateHeldFor(
    activeReconnectingEnvironmentId,
    ENVIRONMENT_RECONNECT_WARNING_GRACE_MS,
  );
  const handleReconnectActiveEnvironment = async (environmentId: EnvironmentId) => {
    const result = await retryEnvironment(environmentId);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: messages(msg("Could not reconnect environment")),
          description: thrownErrorMessage(error, messages) ?? messages(msg("Failed to reconnect.")),
        }),
      );
    }
  };
  const handleReconnectActiveEnvironmentStable = useStableCallback(
    handleReconnectActiveEnvironment,
  );
  return (() => {
    const items: ComposerBannerStackItem[] = [];
    const unavailableConnection = activeEnvironmentUnavailableState?.connection ?? null;
    const environmentReconnecting =
      unavailableConnection !== null &&
      (unavailableConnection.phase === "connecting" ||
        unavailableConnection.phase === "reconnecting");
    const suppressUnavailableBanner = environmentReconnecting && !reconnectWarningGraceElapsed;
    const showUnavailableBanner =
      activeEnvironmentUnavailableState !== null &&
      unavailableConnection !== null &&
      !suppressUnavailableBanner;
    if (showUnavailableBanner) {
      items.push({
        id: `environment-unavailable:${activeEnvironmentUnavailableState.environmentId}`,
        variant: unavailableConnection.phase === "error" ? "error" : "warning",
        group: "environment",
        icon: <WifiOffIcon />,
        title: environmentReconnecting
          ? gt`${{ environment: activeEnvironmentUnavailableState.label }} is reconnecting`
          : gt`${{ environment: activeEnvironmentUnavailableState.label }} is offline`,
        actions: (
          <Button
            size="xs"
            variant="ghost"
            disabled={unavailableConnection.phase === "connecting"}
            onClick={() =>
              void handleReconnectActiveEnvironmentStable(
                activeEnvironmentUnavailableState.environmentId,
              )
            }
          >
            {environmentReconnecting ? gt`Retry now` : gt`Reconnect`}
          </Button>
        ),
      });
    }
    return items;
  })() as ComposerBannerStackItem[];
}
