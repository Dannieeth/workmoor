import { useAtomValue } from "@effect/atom-react";
import type { ConnectionTarget } from "@t6tools/client-runtime/connection";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
} from "@t6tools/client-runtime/connection";
import type { DesktopBridge, DesktopSshMachine } from "@t6tools/contracts/ipc";
import * as Atom from "effect/reactivity/Atom";

const SSH_CONNECTION_ID_PREFIX = "ssh:";
const SSH_MACHINES_POLL_MS = 1_000;
const NO_MACHINES: ReadonlyArray<DesktopSshMachine> = [];

/** The SSH address behind a connection. Its URL is loopback, but the server is on another machine. */
export function sshMachineAddress(target: ConnectionTarget): string | null {
  return target._tag === "BearerConnectionTarget" &&
    target.connectionId.startsWith(SSH_CONNECTION_ID_PREFIX)
    ? target.connectionId.slice(SSH_CONNECTION_ID_PREFIX.length)
    : null;
}

/**
 * A machine stays registered while it is offline, because removing a registration also clears the
 * environment's cache and drafts. Until it first connects its token is empty, which only fails.
 */
export function sshMachineRegistration(machine: DesktopSshMachine): BearerConnectionRegistration {
  const connectionId = `${SSH_CONNECTION_ID_PREFIX}${machine.address}`;
  const { environmentId, label, httpBaseUrl, wsBaseUrl } = machine;
  return new BearerConnectionRegistration({
    target: new BearerConnectionTarget({ environmentId, label, connectionId }),
    profile: new BearerConnectionProfile({
      connectionId,
      environmentId,
      label,
      httpBaseUrl,
      wsBaseUrl,
    }),
    credential: new BearerConnectionCredential({ token: machine.bearerToken ?? "" }),
  });
}

/** Keeps the last list when a read fails, and the same array while nothing changed. */
export function createSshMachinesReader(
  resolveBridge: () => Pick<DesktopBridge, "getSshMachines"> | undefined,
) {
  let snapshot = NO_MACHINES;
  let encoded = "[]";
  return (): ReadonlyArray<DesktopSshMachine> => {
    try {
      const machines = resolveBridge()?.getSshMachines?.() ?? NO_MACHINES;
      const next = JSON.stringify(machines);
      if (next !== encoded) {
        snapshot = machines;
        encoded = next;
      }
    } catch {
      return snapshot;
    }
    return snapshot;
  };
}

export const readSshMachines = createSshMachinesReader(() => window.desktopBridge);

const connectedAddresses = (machines: ReadonlyArray<DesktopSshMachine>) =>
  new Set(machines.flatMap(({ address, status }) => (status === "connected" ? [address] : [])));

/** Calls back when a machine comes online, so its connection need not wait out its backoff. */
export function onSshMachineConnected(listener: () => void): () => void {
  if (window.desktopBridge?.getSshMachines === undefined) return () => {};
  let previous = connectedAddresses(readSshMachines());
  const interval = setInterval(() => {
    const current = connectedAddresses(readSshMachines());
    if ([...current].some((address) => !previous.has(address))) listener();
    previous = current;
  }, SSH_MACHINES_POLL_MS);
  return () => clearInterval(interval);
}

// The bridge has no change event.
const sshMachinesAtom = Atom.make((get) => {
  const interval = setInterval(() => get.setSelf(readSshMachines()), SSH_MACHINES_POLL_MS);
  get.addFinalizer(() => clearInterval(interval));
  return readSshMachines();
}).pipe(Atom.withLabel("desktop-ssh-machines"));

export function useSshMachines(): ReadonlyArray<DesktopSshMachine> {
  return useAtomValue(sshMachinesAtom);
}
