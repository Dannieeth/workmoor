import { describe, expect, it } from "@effect/vitest";
import { EnvironmentAuthInvalidError } from "@t6tools/contracts/environmentHttp";

import { mapRemoteEnvironmentError } from "./errors.ts";

describe("mapRemoteEnvironmentError", () => {
  it("maps expired, revoked and missing sessions to distinct causes", () => {
    const authInvalid = (
      fields: Pick<EnvironmentAuthInvalidError, "reason" | "credentialFailureReason">,
    ) =>
      mapRemoteEnvironmentError(
        new EnvironmentAuthInvalidError({ code: "auth_invalid", traceId: "trace", ...fields }),
      );

    expect(
      authInvalid({
        reason: "invalid_credential",
        credentialFailureReason: "session_expired",
      }),
    ).toMatchObject({
      _tag: "ConnectionBlockedError",
      reason: "authentication",
      detail: "The environment session has expired.",
    });
    expect(
      authInvalid({
        reason: "invalid_credential",
        credentialFailureReason: "session_revoked",
      }),
    ).toMatchObject({
      _tag: "ConnectionBlockedError",
      reason: "authentication",
      detail: "The environment session was revoked.",
    });
    expect(authInvalid({ reason: "missing_credential" })).toMatchObject({
      _tag: "ConnectionBlockedError",
      reason: "authentication",
      detail: "The environment did not receive credentials for this request.",
    });
  });
});
