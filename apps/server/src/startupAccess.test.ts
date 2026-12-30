import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpServer from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";

import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as ServerConfig from "./config.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as Sqlite from "./persistence/Sqlite.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import * as ServerSettings from "./serverSettings.ts";
import { headlessServeOutput, loopbackUrlHostForAddress } from "./startupAccess.ts";

it("targets the bound interface when the listener binds a specific address", () => {
  const hostFor = (ip: string) =>
    loopbackUrlHostForAddress(NetAddress.inetAddressFromIpStringUnsafe(ip, 3773));

  expect(hostFor("0.0.0.0")).toBe("127.0.0.1");
  expect(hostFor("::")).toBe("127.0.0.1");
  expect(hostFor("::1")).toBe("[::1]");
  expect(hostFor("127.0.0.1")).toBe("127.0.0.1");
  expect(hostFor("127.0.0.2")).toBe("127.0.0.2");
  expect(hostFor("100.101.102.103")).toBe("100.101.102.103");
});

describe("headlessServeOutput", () => {
  const layerHttpServer = Layer.succeed(
    HttpServer.HttpServer,
    HttpServer.make({
      address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
      serve: () => Effect.void,
    }),
  );

  const layerHeadlessServe = (options?: {
    readonly configOverrides?: Partial<ServerConfig.ServerConfig["Service"]>;
    readonly onCredentialIssued?: (credential: string) => void;
  }) => {
    const layerConfig = Layer.effect(
      ServerConfig.ServerConfig,
      Effect.map(ServerConfig.ServerConfig, (config) => ({
        ...config,
        ...options?.configOverrides,
      })),
    ).pipe(
      Layer.provide(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "t6code-startup-access-test-",
        }).pipe(Layer.provide(NodeServices.layer)),
      ),
    );
    const layerAuth = Layer.effect(
      EnvironmentAuth.EnvironmentAuth,
      Effect.map(EnvironmentAuth.EnvironmentAuth, (real) =>
        EnvironmentAuth.EnvironmentAuth.of({
          ...real,
          issueStartupPairingCredential: () =>
            real.issueStartupPairingCredential().pipe(
              Effect.tap((issued) =>
                Effect.sync(() => {
                  options?.onCredentialIssued?.(issued.credential);
                }),
              ),
            ),
        }),
      ),
    ).pipe(
      Layer.provide(EnvironmentAuth.layer),
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(Sqlite.layerMemory),
      Layer.provide(ServerSecretStore.layer),
      Layer.provide(ServerEnvironment.layerIdentity),
      Layer.provideMerge(layerConfig),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    return Layer.mergeAll(layerAuth, layerHttpServer, NodeServices.layer);
  };

  const expectIssuedCredentialInOutput = (
    text: string,
    expectedOrigin: string,
    issuedCredentials: ReadonlyArray<string>,
  ) => {
    expect(issuedCredentials).toHaveLength(1);
    const credential = issuedCredentials[0]!;
    const tokenMatch = /^Token: (.+)$/m.exec(text);
    const pairingUrlMatch = /^Pairing URL: (\S+)$/m.exec(text);
    expect(tokenMatch?.[1]).toBe(credential);
    expect(pairingUrlMatch?.[1]).toBeDefined();
    const pairingUrl = new URL(pairingUrlMatch![1]!);
    expect(pairingUrl.origin).toBe(expectedOrigin);
    expect(pairingUrl.pathname).toBe("/pair");
    expect(new URLSearchParams(pairingUrl.hash.slice(1)).get("token")).toBe(credential);
  };

  const output = (configOverrides: Partial<ServerConfig.ServerConfig["Service"]> = {}) => {
    const issuedCredentials: Array<string> = [];
    return Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const text = yield* headlessServeOutput();
      const issued = (yield* auth.listPairingLinks({ excludeSubjects: [] })).length;
      return { text, issued, issuedCredentials };
    }).pipe(
      Effect.provide(
        layerHeadlessServe({
          configOverrides,
          onCredentialIssued: (credential) => void issuedCredentials.push(credential),
        }),
      ),
    );
  };

  it.effect("prints pairing details for a server run in a terminal", () =>
    Effect.gen(function* () {
      const { text, issued, issuedCredentials } = yield* output();
      expect(issued).toBe(1);
      expectIssuedCredentialInOutput(text, "http://127.0.0.1:3773", issuedCredentials);
    }),
  );
});
