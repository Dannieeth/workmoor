import type { EnvironmentId } from "@t6tools/contracts/baseSchemas";
import { type DeviceLink, ProjectDeviceError } from "@t6tools/contracts/projectDevice";
import * as Effect from "effect/Effect";

import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

const TRANSFER_TIMEOUT_MS = 5 * 60_000;

const quoteShell = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** The scp form, because an SSH config alias and a path with spaces both work in it. */
const remoteUrl = (address: string, path: string) => {
  const at = address.lastIndexOf("@");
  const host = address.slice(at + 1);
  return `${address.slice(0, at + 1)}${host.includes(":") ? `[${host}]` : host}:${path}`;
};

/** The first line that names a cause: Git ends every failed connection with the same advice. */
const reason = (stderr: string) =>
  stderr
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line !== "" && !/^(?:warning|hint|remote: hint|\*\*)/iu.test(line)) ??
  "it gave no reason";

const transfer = Effect.fn("deviceGit.transfer")(function* (
  git: GitVcsDriver.GitVcsDriver["Service"],
  link: DeviceLink,
  cwd: string,
  args: ReadonlyArray<string>,
) {
  const result = yield* git
    .execute({
      operation: "deviceGit.transfer",
      cwd,
      args,
      allowNonZeroExit: true,
      timeoutMs: TRANSFER_TIMEOUT_MS,
      env: {
        GIT_SSH_COMMAND: ["ssh", ...link.ssh.args].map(quoteShell).join(" "),
        GIT_SSH_VARIANT: "ssh",
        GIT_TERMINAL_PROMPT: "0",
      },
    })
    .pipe(
      // The repository's hooks can be an agent's own files, and nobody approved them for this.
      Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "none" }),
      Effect.mapError(
        (cause) =>
          new ProjectDeviceError({
            code: "code_transfer_failed",
            message: `Git could not copy commits to or from ${link.label}: ${cause.message}`,
            cause,
          }),
      ),
    );
  if (result.exitCode !== 0) {
    return yield* new ProjectDeviceError({
      code: "code_transfer_failed",
      message: `Git could not copy commits to or from ${link.label}: ${reason(result.stderr)}`,
    });
  }
});

/** Copies a commit into the device's repository, under a ref no branch list shows. */
export const pushCommit = (
  git: GitVcsDriver.GitVcsDriver["Service"],
  input: {
    readonly link: DeviceLink;
    readonly cwd: string;
    readonly devicePath: string;
    readonly commit: string;
  },
) =>
  transfer(git, input.link, input.cwd, [
    "push",
    "--no-verify",
    "--quiet",
    "--receive-pack=git -c core.hooksPath=/dev/null receive-pack",
    remoteUrl(input.link.ssh.address, input.devicePath),
    `${input.commit}:refs/t6/device-base/${input.commit}`,
  ]);

/** Where a device's branch lands here. It never touches a local branch of the same name. */
export const deviceBranchRef = (environmentId: EnvironmentId, branch: string) =>
  `refs/remotes/t6-device-${environmentId.slice(0, 8)}/${branch}`;

export const fetchBranch = Effect.fn("deviceGit.fetchBranch")(function* (
  git: GitVcsDriver.GitVcsDriver["Service"],
  input: {
    readonly link: DeviceLink;
    readonly cwd: string;
    readonly devicePath: string;
    readonly branch: string;
  },
) {
  const ref = deviceBranchRef(input.link.environmentId, input.branch);
  yield* transfer(git, input.link, input.cwd, [
    "fetch",
    "--quiet",
    "--no-tags",
    "--no-write-fetch-head",
    "--recurse-submodules=no",
    remoteUrl(input.link.ssh.address, input.devicePath),
    `+refs/heads/${input.branch}:${ref}`,
  ]);
  return ref;
});
