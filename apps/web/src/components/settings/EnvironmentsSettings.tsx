import { environmentMcpUrl } from "@t6tools/client-runtime/connection";
import { thrownErrorMessage } from "@t6tools/client-runtime/errors";
import { settlePromise } from "@t6tools/client-runtime/state/runtime";
import { AuthEnvironmentMaintainScope } from "@t6tools/contracts/auth";
import type { EnvironmentId } from "@t6tools/contracts/baseSchemas";
import type { DesktopBridge, DesktopSshMachine, DesktopWslState } from "@t6tools/contracts/ipc";
import { resolveEnvironmentMachineKind } from "@t6tools/contracts/server";
import * as Cause from "effect/Cause";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  CopyIcon,
  EllipsisIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  PlusIcon,
  RefreshCwIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";

import { isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";
import { sshMachineAddress, useSshMachines } from "~/connection/sshMachines";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useSetEnvironmentPinned } from "~/hooks/useEnvironmentPin";
import {
  desktopWslAccessStateAtom,
  refreshDesktopWslState,
  setDesktopWslState,
} from "~/state/desktopWslState";
import {
  type EnvironmentPresentation,
  useEnvironment,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { ManagedByOrganization } from "../ManagedPolicy";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { AddSshMachineDialog, SSH_MACHINE_ERRORS } from "./AddSshMachineDialog";
import { EnvironmentIconMenu } from "./EnvironmentIconPicker";
import { applyWslEnableSelection, isWslSettingsRowVisible } from "./EnvironmentsSettings.logic";
import { EnvironmentRow, EnvironmentTransportLabel } from "./EnvironmentRow";
import { RenameEnvironmentDialog } from "./RenameEnvironmentDialog";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

// Colons are invalid in distro names, keeping picker sentinels collision-free.
const BACKEND_VALUE_DEFAULT_WSL = "backend:default-wsl";
const BACKEND_VALUE_WSL_OFF = "backend:wsl-off";

type PendingWslChange =
  | { readonly kind: "disable"; readonly wasWslOnly: boolean }
  | { readonly kind: "distro"; readonly nextDistro: string | null }
  | { readonly kind: "enable"; readonly nextDistro: string | null }
  | { readonly kind: "wsl-only"; readonly nextValue: boolean };

function SshMachineStatus({ machine }: { readonly machine: DesktopSshMachine }) {
  const gt = useGT();
  const m = useMessages();
  if (machine.status === "connected") return <T>Connected</T>;
  return machine.failure === null
    ? gt`Connecting…`
    : gt`Offline. ${{ reason: m(SSH_MACHINE_ERRORS[machine.failure.reason]) }}`;
}

function EnvironmentSettingsRow({
  environment,
  machine,
  onRemoveMachine,
  onRename,
}: {
  readonly environment: EnvironmentPresentation;
  readonly machine: DesktopSshMachine | undefined;
  readonly onRemoveMachine: (machine: DesktopSshMachine) => void;
  readonly onRename: (environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  const setPinned = useSetEnvironmentPinned();
  const { environmentId, serverConfig } = environment;
  const { copyToClipboard } = useCopyToClipboard();
  const mcpUrl = environmentMcpUrl(environment);
  return (
    <EnvironmentRow
      kind={serverConfig === null ? "desktop" : resolveEnvironmentMachineKind(serverConfig)}
      label={environment.label}
      subtitle={
        <>
          <EnvironmentTransportLabel environment={environment} />
          {serverConfig === null ? null : ` · ${serverConfig.environment.serverVersion}`}
        </>
      }
      detail={
        machine || serverConfig?.managedPolicy ? (
          <>
            {machine ? (
              <p className="text-xs text-muted-foreground">
                <SshMachineStatus machine={machine} />
              </p>
            ) : null}
            {serverConfig?.managedPolicy ? (
              <ManagedByOrganization policy={serverConfig.managedPolicy} />
            ) : null}
          </>
        ) : null
      }
    >
      <Menu>
        <MenuTrigger
          render={
            <Button
              type="button"
              variant="ghost-muted"
              size="icon-xs"
              aria-label={gt`More actions for ${{ environment: environment.label }}`}
            />
          }
        >
          <EllipsisIcon className="size-3.5" />
        </MenuTrigger>
        <MenuPopup align="end">
          <MenuItem onClick={() => setPinned(environmentId, !environment.pinned)}>
            {environment.pinned ? <PinOffIcon /> : <PinIcon />}
            {environment.pinned
              ? gt({ context: "verb, unpin an environment" })`Unpin`
              : gt({ context: "verb, pin an environment" })`Pin`}
          </MenuItem>
          <EnvironmentIconMenu environmentId={environmentId} serverConfig={serverConfig} />
          {mcpUrl === null ? null : (
            <MenuItem onClick={() => copyToClipboard(mcpUrl)}>
              <CopyIcon />
              <T>Copy MCP URL</T>
            </MenuItem>
          )}
          <MenuItem onClick={() => onRename(environmentId)}>
            <PencilIcon />
            <T>Rename…</T>
          </MenuItem>
          {machine ? (
            <>
              <MenuItem
                onClick={() => void window.desktopBridge?.reconnectSshMachine?.(machine.address)}
              >
                <RefreshCwIcon />
                <T>Reconnect</T>
              </MenuItem>
              <MenuItem variant="destructive" onClick={() => onRemoveMachine(machine)}>
                <Trash2Icon />
                <T>Remove machine…</T>
              </MenuItem>
            </>
          ) : null}
        </MenuPopup>
      </Menu>
    </EnvironmentRow>
  );
}

/** Lets the Windows app run a second backend inside WSL. */
function WslSettings({
  desktopBridge,
  environments,
}: {
  readonly desktopBridge: DesktopBridge;
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
}) {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const [isUpdatingWslBackend, setIsUpdatingWslBackend] = useState(false);
  const [desktopWslMutationError, setDesktopWslMutationError] = useState<string | null>(null);
  const [pendingWslChange, setPendingWslChange] = useState<PendingWslChange | null>(null);
  const isWslConfirmDialogOpen = pendingWslChange !== null;
  const desktopWsl = useEnvironmentQuery(desktopWslAccessStateAtom, m);
  const desktopWslState = desktopWsl.data;
  const desktopWslError = desktopWslMutationError ?? desktopWsl.error;
  const isLoadingWslState = desktopWsl.isPending && desktopWsl.data === null;

  const applyWslSettingChange = async (apply: () => Promise<DesktopWslState>) => {
    setIsUpdatingWslBackend(true);
    setDesktopWslMutationError(null);
    const settled = await settlePromise(apply);
    if (settled._tag === "Success") {
      setDesktopWslState(settled.value);
    } else {
      const error = Cause.squash(settled.cause);
      const message =
        error instanceof Error
          ? (thrownErrorMessage(error, m) ?? error.message)
          : gt`Failed to update WSL backend.`;
      setDesktopWslMutationError(message);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not change WSL backend`,
          description: message,
        }),
      );
      refreshDesktopWslState();
    }
    setIsUpdatingWslBackend(false);
  };

  const loadWslState = () => {
    setDesktopWslMutationError(null);
    refreshDesktopWslState();
  };

  const hasWslRegistrationToLose = environments.some((environment) =>
    isDesktopLocalConnectionTarget(environment.entry.target),
  );

  const handleSelectWslMode = (value: string) => {
    if (!desktopWslState) return;
    const defaultDistroName =
      desktopWslState.distros.find((distro) => distro.isDefault)?.name ?? null;
    if (value === BACKEND_VALUE_WSL_OFF) {
      // Unavailable WSL can remain wslOnly while disabled; switching to Windows must clear both.
      if (!desktopWslState.enabled && !desktopWslState.wslOnly) return;
      const wasWslOnly = desktopWslState.wslOnly;
      if (hasWslRegistrationToLose || wasWslOnly) {
        setPendingWslChange({ kind: "disable", wasWslOnly });
        return;
      }
      void applyWslSettingChange(() => desktopBridge.setWslBackendEnabled(false));
      return;
    }
    const nextDistro = value === BACKEND_VALUE_DEFAULT_WSL ? null : value;
    const resolvedNext = nextDistro ?? defaultDistroName;
    if (!desktopWslState.enabled) {
      setPendingWslChange({ kind: "enable", nextDistro });
      return;
    }
    const resolvedCurrent = desktopWslState.distro ?? defaultDistroName;
    if (resolvedCurrent === resolvedNext) return;
    if (hasWslRegistrationToLose || desktopWslState.wslOnly) {
      setPendingWslChange({ kind: "distro", nextDistro });
      return;
    }
    void applyWslSettingChange(() => desktopBridge.setWslDistro(nextDistro));
  };

  const handleConfirmEnableWsl = (mode: "both" | "wsl-only") => {
    if (!pendingWslChange || pendingWslChange.kind !== "enable") return;
    const nextDistro = pendingWslChange.nextDistro;
    setPendingWslChange(null);
    const persistedDistro = desktopWslState?.distro ?? null;
    void applyWslSettingChange(() =>
      applyWslEnableSelection({
        bridge: desktopBridge,
        mode,
        nextDistro,
        persistedDistro,
      }),
    );
  };

  const handleToggleWslOnly = (enabled: boolean) => {
    if (!desktopWslState || desktopWslState.wslOnly === enabled) return;
    setPendingWslChange({ kind: "wsl-only", nextValue: enabled });
  };

  const handleConfirmWslChange = () => {
    if (!pendingWslChange) return;
    const change = pendingWslChange;
    if (change.kind === "enable") return;
    setPendingWslChange(null);
    if (change.kind === "disable") {
      void applyWslSettingChange(async () => {
        const next = await desktopBridge.setWslBackendEnabled(false);
        if (next.wslOnly) {
          return await desktopBridge.setWslOnly(false);
        }
        return next;
      });
      return;
    }
    if (change.kind === "distro") {
      void applyWslSettingChange(() => desktopBridge.setWslDistro(change.nextDistro));
      return;
    }
    void applyWslSettingChange(() => desktopBridge.setWslOnly(change.nextValue));
  };

  const renderWslRow = () => {
    if (!desktopWslState) {
      if (isWslSettingsRowVisible({ state: null, error: desktopWslError })) {
        return (
          <SettingsRow
            {...searchableSetting("wsl-backend")}
            description={gt`Couldn't load the WSL backend state.`}
            status={<span className="block text-destructive">{desktopWslError}</span>}
            control={
              <Button
                size="sm"
                variant="outline"
                onClick={loadWslState}
                disabled={isLoadingWslState}
              >
                {isLoadingWslState ? gt`Retrying…` : gt`Retry`}
              </Button>
            }
          />
        );
      }
      return null;
    }
    if (!isWslSettingsRowVisible({ state: desktopWslState, error: desktopWslError })) {
      return null;
    }
    if (!desktopWslState.available) {
      return (
        <SettingsRow
          {...searchableSetting("wsl-backend")}
          description={gt`WSL is unavailable, so Windows is running instead. Turn WSL off to clear this preference.`}
          status={
            desktopWslError ? (
              <span className="block text-destructive">{desktopWslError}</span>
            ) : null
          }
          control={
            <Button
              size="sm"
              variant="outline"
              disabled={isUpdatingWslBackend}
              onClick={() => handleSelectWslMode(BACKEND_VALUE_WSL_OFF)}
            >
              <T>Switch to Windows</T>
            </Button>
          }
        />
      );
    }
    const defaultDistroName =
      desktopWslState.distros.find((distro) => distro.isDefault)?.name ?? null;
    const selectValue = !desktopWslState.enabled
      ? BACKEND_VALUE_WSL_OFF
      : (desktopWslState.distro ?? defaultDistroName ?? BACKEND_VALUE_DEFAULT_WSL);
    const selectLabel =
      selectValue === BACKEND_VALUE_WSL_OFF
        ? gt({ context: "WSL backend is off" })`Off`
        : selectValue === BACKEND_VALUE_DEFAULT_WSL
          ? gt`Default distro`
          : selectValue;
    return (
      <>
        <SettingsRow
          {...searchableSetting("wsl-backend")}
          description={gt`Run the selected WSL distro alongside Windows. Projects remain on their current filesystem.`}
          status={
            desktopWslError ? (
              <span className="block text-destructive">{desktopWslError}</span>
            ) : desktopWslState.preflightError ? (
              <span className="block text-destructive">
                <T>
                  WSL backend couldn't start: <Var>{desktopWslState.preflightError}</Var>
                </T>
              </span>
            ) : null
          }
          control={
            <Select
              value={selectValue}
              onValueChange={(value) => {
                if (typeof value !== "string") return;
                handleSelectWslMode(value);
              }}
            >
              <SelectTrigger
                size="sm"
                className="w-full sm:w-56"
                aria-label={gt`WSL backend`}
                disabled={isUpdatingWslBackend}
              >
                <SelectValue>{selectLabel}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem hideIndicator value={BACKEND_VALUE_WSL_OFF}>
                  {gt({ context: "WSL backend is off" })`Off`}
                </SelectItem>
                {desktopWslState.distros.length === 0 ? (
                  <SelectItem hideIndicator value={BACKEND_VALUE_DEFAULT_WSL}>
                    <T>Default distro</T>
                  </SelectItem>
                ) : (
                  desktopWslState.distros.map((distro) => (
                    <SelectItem hideIndicator key={distro.name} value={distro.name}>
                      {distro.name}
                      {distro.isDefault ? ` ${gt`(default)`}` : ""}
                    </SelectItem>
                  ))
                )}
              </SelectPopup>
            </Select>
          }
        />
        {desktopWslState.enabled ? (
          <SettingsRow
            title={gt`WSL only`}
            description={gt`Run only the WSL backend. Workmoor restarts when this changes.`}
            className="bg-muted/20 pl-7 sm:pl-8"
            control={
              <Switch
                checked={desktopWslState.wslOnly}
                disabled={isUpdatingWslBackend}
                onCheckedChange={(checked) => handleToggleWslOnly(checked)}
                aria-label={gt`Run WSL only`}
              />
            }
          />
        ) : null}
      </>
    );
  };

  return (
    <>
      {renderWslRow()}
      <AlertDialog
        open={isWslConfirmDialogOpen}
        onOpenChange={(open) => {
          if (isUpdatingWslBackend) return;
          if (!open) setPendingWslChange(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {pendingWslChange?.kind === "disable"
                ? pendingWslChange.wasWslOnly
                  ? gt`Turn off WSL and switch back to Windows?`
                  : gt`Disable WSL backend?`
                : pendingWslChange?.kind === "distro"
                  ? gt`Switch WSL distro?`
                  : pendingWslChange?.kind === "enable"
                    ? gt`Start the WSL backend`
                    : pendingWslChange?.nextValue
                      ? gt`Run only the WSL backend?`
                      : gt`Re-enable the Windows backend?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {pendingWslChange?.kind === "disable"
                ? pendingWslChange.wasWslOnly
                  ? gt`Workmoor will restart on the Windows backend. Threads and projects opened against WSL stay safe inside the distro and become available again when you re-enable WSL.`
                  : gt`The WSL backend will stop. Threads and projects opened against WSL stay safe inside the distro, but they'll be unavailable in Workmoor until you re-enable WSL.`
                : pendingWslChange?.kind === "distro"
                  ? gt`Workmoor will restart the WSL backend on the new distro. Sessions still running on the current distro will be interrupted.`
                  : pendingWslChange?.kind === "enable"
                    ? gt`Run the WSL backend alongside the Windows one, or stop the Windows backend and use only WSL? You can change this later from Settings.`
                    : pendingWslChange?.nextValue
                      ? gt`Workmoor will restart and start only the WSL backend. Your Windows-side projects won't be accessible until you turn this off again.`
                      : gt`Workmoor will restart and bring the Windows backend back up alongside WSL.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose
              disabled={isUpdatingWslBackend}
              render={<Button variant="outline" disabled={isUpdatingWslBackend} />}
            >
              <T>Cancel</T>
            </AlertDialogClose>
            {pendingWslChange?.kind === "enable" ? (
              <>
                <Button
                  variant="outline"
                  onClick={() => handleConfirmEnableWsl("wsl-only")}
                  disabled={isUpdatingWslBackend}
                >
                  {isUpdatingWslBackend ? (
                    <>
                      <Spinner size="sm" />
                      <T>Applying…</T>
                    </>
                  ) : (
                    gt`Use only WSL`
                  )}
                </Button>
                <Button
                  variant="default"
                  onClick={() => handleConfirmEnableWsl("both")}
                  disabled={isUpdatingWslBackend}
                >
                  {isUpdatingWslBackend ? (
                    <>
                      <Spinner size="sm" />
                      <T>Applying…</T>
                    </>
                  ) : (
                    gt`Run both backends`
                  )}
                </Button>
              </>
            ) : (
              <Button
                variant={
                  pendingWslChange?.kind === "disable" ||
                  (pendingWslChange?.kind === "wsl-only" && pendingWslChange.nextValue)
                    ? "destructive"
                    : "default"
                }
                onClick={handleConfirmWslChange}
                disabled={isUpdatingWslBackend}
              >
                {isUpdatingWslBackend ? (
                  <>
                    <Spinner size="sm" />
                    <T>Applying…</T>
                  </>
                ) : pendingWslChange?.kind === "disable" ? (
                  pendingWslChange.wasWslOnly ? (
                    gt`Switch to Windows`
                  ) : (
                    gt`Disable WSL`
                  )
                ) : pendingWslChange?.kind === "distro" ? (
                  gt`Switch distro`
                ) : pendingWslChange?.nextValue ? (
                  gt`Restart and enable`
                ) : (
                  gt`Restart and disable`
                )}
              </Button>
            )}
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

function RemoveSshMachineDialog({
  machine,
  onClose,
}: {
  readonly machine: DesktopSshMachine;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [removing, setRemoving] = useState(false);
  const remove = async () => {
    setRemoving(true);
    const result = await settlePromise(async () =>
      window.desktopBridge?.removeSshMachine?.(machine.address),
    );
    setRemoving(false);
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: gt`Could not remove the machine` });
      return;
    }
    onClose();
  };
  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open && !removing) onClose();
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            <T>
              Remove <Var>{machine.label}</Var>?
            </T>
          </AlertDialogTitle>
          <AlertDialogDescription>
            <T>
              Its threads and projects stay on that machine. Unsent drafts for it on this computer
              are deleted.
            </T>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose disabled={removing} render={<Button variant="outline" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button variant="destructive" disabled={removing} onClick={() => void remove()}>
            <T>Remove</T>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

/** The servers this app talks to: its own, one inside WSL on Windows, and the user's SSH machines. */
export function EnvironmentsSettings() {
  const searchableSetting = useSearchableSetting();
  const { environments } = useEnvironments();
  const canMaintain = useEnvironmentScope(usePrimaryEnvironmentId(), AuthEnvironmentMaintainScope);
  // Pinned when the dialog opens, so a change of selection never renames another server.
  const [renameEnvironmentId, setRenameEnvironmentId] = useState<EnvironmentId | null>(null);
  const renameEnvironment = useEnvironment(renameEnvironmentId);
  const desktopBridge = window.desktopBridge;
  const addSshMachine = desktopBridge?.addSshMachine;
  const machines = useSshMachines();
  const [addingMachine, setAddingMachine] = useState(false);
  const [removingMachine, setRemovingMachine] = useState<DesktopSshMachine | null>(null);
  return (
    <SettingsPageContainer>
      <SettingsSection
        {...searchableSetting("environments")}
        headerAction={
          addSshMachine ? (
            <Button size="xs" variant="outline" onClick={() => setAddingMachine(true)}>
              <PlusIcon />
              <T>Add machine</T>
            </Button>
          ) : null
        }
      >
        {environments.map((environment) => (
          <EnvironmentSettingsRow
            key={environment.environmentId}
            environment={environment}
            machine={machines.find(
              ({ address }) => address === sshMachineAddress(environment.entry.target),
            )}
            onRemoveMachine={setRemovingMachine}
            onRename={setRenameEnvironmentId}
          />
        ))}
        {desktopBridge && canMaintain ? (
          <WslSettings desktopBridge={desktopBridge} environments={environments} />
        ) : null}
      </SettingsSection>
      {addSshMachine ? (
        <AddSshMachineDialog
          open={addingMachine}
          onOpenChange={setAddingMachine}
          addSshMachine={addSshMachine}
          onAdded={() => setAddingMachine(false)}
        />
      ) : null}
      {removingMachine ? (
        <RemoveSshMachineDialog
          machine={removingMachine}
          onClose={() => setRemovingMachine(null)}
        />
      ) : null}
      {renameEnvironment ? (
        <RenameEnvironmentDialog
          open
          onOpenChange={(open) => {
            if (!open) setRenameEnvironmentId(null);
          }}
          target={renameEnvironment}
        />
      ) : null}
    </SettingsPageContainer>
  );
}
