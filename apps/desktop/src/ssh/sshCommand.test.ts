import { assert, describe, it } from "@effect/vitest";
import * as Option from "effect/Option";

import {
  classifySshFailure,
  isSshAddress,
  parsePrepareOutput,
  pickHostKey,
  prepareScript,
} from "./sshCommand.ts";

describe("sshCommand", () => {
  it("rejects an address ssh or a shell would read as something else", () => {
    for (const address of ["user@192.168.1.20", "mac-mini", "me@fe80::1%en0"]) {
      assert.isTrue(isSshAddress(address), address);
    }
    for (const address of ["", "-oProxyCommand=id", "host;id", "a b", "$(id)"]) {
      assert.isFalse(isSshAddress(address), address);
    }
  });

  it("tells a changed host key from an unknown one", () => {
    const failed = "Host key verification failed.";
    assert.strictEqual(
      classifySshFailure(`@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @\n${failed}`),
      "host-key-changed",
    );
    assert.strictEqual(
      classifySshFailure(`No ED25519 host key is known for h.\n${failed}`),
      "unknown-host",
    );
    assert.strictEqual(classifySshFailure("a@b: Permission denied (publickey)."), "authentication");
    assert.strictEqual(
      classifySshFailure("ssh: connect to host h port 22: Connection refused"),
      "unreachable",
    );
  });

  it("reads the marked lines past a login banner", () => {
    const result = parsePrepareOutput(
      [
        "Welcome!",
        'T6_RUNTIME {"version":1,"pid":7,"port":3773}',
        'T6_SESSION {"sessionId":"s-1","token":"secret","expiresAt":"2027-01-01T00:00:00.000Z"}',
      ].join("\n"),
    );
    if (result._tag !== "Prepared") return assert.fail(result._tag);
    assert.strictEqual(result.port, 3773);
    assert.strictEqual(Option.getOrThrow(result.session).token, "secret");
    assert.strictEqual(parsePrepareOutput("T6_STOPPED\n")._tag, "Stopped");
  });

  it("keeps a machine name and a stored session id out of the remote shell", () => {
    const script = prepareScript({
      mintSession: true,
      label: "Dan's $(id)",
      ttl: "7d",
      replacesSessionId: "x; id",
    });
    assert.include(script, `--label 'Dan'\\''s $(id)'`);
    assert.notInclude(script, "x; id");
  });

  it("prefers the ed25519 host key", () => {
    const picked = pickHostKey("# h:22 SSH-2.0\nh ssh-rsa AAAA\nh ssh-ed25519 BBBB\n");
    assert.deepStrictEqual(picked, { line: "h ssh-ed25519 BBBB", keyBase64: "BBBB" });
  });
});
