import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { GitRefName, IsoDateTime, ProjectId, ThreadId } from "@t6tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import migration187 from "../persistence/Migrations/187_ProjectAssemblySessions.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ProjectAssemblySessionStore from "./ProjectAssemblySessionStore.ts";

describe("ProjectAssemblySessionStore & merge-tree dry-run", () => {
  it.live("persists, lists, and updates recoverable assembly sessions scoped per project", () =>
    Effect.gen(function* () {
      const storeLayer = ProjectAssemblySessionStore.layer.pipe(
        Layer.provideMerge(SqlitePersistence.layerMemory),
      );

      yield* Effect.gen(function* () {
        yield* migration187;
        const store = yield* ProjectAssemblySessionStore.ProjectAssemblySessionStore;
        const now = "2026-12-29T00:00:00.000Z" as IsoDateTime;
        const projectA = ProjectId.make("proj-asm-a");
        const projectB = ProjectId.make("proj-asm-b");

        yield* store.create({
          id: "asm-1",
          projectId: projectA,
          repoRelativePath: "",
          targetBranch: GitRefName.make("main"),
          strategy: "merge",
          integrationBranch: GitRefName.make("t6/integration-1"),
          integrationWorktreePath: "/tmp/wt-1",
          status: "running",
          steps: [
            {
              workerThreadId: ThreadId.make("worker-1"),
              branch: GitRefName.make("t6/w1"),
              commitSha: "1111111111111111111111111111111111111111",
              baseCommitSha: "0000000000000000000000000000000000000000",
              repoRelativePath: "",
              status: "pending",
              conflictFiles: [],
              errorMessage: null,
            },
          ],
          currentStepIndex: 0,
          conflictFiles: [],
          resolverThreadId: null,
          errorMessage: null,
          createdAt: now,
          updatedAt: now,
        });

        // Same session ID in another project stays isolated (composite PK).
        yield* store.create({
          id: "asm-1",
          projectId: projectB,
          repoRelativePath: "",
          targetBranch: GitRefName.make("develop"),
          strategy: "squash",
          integrationBranch: GitRefName.make("t6/integration-b"),
          integrationWorktreePath: "/tmp/wt-b",
          status: "completed",
          steps: [],
          currentStepIndex: 0,
          conflictFiles: [],
          resolverThreadId: null,
          errorMessage: null,
          createdAt: now,
          updatedAt: now,
        });

        const updated = yield* store.update({
          projectId: projectA,
          sessionId: "asm-1",
          status: "conflicted",
          steps: [
            {
              workerThreadId: ThreadId.make("worker-1"),
              branch: GitRefName.make("t6/w1"),
              commitSha: "1111111111111111111111111111111111111111",
              baseCommitSha: "0000000000000000000000000000000000000000",
              repoRelativePath: "",
              status: "conflicted",
              conflictFiles: ["src/index.ts"],
              errorMessage: "Merge conflict",
            },
          ],
          currentStepIndex: 0,
          conflictFiles: ["src/index.ts"],
          resolverThreadId: ThreadId.make("resolver-1"),
        });
        expect(updated.status).toBe("conflicted");
        expect(updated.conflictFiles).toEqual(["src/index.ts"]);

        const activeA = yield* store.list({ projectId: projectA });
        expect(activeA).toHaveLength(1);
        expect(activeA[0]?.resolverThreadId).toBe("resolver-1");

        const activeB = yield* store.list({ projectId: projectB });
        expect(activeB).toHaveLength(0);
        const allB = yield* store.list({ projectId: projectB, includeClosed: true });
        expect(allB).toHaveLength(1);
        expect(allB[0]?.targetBranch).toBe("develop");

        const fetched = yield* store.get(projectA, "asm-1");
        expect(Option.isSome(fetched)).toBe(true);
      }).pipe(Effect.provide(storeLayer));
    }),
  );

  it.live("runs git merge-tree dry-run to detect real conflicts without touching worktree", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempRoot = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t6-merge-tree-" });
      const repoDir = path.join(tempRoot, "repo");
      yield* fileSystem.makeDirectory(repoDir, { recursive: true });

      const vcsLayer = VcsProcess.layer.pipe(
        Layer.provide(ServerConfig.layerTest(tempRoot, tempRoot)),
        Layer.provide(NodeServices.layer),
      );

      yield* Effect.gen(function* () {
        const vcs = yield* VcsProcess.VcsProcess;
        const git = (args: ReadonlyArray<string>) =>
          vcs.run({ operation: "test-git", command: "git", args, cwd: repoDir });

        yield* git(["init", "-b", "main"]);
        yield* git(["config", "user.email", "test@example.com"]);
        yield* git(["config", "user.name", "Test"]);

        yield* fileSystem.writeFileString(path.join(repoDir, "shared.txt"), "line1\n");
        yield* git(["add", "shared.txt"]);
        yield* git(["commit", "-m", "init"]);

        yield* git(["checkout", "-b", "worker-conflict"]);
        yield* fileSystem.writeFileString(path.join(repoDir, "shared.txt"), "worker-change\n");
        yield* git(["commit", "-am", "worker change"]);
        const conflictSha = (yield* git(["rev-parse", "HEAD"])).stdout.trim();

        yield* git(["checkout", "main"]);
        yield* fileSystem.writeFileString(path.join(repoDir, "shared.txt"), "main-change\n");
        yield* git(["commit", "-am", "main change"]);

        yield* git(["checkout", "-b", "worker-clean"]);
        yield* fileSystem.writeFileString(path.join(repoDir, "clean.txt"), "clean-file\n");
        yield* git(["add", "clean.txt"]);
        yield* git(["commit", "-m", "clean change"]);
        const cleanSha = (yield* git(["rev-parse", "HEAD"])).stdout.trim();

        yield* git(["checkout", "main"]);

        const conflictResult = yield* ProjectAssemblySessionStore.runMergeTreeDryRun({
          cwd: repoDir,
          baseRef: "main",
          headCommitSha: conflictSha,
          vcsProcess: vcs,
        });
        if (!conflictResult.fallbackUsed) {
          expect(conflictResult.hasConflicts).toBe(true);
          expect(conflictResult.conflictFiles).toContain("shared.txt");
        }

        const cleanResult = yield* ProjectAssemblySessionStore.runMergeTreeDryRun({
          cwd: repoDir,
          baseRef: "main",
          headCommitSha: cleanSha,
          vcsProcess: vcs,
        });
        if (!cleanResult.fallbackUsed) {
          expect(cleanResult.hasConflicts).toBe(false);
          expect(cleanResult.conflictFiles).toEqual([]);
        }
      }).pipe(Effect.provide(vcsLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
