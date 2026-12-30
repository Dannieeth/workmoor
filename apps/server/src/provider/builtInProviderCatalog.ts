import type { ProviderDriverKind, ProviderInstanceId } from "@t6tools/contracts/providerInstance";
import type { ServerProvider } from "@t6tools/contracts/server";
import type * as Stream from "effect/Stream";
import type { ManagedServerProvider } from "@t6tools/provider-core/server/snapshot";

export type ProviderSnapshotSource = {
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly getSnapshot: ManagedServerProvider["getSnapshot"];
  readonly refresh: ManagedServerProvider["refresh"];
  readonly streamChanges: Stream.Stream<ServerProvider>;
};
