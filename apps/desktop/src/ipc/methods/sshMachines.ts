import {
  DesktopAddSshMachineInputSchema,
  DesktopAddSshMachineResultSchema,
  DesktopSshMachineSchema,
} from "@t6tools/contracts/ipc";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopSshMachines from "../../ssh/DesktopSshMachines.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod, makeSyncIpcMethod } from "../DesktopIpc.ts";

export const getSshMachines = makeSyncIpcMethod({
  channel: IpcChannels.GET_SSH_MACHINES_CHANNEL,
  result: Schema.Array(DesktopSshMachineSchema),
  // The renderer polls this even while idle.
  trace: false,
  handler: Effect.fnUntraced(function* () {
    return yield* (yield* DesktopSshMachines.DesktopSshMachines).list;
  }),
});

export const addSshMachine = makeIpcMethod({
  channel: IpcChannels.ADD_SSH_MACHINE_CHANNEL,
  payload: DesktopAddSshMachineInputSchema,
  result: DesktopAddSshMachineResultSchema,
  handler: Effect.fn("desktop.ipc.sshMachines.add")(function* (input) {
    return yield* (yield* DesktopSshMachines.DesktopSshMachines).add(input);
  }),
});

export const removeSshMachine = makeIpcMethod({
  channel: IpcChannels.REMOVE_SSH_MACHINE_CHANNEL,
  payload: Schema.String,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.sshMachines.remove")(function* (address) {
    yield* (yield* DesktopSshMachines.DesktopSshMachines).remove(address);
  }),
});

export const reconnectSshMachine = makeIpcMethod({
  channel: IpcChannels.RECONNECT_SSH_MACHINE_CHANNEL,
  payload: Schema.String,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.sshMachines.reconnect")(function* (address) {
    yield* (yield* DesktopSshMachines.DesktopSshMachines).reconnect(address);
  }),
});
