import type {
  DesktopAddSshMachineInput,
  DesktopAddSshMachineResult,
  DesktopSshMachine,
  DesktopSshMachineErrorReason,
} from "@t6tools/contracts/ipc";
import type { DeviceLink } from "@t6tools/contracts/projectDevice";
import { ExecutionEnvironmentDescriptor } from "@t6tools/contracts/environment";
import * as HostProcess from "@t6tools/shared/HostProcess";
import * as NetService from "@t6tools/shared/Net";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Digest from "effect/crypto/Digest";
import * as Base64 from "effect/encoding/Base64";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import {
  classifySshFailure,
  isSshAddress,
  type MintedSession,
  parsePrepareOutput,
  parseSshConfig,
  pickHostKey,
  prepareScript,
  revokeScript,
  sshArgs,
  type SshTarget,
} from "./sshCommand.ts";

const LOOPBACK_HOST = "127.0.0.1";
const COMMAND_TIMEOUT = Duration.seconds(30);
const FORWARD_READY_TIMEOUT = Duration.seconds(10);
const HEALTH_INTERVAL = Duration.seconds(30);
const SESSION_TTL = "7d";
const SESSION_RENEW_BEFORE = Duration.days(1);
const RETRY_INITIAL_SECONDS = 2;
const RETRY_MAX_SECONDS = 60;

const { logInfo, logWarning } = DesktopObservability.makeComponentLogger("desktop-ssh-machines");

class SshMachineError extends Schema.TaggedError<SshMachineError>()("SshMachineError", {
  reason: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

const sshError = (reason: DesktopSshMachineErrorReason, detail: string) =>
  new SshMachineError({ reason, detail });

const failureOf = (error: SshMachineError) => ({
  reason: error.reason as DesktopSshMachineErrorReason,
  detail: error.detail,
});

interface Machine {
  readonly address: string;
  readonly target: SshTarget;
  readonly state: Ref.Ref<DesktopSshMachine>;
  readonly session: Ref.Ref<Option.Option<MintedSession>>;
  /** Drops the current connection, or ends the wait before the next one. */
  readonly restart: Queue.Queue<void>;
  readonly fiber: Fiber.Fiber<unknown>;
}

const endpoint = (port: number) => ({
  httpBaseUrl: `http://${LOOPBACK_HOST}:${port}/`,
  wsBaseUrl: `ws://${LOOPBACK_HOST}:${port}/`,
});

const lastLine = (text: string) => text.trim().split(/\r?\n/u).at(-1) ?? "";

/** The user's other machines. Each one's server is reached over SSH and stays on its loopback. */
export class DesktopSshMachines extends Context.Service<
  DesktopSshMachines,
  {
    /** Loads the saved machines, then connects them in the background. */
    readonly start: Effect.Effect<void>;
    readonly list: Effect.Effect<ReadonlyArray<DesktopSshMachine>>;
    /** How the local server reaches each machine that has connected since this app started. */
    readonly links: Effect.Effect<ReadonlyArray<DeviceLink>>;
    readonly add: (input: DesktopAddSshMachineInput) => Effect.Effect<DesktopAddSshMachineResult>;
    readonly remove: (address: string) => Effect.Effect<void>;
    readonly reconnect: (address: string) => Effect.Effect<void>;
  }
>()("@t6tools/desktop/ssh/DesktopSshMachines") {}

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const settings = yield* DesktopAppSettings.DesktopAppSettings;
  const fileSystem = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const httpClient = yield* HttpClient.HttpClient;
  const net = yield* NetService.NetService;
  const digest = yield* Digest.Digest;
  const powerMonitor = yield* ElectronPowerMonitor.ElectronPowerMonitor;
  const hostname = yield* HostProcess.Hostname;
  const layerScope = yield* Scope.Scope;
  const machines = yield* Ref.make<ReadonlyMap<string, Machine>>(new Map());
  const changes = yield* Semaphore.make(1);
  const knownHostsPath = environment.path.join(environment.stateDir, "ssh-known-hosts");

  const baseArgs = (target: SshTarget) =>
    sshArgs({ target, knownHostsPath, homeDirectory: environment.homeDirectory });

  const run = Effect.fnUntraced(
    function* (command: string, args: ReadonlyArray<string>, stdin = "") {
      const handle = yield* spawner.spawn(
        ChildProcess.make(command, args, {
          stdin: Stream.encodeText(Stream.make(stdin)),
          stdout: "pipe",
          stderr: "pipe",
          killSignal: "SIGTERM",
        }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
          handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return { stdout, stderr, exitCode: Number(exitCode) };
    },
    Effect.scoped,
    Effect.mapError((error) => sshError("other", error.message)),
    Effect.timeoutOrElse({
      duration: COMMAND_TIMEOUT,
      orElse: () => Effect.fail(sshError("unreachable", "The machine did not answer in time.")),
    }),
  );

  const runRemote = Effect.fnUntraced(function* (target: SshTarget, script: string) {
    const result = yield* run("ssh", [...baseArgs(target), "--", target.address, "sh -s"], script);
    if (result.exitCode === 255) {
      return yield* sshError(classifySshFailure(result.stderr), lastLine(result.stderr));
    }
    return result.stdout;
  });

  const prepare = Effect.fn("DesktopSshMachines.prepare")(function* (
    target: SshTarget,
    session: { readonly mint: boolean; readonly replacesSessionId: string | null },
  ) {
    const stdout = yield* runRemote(
      target,
      prepareScript({
        mintSession: session.mint,
        label: `Workmoor Desktop (${hostname})`,
        ttl: SESSION_TTL,
        replacesSessionId: session.replacesSessionId,
      }),
    );
    const result = parsePrepareOutput(stdout);
    switch (result._tag) {
      case "Missing":
        return yield* sshError("t6-missing", "The t6 command was not found on the machine.");
      case "Stopped":
        return yield* sshError("t6-stopped", "The machine has no running Workmoor server.");
      case "Unreadable":
        return yield* sshError("other", "The machine's server state could not be read.");
      case "Prepared":
        if (session.mint && Option.isNone(result.session)) {
          return yield* sshError("other", "The machine did not issue a session.");
        }
        return result;
    }
  });

  const readDescriptor = (port: number) =>
    httpClient
      .get(`${endpoint(port).httpBaseUrl}.well-known/t6/environment`)
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(ExecutionEnvironmentDescriptor)),
        Effect.timeout(Duration.seconds(5)),
      );

  /** Forwards `localPort` until the scope closes. `closed` fails when ssh exits by itself. */
  const openForward = Effect.fn("DesktopSshMachines.openForward")(function* (
    target: SshTarget,
    localPort: number,
    remotePort: number,
  ) {
    const handle = yield* spawner
      .spawn(
        ChildProcess.make(
          "ssh",
          [
            ...baseArgs(target),
            "-o",
            "ExitOnForwardFailure=yes",
            "-L",
            `${LOOPBACK_HOST}:${localPort}:${LOOPBACK_HOST}:${remotePort}`,
            "--",
            target.address,
            // Ends with this process's stdin, so a crashed desktop leaves no forward behind.
            "cat >/dev/null",
          ],
          { stdin: "pipe", stdout: "ignore", stderr: "pipe", killSignal: "SIGTERM" },
        ),
      )
      .pipe(Effect.mapError((error) => sshError("other", error.message)));
    const stderr = yield* handle.stderr.pipe(
      Stream.decodeText(),
      Stream.mkString,
      Effect.orElseSucceed(() => ""),
      Effect.forkScoped,
    );
    const closed = handle.exitCode.pipe(
      Effect.ignore,
      Effect.andThen(Fiber.join(stderr)),
      Effect.flatMap((text) =>
        Effect.fail(sshError(classifySshFailure(text), lastLine(text) || "The connection closed.")),
      ),
    );
    const descriptor = yield* readDescriptor(localPort).pipe(
      Effect.retry(Schedule.spaced(Duration.millis(250))),
      Effect.mapError((error) => sshError("t6-stopped", error.message)),
      Effect.timeoutOrElse({
        duration: FORWARD_READY_TIMEOUT,
        orElse: () =>
          Effect.fail(sshError("t6-stopped", "The machine's Workmoor server did not answer.")),
      }),
      Effect.raceFirst(closed),
    );
    return { descriptor, closed };
  });

  const updateSaved = (
    address: string,
    change: Partial<Omit<DesktopAppSettings.SavedSshMachine, "address">>,
  ) =>
    settings
      .updateSshMachines((saved) =>
        saved.map((machine) => (machine.address === address ? { ...machine, ...change } : machine)),
      )
      .pipe(
        Effect.catch((error) =>
          logWarning("could not save an SSH machine", { address, error: error.message }),
        ),
      );

  const findSaved = (address: string) =>
    settings.getPreferences.pipe(
      Effect.map(({ sshMachines }) => sshMachines.find((machine) => machine.address === address)),
    );

  const usablePort = (preferred: number) =>
    net.canListenOnHost(preferred, LOOPBACK_HOST).pipe(
      Effect.flatMap((free) => (free ? Effect.succeed(preferred) : net.reserveLoopbackPort())),
      Effect.mapError((error) => sshError("other", error.message)),
    );

  const needsSession = Effect.fnUntraced(function* (session: Option.Option<MintedSession>) {
    if (Option.isNone(session)) return true;
    const renewAt = DateTime.subtractDuration(session.value.expiresAt, SESSION_RENEW_BEFORE);
    return DateTime.isGreaterThan(yield* DateTime.now, renewAt);
  });

  /** Holds one connection open. Only ever ends by failing. */
  const connect = Effect.fn("DesktopSshMachines.connect")(function* (
    machine: Omit<Machine, "fiber">,
    onConnected: Effect.Effect<void>,
  ) {
    const saved = yield* findSaved(machine.address);
    if (saved === undefined) return yield* sshError("other", "The machine was removed.");
    const mint = yield* needsSession(yield* Ref.get(machine.session));
    const prepared = yield* prepare(saved, { mint, replacesSessionId: saved.sessionId });
    if (Option.isSome(prepared.session)) {
      yield* Ref.set(machine.session, prepared.session);
      yield* updateSaved(machine.address, { sessionId: prepared.session.value.sessionId });
    }
    const localPort = yield* usablePort(saved.localPort);
    const { descriptor, closed } = yield* openForward(saved, localPort, prepared.port);
    if (descriptor.environmentId !== saved.environmentId) {
      return yield* sshError(
        "different-machine",
        "Another Workmoor server answers at this address now. Remove it and add it again.",
      );
    }
    if (localPort !== saved.localPort || descriptor.label !== saved.label) {
      yield* updateSaved(machine.address, { localPort, label: descriptor.label });
    }
    const session = yield* Ref.get(machine.session);
    yield* Ref.update(machine.state, (state) => ({
      ...state,
      ...endpoint(localPort),
      label: descriptor.label,
      bearerToken: Option.match(session, { onNone: () => null, onSome: ({ token }) => token }),
      status: "connected" as const,
      failure: null,
    }));
    yield* onConnected;
    // The forward outlives the server behind it, which can restart on another port.
    const watch = Effect.gen(function* () {
      while (!(yield* needsSession(yield* Ref.get(machine.session)))) {
        yield* Effect.sleep(HEALTH_INTERVAL);
        yield* readDescriptor(localPort).pipe(
          Effect.retry({ times: 1 }),
          Effect.mapError(() =>
            sshError("t6-stopped", "The machine's Workmoor server stopped answering."),
          ),
        );
      }
      return yield* sshError("other", "Renewing the session.");
    });
    return yield* Effect.raceFirst(closed, watch);
  }, Effect.scoped);

  const keepConnected = Effect.fnUntraced(function* (machine: Omit<Machine, "fiber">) {
    const attempts = yield* Ref.make(0);
    while (true) {
      const ended = yield* connect(machine, Ref.set(attempts, 0)).pipe(
        Effect.flip,
        Effect.raceFirst(Queue.take(machine.restart).pipe(Effect.as(null))),
      );
      if (ended === null) {
        yield* Ref.update(machine.state, (state) => ({ ...state, status: "connecting" as const }));
        continue;
      }
      yield* Ref.update(machine.state, (state) => ({
        ...state,
        status: "disconnected" as const,
        failure: failureOf(ended),
      }));
      const attempt = yield* Ref.getAndUpdate(attempts, (count) => count + 1);
      if (attempt === 0) {
        yield* logInfo("SSH machine disconnected", {
          address: machine.address,
          ...failureOf(ended),
        });
      }
      const seconds = Math.min(RETRY_MAX_SECONDS, RETRY_INITIAL_SECONDS * 2 ** attempt);
      yield* Effect.raceFirst(Effect.sleep(Duration.seconds(seconds)), Queue.take(machine.restart));
    }
  });

  const launch = Effect.fnUntraced(function* (
    saved: DesktopAppSettings.SavedSshMachine,
    session: Option.Option<MintedSession>,
  ) {
    const machine = {
      address: saved.address,
      target: { address: saved.address, identityFile: saved.identityFile },
      state: yield* Ref.make<DesktopSshMachine>({
        address: saved.address,
        environmentId: saved.environmentId,
        label: saved.label,
        ...endpoint(saved.localPort),
        bearerToken: null,
        status: "connecting",
        failure: null,
      }),
      session: yield* Ref.make(session),
      restart: yield* Queue.sliding<void>(1),
    };
    const fiber = yield* Effect.forkIn(keepConnected(machine), layerScope);
    yield* Ref.update(machines, (current) =>
      new Map(current).set(saved.address, { ...machine, fiber }),
    );
  });

  const fingerprintOf = (keyBase64: string) =>
    Effect.fromResult(Base64.decode(keyBase64)).pipe(
      Effect.flatMap((bytes) => digest.digest(Digest.sha256, bytes)),
      Effect.map((hash) => `SHA256:${Base64.encodeUnpadded(hash)}`),
      Effect.mapError(() => sshError("other", "The machine's host key could not be read.")),
    );

  const scanHostKey = Effect.fnUntraced(function* (target: SshTarget) {
    const config = parseSshConfig((yield* run("ssh", ["-G", "--", target.address])).stdout);
    if (config === null)
      return yield* sshError("invalid-address", "ssh could not read the address.");
    const scan = yield* run("ssh-keyscan", ["-T", "5", "-p", config.port, "--", config.host]);
    const key = pickHostKey(scan.stdout);
    if (key === null)
      return yield* sshError("unreachable", "The machine did not offer a host key.");
    return { line: key.line, fingerprint: yield* fingerprintOf(key.keyBase64) };
  });

  const trustHostKey = (line: string) =>
    fileSystem.readFileString(knownHostsPath).pipe(
      Effect.orElseSucceed(() => ""),
      Effect.flatMap((current) =>
        fileSystem.writeFileString(knownHostsPath, `${current}${line}\n`, { mode: 0o600 }),
      ),
      Effect.mapError((error) => sshError("other", error.message)),
    );

  const addMachine = Effect.fnUntraced(function* (
    input: DesktopAddSshMachineInput,
  ): Effect.fn.Return<DesktopAddSshMachineResult, SshMachineError, Scope.Scope> {
    const address = input.address.trim();
    const target = { address, identityFile: input.identityFile?.trim() || null };
    if (!isSshAddress(address)) {
      return yield* sshError("invalid-address", "Enter an address such as user@192.168.1.20.");
    }
    if ((yield* Ref.get(machines)).has(address)) {
      return yield* sshError("already-added", "This machine is already added.");
    }
    if (input.trustedFingerprint !== null) {
      const key = yield* scanHostKey(target);
      if (key.fingerprint !== input.trustedFingerprint) {
        return { status: "confirm-host", fingerprint: key.fingerprint };
      }
      yield* trustHostKey(key.line);
    }
    const attempt = yield* prepare(target, { mint: true, replacesSessionId: null }).pipe(
      Effect.result,
    );
    if (Result.isFailure(attempt)) {
      if (attempt.failure.reason !== "unknown-host" || input.trustedFingerprint !== null) {
        return yield* attempt.failure;
      }
      return { status: "confirm-host", fingerprint: (yield* scanHostKey(target)).fingerprint };
    }
    const { port, session } = attempt.success;
    const sessionId = Option.match(session, { onNone: () => null, onSome: (s) => s.sessionId });
    const revoke =
      sessionId === null
        ? Effect.void
        : runRemote(target, revokeScript(sessionId)).pipe(Effect.ignore);
    return yield* Effect.gen(function* () {
      const localPort = yield* net
        .reserveLoopbackPort()
        .pipe(Effect.mapError((error) => sshError("other", error.message)));
      const { descriptor } = yield* openForward(target, localPort, port);
      const hostEnvironmentId = yield* fileSystem
        .readFileString(environment.path.join(environment.stateDir, "environment-id"))
        .pipe(Effect.orElseSucceed(() => ""));
      if (descriptor.environmentId === hostEnvironmentId.trim()) {
        return yield* sshError("this-machine", "That address is this computer.");
      }
      const known = (yield* settings.getPreferences).sshMachines;
      if (known.some((machine) => machine.environmentId === descriptor.environmentId)) {
        return yield* sshError("already-added", "This machine is already added.");
      }
      const saved = {
        ...target,
        environmentId: descriptor.environmentId,
        label: descriptor.label,
        localPort,
        sessionId,
      };
      yield* settings
        .updateSshMachines((current) => [...current, saved])
        .pipe(Effect.mapError((error) => sshError("other", error.message)));
      yield* launch(saved, session);
      return { status: "added", label: descriptor.label } as const;
    }).pipe(Effect.tapError(() => revoke));
  });

  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const restart = (machine: Machine) => Queue.offer(machine.restart, undefined);

  yield* powerMonitor
    .onSimpleEvent("resume", () => {
      runFork(
        Ref.get(machines).pipe(
          Effect.flatMap((current) => Effect.forEach(current.values(), restart, { discard: true })),
        ),
      );
    })
    .pipe(Scope.provide(layerScope));

  return DesktopSshMachines.of({
    start: settings.getPreferences.pipe(
      Effect.flatMap(({ sshMachines }) =>
        Effect.forEach(sshMachines, (saved) => launch(saved, Option.none()), { discard: true }),
      ),
      Effect.withSpan("DesktopSshMachines.start"),
    ),
    list: Ref.get(machines).pipe(
      Effect.flatMap((current) => Effect.forEach(current.values(), ({ state }) => Ref.get(state))),
    ),
    links: Effect.gen(function* () {
      const links: Array<DeviceLink> = [];
      for (const { state, target } of (yield* Ref.get(machines)).values()) {
        const { bearerToken, environmentId, httpBaseUrl, label } = yield* Ref.get(state);
        if (bearerToken === null) continue;
        links.push({
          environmentId,
          label,
          httpBaseUrl,
          bearerToken,
          ssh: { address: target.address, args: baseArgs(target) },
        });
      }
      return links;
    }),
    add: Effect.fn("DesktopSshMachines.add")(
      addMachine,
      Effect.scoped,
      Effect.catch((error) =>
        Effect.succeed({ status: "failed" as const, failure: failureOf(error) }),
      ),
      changes.withPermits(1),
    ),
    remove: Effect.fn("DesktopSshMachines.remove")(function* (address) {
      const machine = (yield* Ref.get(machines)).get(address);
      if (machine === undefined) return;
      const saved = yield* findSaved(address);
      yield* Fiber.interrupt(machine.fiber);
      yield* settings
        .updateSshMachines((current) => current.filter((entry) => entry.address !== address))
        .pipe(Effect.orDie);
      yield* Ref.update(machines, (current) => {
        const next = new Map(current);
        next.delete(address);
        return next;
      });
      // An unreachable machine keeps the session until it expires.
      if (saved !== undefined && saved.sessionId !== null) {
        yield* runRemote(saved, revokeScript(saved.sessionId)).pipe(
          Effect.ignore,
          Effect.forkIn(layerScope),
        );
      }
    }, changes.withPermits(1)),
    reconnect: Effect.fn("DesktopSshMachines.reconnect")(function* (address) {
      const machine = (yield* Ref.get(machines)).get(address);
      if (machine === undefined) return;
      // The machine may have revoked the session, which only a new one fixes.
      yield* Ref.set(machine.session, Option.none());
      yield* restart(machine);
    }),
  });
});

export const layer = Layer.effect(DesktopSshMachines, make);
