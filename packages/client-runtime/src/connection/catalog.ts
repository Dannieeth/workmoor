import { EnvironmentId } from "@t6tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { BearerConnectionTarget, PrimaryConnectionTarget, type ConnectionTarget } from "./model.ts";

export class BearerConnectionProfile extends Schema.TaggedClass<BearerConnectionProfile>()(
  "BearerConnectionProfile",
  {
    connectionId: Schema.String,
    environmentId: EnvironmentId,
    label: Schema.String,
    httpBaseUrl: Schema.String,
    wsBaseUrl: Schema.String,
  },
) {}
export type ConnectionProfile = BearerConnectionProfile;

export interface ConnectionCatalogEntry {
  readonly target: ConnectionTarget;
  readonly profile: Option.Option<ConnectionProfile>;
  readonly pinned?: boolean;
  readonly unsupportedReason?: string;
}

export class BearerConnectionCredential extends Schema.TaggedClass<BearerConnectionCredential>()(
  "BearerConnectionCredential",
  {
    token: Schema.String,
  },
) {}

export class PrimaryConnectionRegistration extends Schema.TaggedClass<PrimaryConnectionRegistration>()(
  "PrimaryConnectionRegistration",
  {
    target: PrimaryConnectionTarget,
  },
) {}

export class BearerConnectionRegistration extends Schema.TaggedClass<BearerConnectionRegistration>()(
  "BearerConnectionRegistration",
  {
    target: BearerConnectionTarget,
    profile: BearerConnectionProfile,
    credential: BearerConnectionCredential,
  },
) {}

/**
 * The primary stays on same-origin cookie auth
 * (`PrimaryConnectionRegistration`); secondary local backends live on a
 * separate loopback origin and authenticate with a bearer token minted from
 * their bootstrap credential (`BearerConnectionRegistration`).
 */
export const PlatformConnectionRegistration = Schema.Union([
  PrimaryConnectionRegistration,
  BearerConnectionRegistration,
]);
export type PlatformConnectionRegistration = typeof PlatformConnectionRegistration.Type;

export function connectionRegistrationCatalogEntry(
  registration: PlatformConnectionRegistration,
): ConnectionCatalogEntry {
  return {
    target: registration.target,
    profile:
      registration._tag === "BearerConnectionRegistration"
        ? Option.some(registration.profile)
        : Option.none(),
  };
}
