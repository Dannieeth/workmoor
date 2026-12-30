import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { loadPathScopedRules, parseClaudeRuleFrontmatter } from "./projectPathRules.ts";

describe("projectPathRules", () => {
  it("parses YAML frontmatter paths and globs", () => {
    const parsed = parseClaudeRuleFrontmatter(`---
paths:
  - apps/server/**
  - "packages/contracts/**"
---
Use Effect.fn for server services.
`);
    expect(parsed.paths).toEqual(["apps/server/**", "packages/contracts/**"]);
    expect(parsed.body).toBe("Use Effect.fn for server services.");
  });

  it.live(
    "loads matching .claude/rules/*.md and nested CLAUDE.md from worktree without symlinks",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempRoot = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t6-path-rules-" });
        const worktree = path.join(tempRoot, "wt");
        const outside = path.join(tempRoot, "outside.md");

        yield* fileSystem.makeDirectory(path.join(worktree, ".claude", "rules"), {
          recursive: true,
        });
        yield* fileSystem.makeDirectory(path.join(worktree, "apps", "server", "src"), {
          recursive: true,
        });
        yield* fileSystem.makeDirectory(path.join(worktree, "apps", "web"), { recursive: true });

        yield* fileSystem.writeFileString(outside, "OUTSIDE_LEAK");
        yield* fileSystem.writeFileString(
          path.join(worktree, ".claude", "rules", "01-global.md"),
          "Global repo rule for every worker.",
        );
        yield* fileSystem.writeFileString(
          path.join(worktree, ".claude", "rules", "02-server.md"),
          `---
paths:
  - apps/server/**
---
Server Effect rules.`,
        );
        yield* fileSystem.writeFileString(
          path.join(worktree, ".claude", "rules", "03-web.md"),
          `---
paths:
  - apps/web/**
---
Web React rules.`,
        );
        yield* fileSystem.symlink(outside, path.join(worktree, ".claude", "rules", "04-linked.md"));
        yield* fileSystem.writeFileString(
          path.join(worktree, "apps", "server", "CLAUDE.md"),
          "Nested server CLAUDE instructions.",
        );
        yield* fileSystem.writeFileString(
          path.join(worktree, "apps", "web", "CLAUDE.md"),
          "Nested web CLAUDE instructions.",
        );

        const loaded = yield* loadPathScopedRules({
          worktreeRoot: worktree,
          ownedPaths: ["apps/server/src/project/**"],
          fileSystem,
          path,
        });

        expect(loaded.map((r) => r.relativePath)).toEqual([
          ".claude/rules/01-global.md",
          ".claude/rules/02-server.md",
          "apps/server/CLAUDE.md",
        ]);
        expect(loaded.some((r) => r.body.includes("OUTSIDE_LEAK"))).toBe(false);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
