import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { syncWorktreeIncludedFiles } from "./worktreeIncludeSync.ts";

describe("syncWorktreeIncludedFiles", () => {
  it.live(
    "copies matching local files without overwriting existing files, following symlinks, or copying node_modules",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempRoot = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t6-wt-include-" });
        const sourceRoot = path.join(tempRoot, "source");
        const targetRoot = path.join(tempRoot, "worktree");
        const outsideSecret = path.join(tempRoot, "outside-secret.env");

        yield* fileSystem.makeDirectory(path.join(sourceRoot, "config"), { recursive: true });
        yield* fileSystem.makeDirectory(path.join(sourceRoot, "node_modules", "pkg"), {
          recursive: true,
        });
        yield* fileSystem.makeDirectory(targetRoot, { recursive: true });

        yield* fileSystem.writeFileString(outsideSecret, "OUTSIDE_SECRET=1\n");
        yield* fileSystem.writeFileString(path.join(sourceRoot, ".env.local"), "API_KEY=secret\n");
        yield* fileSystem.writeFileString(path.join(sourceRoot, "config", "local.json"), '{"a":1}');
        yield* fileSystem.writeFileString(
          path.join(sourceRoot, "config", "skip.json"),
          '{"skip":true}',
        );
        yield* fileSystem.writeFileString(
          path.join(sourceRoot, "node_modules", "pkg", ".env.local"),
          "SHOULD_SKIP",
        );
        yield* fileSystem.symlink(outsideSecret, path.join(sourceRoot, "config", "linked.json"));
        yield* fileSystem.writeFileString(path.join(targetRoot, ".env.local"), "EXISTING=1\n");

        const copied = yield* syncWorktreeIncludedFiles({
          sourceRoot,
          targetWorktreePath: targetRoot,
          patterns: [".env.local", "config/*.json", "!config/skip.json"],
          fileSystem,
          path,
        });

        expect(copied).toEqual(["config/local.json"]);
        expect(yield* fileSystem.readFileString(path.join(targetRoot, ".env.local"))).toBe(
          "EXISTING=1\n",
        );
        expect(
          yield* fileSystem.readFileString(path.join(targetRoot, "config", "local.json")),
        ).toBe('{"a":1}');
        expect(yield* fileSystem.exists(path.join(targetRoot, "config", "skip.json"))).toBe(false);
        expect(yield* fileSystem.exists(path.join(targetRoot, "config", "linked.json"))).toBe(
          false,
        );
        expect(
          yield* fileSystem.exists(path.join(targetRoot, "node_modules", "pkg", ".env.local")),
        ).toBe(false);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "reads repo .worktreeinclude and copies only gitignored matching files in Git repositories",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempRoot = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t6-wt-include-git-",
        });
        const sourceRoot = path.join(tempRoot, "repo");
        const targetRoot = path.join(tempRoot, "worktree");
        yield* fileSystem.makeDirectory(path.join(sourceRoot, "nested"), { recursive: true });
        yield* fileSystem.makeDirectory(targetRoot, { recursive: true });

        const vcsLayer = VcsProcess.layer.pipe(
          Layer.provide(ServerConfig.layerTest(tempRoot, tempRoot)),
          Layer.provide(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const vcs = yield* VcsProcess.VcsProcess;
          const runGit = (args: ReadonlyArray<string>) =>
            vcs.run({
              operation: "test-git",
              command: "git",
              args,
              cwd: sourceRoot,
            });

          yield* runGit(["init"]);
          yield* fileSystem.writeFileString(
            path.join(sourceRoot, ".gitignore"),
            ".env.local\n.env.secret\nnested/*.local\n",
          );
          yield* fileSystem.writeFileString(
            path.join(sourceRoot, ".worktreeinclude"),
            "# Claude Code standard .worktreeinclude\n.env.*\n!.env.secret\nnested/*.local\ntracked.txt\nuntracked-not-ignored.txt\n",
          );
          yield* fileSystem.writeFileString(path.join(sourceRoot, ".env.local"), "LOCAL=1\n");
          yield* fileSystem.writeFileString(path.join(sourceRoot, ".env.secret"), "SECRET=1\n");
          yield* fileSystem.writeFileString(
            path.join(sourceRoot, "nested", "dev.local"),
            "NESTED=1\n",
          );
          yield* fileSystem.writeFileString(path.join(sourceRoot, "tracked.txt"), "TRACKED=1\n");
          yield* fileSystem.writeFileString(
            path.join(sourceRoot, "untracked-not-ignored.txt"),
            "UNTRACKED=1\n",
          );
          yield* runGit(["add", ".gitignore", ".worktreeinclude", "tracked.txt"]);

          const copied = yield* syncWorktreeIncludedFiles({
            sourceRoot,
            targetWorktreePath: targetRoot,
            patterns: [],
            fileSystem,
            path,
          });

          expect([...copied].toSorted()).toEqual([".env.local", "nested/dev.local"]);
          expect(yield* fileSystem.exists(path.join(targetRoot, ".env.secret"))).toBe(false);
          expect(yield* fileSystem.exists(path.join(targetRoot, "tracked.txt"))).toBe(false);
          expect(yield* fileSystem.exists(path.join(targetRoot, "untracked-not-ignored.txt"))).toBe(
            false,
          );
        }).pipe(Effect.provide(vcsLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
