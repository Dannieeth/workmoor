import type { DesktopSshMachineErrorReason } from "@t6tools/contracts/ipc";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export interface SshTarget {
  readonly address: string;
  readonly identityFile: string | null;
}

// The address is an argument to ssh, so it must never read as an option.
const SSH_ADDRESS_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.%:@-]*$/u;
const SESSION_ID_PATTERN = /^[A-Za-z0-9-]+$/u;

export const isSshAddress = (address: string): boolean => SSH_ADDRESS_PATTERN.test(address);

const quoteConfigPath = (path: string) => `"${path.replaceAll('"', "")}"`;

export function sshArgs(input: {
  readonly target: SshTarget;
  readonly knownHostsPath: string;
  readonly homeDirectory: string;
}): ReadonlyArray<string> {
  const { identityFile } = input.target;
  return [
    "-T",
    ...(identityFile === null
      ? []
      : [
          "-i",
          identityFile.replace(/^~(?=[/\\])/u, input.homeDirectory),
          "-o",
          "IdentitiesOnly=yes",
        ]),
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    `UserKnownHostsFile=${quoteConfigPath(input.knownHostsPath)} ~/.ssh/known_hosts ~/.ssh/known_hosts2`,
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    // A shared master would keep the forward alive after this process ends.
    "-o",
    "ControlMaster=no",
    "-o",
    "ControlPath=none",
  ];
}

export function classifySshFailure(stderr: string): DesktopSshMachineErrorReason {
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED/u.test(stderr)) return "host-key-changed";
  if (/Host key verification failed|host key is known/u.test(stderr)) return "unknown-host";
  if (/Permission denied|Too many authentication failures/u.test(stderr)) return "authentication";
  if (
    /Could not resolve hostname|Connection refused|timed out|No route to host|Network is unreachable|Host is down|Connection (?:closed|reset)/u.test(
      stderr,
    )
  ) {
    return "unreachable";
  }
  return "other";
}

const quoteShell = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

const FIND_T6 = `t6="$HOME/.t6/bin/t6"
[ -x "$t6" ] || t6="$(command -v t6 2>/dev/null)"
`;

const revokeLine = (sessionId: string | null) =>
  sessionId !== null && SESSION_ID_PATTERN.test(sessionId)
    ? `"$t6" auth session revoke ${sessionId} >/dev/null 2>&1\n`
    : "";

/** Reports where the machine's server listens and, when asked, mints a session for this desktop. */
export function prepareScript(input: {
  readonly mintSession: boolean;
  readonly label: string;
  readonly ttl: string;
  readonly replacesSessionId: string | null;
}): string {
  return `${FIND_T6}[ -n "$t6" ] || { echo T6_MISSING; exit 0; }
state="\${T6CODE_HOME:-$HOME/.t6}/userdata/server-runtime.json"
[ -f "$state" ] || { echo T6_STOPPED; exit 0; }
printf 'T6_RUNTIME %s\\n' "$(tr -d '\\n' < "$state")"
${
  input.mintSession
    ? `printf 'T6_SESSION %s\\n' "$("$t6" auth session issue --ttl ${input.ttl} --label ${quoteShell(input.label)} --json | tr -d '\\n')"\n${revokeLine(input.replacesSessionId)}`
    : ""
}`;
}

export const revokeScript = (sessionId: string): string => `${FIND_T6}${revokeLine(sessionId)}`;

const Runtime = Schema.Struct({ port: Schema.Int });
const Session = Schema.Struct({
  sessionId: Schema.NonEmptyString,
  token: Schema.NonEmptyString,
  expiresAt: Schema.DateTimeUtcFromString,
});
export type MintedSession = typeof Session.Type;

const decodeRuntime = Schema.decodeUnknownOption(Schema.fromJsonString(Runtime));
const decodeSession = Schema.decodeUnknownOption(Schema.fromJsonString(Session));

export type PrepareResult =
  | { readonly _tag: "Missing" }
  | { readonly _tag: "Stopped" }
  | { readonly _tag: "Unreadable" }
  | {
      readonly _tag: "Prepared";
      readonly port: number;
      readonly session: Option.Option<MintedSession>;
    };

/** A login banner can surround the script's own lines, so only marked lines count. */
export function parsePrepareOutput(stdout: string): PrepareResult {
  const lines = stdout.split(/\r?\n/u);
  const marked = (marker: string) =>
    lines.find((line) => line.startsWith(`${marker} `))?.slice(marker.length + 1);
  if (lines.includes("T6_MISSING")) return { _tag: "Missing" };
  if (lines.includes("T6_STOPPED")) return { _tag: "Stopped" };
  const runtime = decodeRuntime(marked("T6_RUNTIME"));
  if (Option.isNone(runtime)) return { _tag: "Unreadable" };
  return {
    _tag: "Prepared",
    port: runtime.value.port,
    session: decodeSession(marked("T6_SESSION")),
  };
}

/** The host and port ssh would dial, from `ssh -G`, so aliases in the user's config work. */
export function parseSshConfig(
  stdout: string,
): { readonly host: string; readonly port: string } | null {
  const value = (key: string) =>
    stdout
      .split(/\r?\n/u)
      .find((line) => line.startsWith(`${key} `))
      ?.slice(key.length + 1)
      .trim();
  const host = value("hostname");
  return host && isSshAddress(host) ? { host, port: value("port") ?? "22" } : null;
}

export interface ScannedHostKey {
  readonly line: string;
  readonly keyBase64: string;
}

/** The strongest key a host offered, which is also the one ssh asks for first. */
export function pickHostKey(stdout: string): ScannedHostKey | null {
  const keys = stdout.split(/\r?\n/u).flatMap((line) => {
    const [host, type, keyBase64] = line.trim().split(/\s+/u);
    return host && type && keyBase64 && !line.startsWith("#")
      ? [{ type, line: line.trim(), keyBase64 }]
      : [];
  });
  const picked = keys.find((key) => key.type === "ssh-ed25519") ?? keys[0];
  return picked === undefined ? null : { line: picked.line, keyBase64: picked.keyBase64 };
}
