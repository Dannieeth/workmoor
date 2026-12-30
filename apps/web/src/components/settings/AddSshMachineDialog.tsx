import type {
  DesktopAddSshMachineResult,
  DesktopBridge,
  DesktopSshMachineErrorReason,
} from "@t6tools/contracts/ipc";
import { settlePromise } from "@t6tools/client-runtime/state/runtime";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Spinner } from "../ui/spinner";

export const SSH_MACHINE_ERRORS: Record<DesktopSshMachineErrorReason, string> = {
  "invalid-address": msg("Enter an address such as user@192.168.1.20."),
  "unknown-host": msg("This machine's identity is not confirmed. Remove it and add it again."),
  "host-key-changed": msg(
    "This machine's identity changed since you last connected. Check that it is your machine before you trust it again.",
  ),
  authentication: msg("The machine refused the sign-in. Check the user name and the SSH key."),
  unreachable: msg("Couldn't reach the machine. Check that it is on and allows remote login."),
  "t6-missing": msg("Workmoor isn't installed on the machine."),
  "t6-stopped": msg("Workmoor isn't running on the machine."),
  "different-machine": msg(
    "Another Workmoor server answers at this address. Remove it and add it again.",
  ),
  "this-machine": msg("That address is this computer."),
  "already-added": msg("This machine is already added."),
  other: msg("Couldn't connect to the machine."),
};

function AddSshMachineForm({
  addSshMachine,
  onAdded,
}: {
  readonly addSshMachine: NonNullable<DesktopBridge["addSshMachine"]>;
  readonly onAdded: (label: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [address, setAddress] = useState("");
  const [identityFile, setIdentityFile] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<DesktopAddSshMachineResult | null>(null);
  const fingerprint = result?.status === "confirm-host" ? result.fingerprint : null;
  const failure = result?.status === "failed" ? result.failure : null;

  const submit = async () => {
    setBusy(true);
    const settled = await settlePromise(() =>
      addSshMachine({
        address,
        identityFile: identityFile.trim() || null,
        trustedFingerprint: fingerprint,
      }),
    );
    setBusy(false);
    if (settled._tag === "Failure") {
      setResult({ status: "failed", failure: { reason: "other", detail: "" } });
      return;
    }
    setResult(settled.value);
    if (settled.value.status === "added") onAdded(settled.value.label);
  };

  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy && address.trim()) void submit();
      }}
    >
      <DialogHeader>
        <DialogTitle>
          <T>Add machine</T>
        </DialogTitle>
        <DialogDescription>
          <T>
            Run agents on another machine of yours over SSH. Workmoor must be running there, and
            nothing is opened to the network.
          </T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="grid gap-4">
          <div className="grid gap-1.5">
            <Label htmlFor="ssh-machine-address">
              <T>SSH address</T>
            </Label>
            <Input
              id="ssh-machine-address"
              dir="ltr"
              autoFocus
              required
              value={address}
              disabled={busy}
              placeholder="user@192.168.1.20"
              onChange={(event) => {
                setAddress(event.target.value);
                setResult(null);
              }}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="ssh-machine-key">
              <T>SSH key file (optional)</T>
            </Label>
            <Input
              id="ssh-machine-key"
              dir="ltr"
              value={identityFile}
              disabled={busy}
              placeholder="~/.ssh/id_ed25519"
              onChange={(event) => {
                setIdentityFile(event.target.value);
                setResult(null);
              }}
            />
          </div>
          {fingerprint === null ? null : (
            <div role="status" className="grid gap-1 text-sm">
              <p>
                <T>
                  This is the first connection to this machine. Continue only if this fingerprint is
                  the machine's own:
                </T>
              </p>
              <code className="break-all text-xs">{fingerprint}</code>
            </div>
          )}
          {failure === null ? null : (
            <div role="alert" className="grid gap-1 text-sm text-destructive-foreground">
              <p>{m(SSH_MACHINE_ERRORS[failure.reason])}</p>
              {failure.reason === "other" && failure.detail ? (
                <p className="text-xs" dir="ltr">
                  {failure.detail}
                </p>
              ) : null}
            </div>
          )}
        </div>
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button type="button" variant="outline" disabled={busy} />}>
          <T>Cancel</T>
        </DialogClose>
        <Button type="submit" disabled={busy || !address.trim()}>
          {busy ? <Spinner size="sm" /> : null}
          {busy ? gt`Connecting…` : fingerprint === null ? gt`Connect` : gt`Trust and connect`}
        </Button>
      </DialogFooter>
    </form>
  );
}

export function AddSshMachineDialog({
  open,
  onOpenChange,
  addSshMachine,
  onAdded,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly addSshMachine: NonNullable<DesktopBridge["addSshMachine"]>;
  readonly onAdded: (label: string) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-md">
        <AddSshMachineForm addSshMachine={addSshMachine} onAdded={onAdded} />
      </DialogPopup>
    </Dialog>
  );
}
