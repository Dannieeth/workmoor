import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { CommandId, ProjectId } from "@t6tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import migration190 from "../persistence/Migrations/190_ProjectLifecycleHooks.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as ProjectLifecycleHookService from "./ProjectLifecycleHookService.ts";
import * as ProjectService from "./ProjectService.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";

const layerEnrichment = ProjectEnrichmentService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: () => Effect.succeed(null),
      }),
      Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
        invalidate: () => Effect.void,
        resolvePath: () => Effect.succeed(null),
      }),
    ),
  ),
);

const makeTestLayer = (baseDir: string) =>
  ProjectLifecycleHookService.layer.pipe(
    Layer.provideMerge(ProcessRunner.layer),
    Layer.provideMerge(ProjectionStore.layer),
    Layer.provideMerge(RuntimeLayer.layerProjectService),
    Layer.provideMerge(layerEnrichment),
    Layer.provideMerge(WorkspacePaths.layer),
    Layer.provideMerge(
      GitWorkflow.layerGitOnly.pipe(
        Layer.provide(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer))),
      ),
    ),
    Layer.provideMerge(GitVcsDriver.layer.pipe(Layer.provide(VcsProcess.layer))),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provideMerge(ServerConfig.layerTest(baseDir, baseDir)),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

describe("ProjectLifecycleHookService", () => {
  it.live(
    "blocks unapproved hooks, enforces SHA-256 approval, executes approved hooks, and re-blocks on mutation",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempRoot = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t6-hooks-" });
        const projectId = ProjectId.make("proj-hooks-1");

        yield* Effect.gen(function* () {
          yield* migration190;
          const projects = yield* ProjectService.ProjectService;
          const hooks = yield* ProjectLifecycleHookService.ProjectLifecycleHookService;

          yield* projects.create({
            commandId: CommandId.make("cmd-proj-hooks-create"),
            projectId,
            title: "Hooks Demo",
            workspaceRoot: tempRoot,
          });

          const t6Path = path.join(tempRoot, "t6.json");
          yield* fileSystem.writeFileString(
            t6Path,
            JSON.stringify({
              lifecycleHooks: [
                {
                  id: "verify-after-run",
                  event: "afterRun",
                  command: "echo hook-ok",
                },
              ],
            }),
          );

          // Unapproved hook is NEVER executed.
          const beforeRun = yield* hooks.runForEvent({
            projectId,
            event: "afterRun",
            cwd: tempRoot,
          });
          expect(beforeRun).toHaveLength(1);
          expect(beforeRun[0]?.executed).toBe(false);
          expect(beforeRun[0]?.approved).toBe(false);

          const listed = yield* hooks.list({ projectId });
          const sha = listed.hooks[0]!.commandSha256;

          // Wrong SHA-256 is rejected (TOCTOU protection).
          const wrongHash = yield* hooks
            .approve({
              projectId,
              hookId: "verify-after-run",
              commandSha256: "deadbeef",
            })
            .pipe(Effect.flip);
          expect(wrongHash.code).toBe("hash_mismatch");

          // Exact SHA-256 approves and executes cleanly.
          const approved = yield* hooks.approve({
            projectId,
            hookId: "verify-after-run",
            commandSha256: sha,
          });
          expect(approved.approved).toBe(true);

          const afterRun = yield* hooks.runForEvent({
            projectId,
            event: "afterRun",
            cwd: tempRoot,
          });
          expect(afterRun[0]?.executed).toBe(true);
          expect(afterRun[0]?.exitCode).toBe(0);
          expect(afterRun[0]?.stdout.trim()).toBe("hook-ok");

          // Mutating the command in t6.json immediately invalidates prior approval.
          yield* fileSystem.writeFileString(
            t6Path,
            JSON.stringify({
              lifecycleHooks: [
                {
                  id: "verify-after-run",
                  event: "afterRun",
                  command: "echo tampered",
                },
              ],
            }),
          );
          const afterTamper = yield* hooks.runForEvent({
            projectId,
            event: "afterRun",
            cwd: tempRoot,
          });
          expect(afterTamper[0]?.executed).toBe(false);
          expect(afterTamper[0]?.approved).toBe(false);
        }).pipe(Effect.provide(makeTestLayer(tempRoot)));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
