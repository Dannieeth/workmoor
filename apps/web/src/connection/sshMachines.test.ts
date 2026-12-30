import { EnvironmentId } from "@t6tools/contracts/baseSchemas";
import type { DesktopSshMachine } from "@t6tools/contracts/ipc";
import * as Equal from "effect/Equal";
import { describe, expect, it } from "vite-plus/test";

import { createSshMachinesReader, sshMachineAddress, sshMachineRegistration } from "./sshMachines";

const machine: DesktopSshMachine = {
  address: "me@mini",
  environmentId: EnvironmentId.make("env-mini"),
  label: "Mini",
  httpBaseUrl: "http://127.0.0.1:41000/",
  wsBaseUrl: "ws://127.0.0.1:41000/",
  bearerToken: "token",
  status: "connected",
  failure: null,
};

describe("SSH machines", () => {
  it("registers an offline machine as the same connection, so its drafts are kept", () => {
    const online = sshMachineRegistration(machine);
    const offline = sshMachineRegistration({
      ...machine,
      bearerToken: null,
      status: "disconnected",
      failure: { reason: "unreachable", detail: "" },
    });
    expect(Equal.equals(offline.target, online.target)).toBe(true);
    expect(Equal.equals(offline.profile, online.profile)).toBe(true);
    expect(sshMachineAddress(online.target)).toBe("me@mini");
  });

  it("keeps the last list when the bridge fails, and drops a machine only when told", () => {
    let read = (): readonly DesktopSshMachine[] => [machine];
    const readMachines = createSshMachinesReader(() => ({ getSshMachines: () => read() }));
    const first = readMachines();
    read = () => {
      throw new Error("bridge");
    };
    expect(readMachines()).toBe(first);
    read = () => [{ ...machine }];
    expect(readMachines()).toBe(first);
    read = () => [];
    expect(readMachines()).toEqual([]);
  });
});
