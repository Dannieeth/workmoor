import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { CommandId, ProjectId, ThreadId } from "@t6tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES } from "../provider/CodexDeveloperInstructions.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ProjectContextService from "./ProjectContextService.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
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
  ProjectContextService.layer.pipe(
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

describe("ProjectContextService", () => {
  it.live(
    "stores project context in stateDir without polluting the repo and caps prompt blocks under Codex's 4KB limit",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempRoot = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t6-proj-ctx-" });
        const workspaceRoot = path.join(tempRoot, "repo");
        yield* fileSystem.makeDirectory(path.join(workspaceRoot, ".claude", "rules"), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(path.join(workspaceRoot, "AGENTS.md"), "# Repo Rules\n");
        yield* fileSystem.writeFileString(
          path.join(workspaceRoot, ".claude", "rules", "testing.md"),
          "# Test Rules\n",
        );

        const projectId = ProjectId.make("proj-ctx-1");

        yield* Effect.gen(function* () {
          const projects = yield* ProjectService.ProjectService;
          const context = yield* ProjectContextService.ProjectContextService;

          yield* projects.create({
            commandId: CommandId.make("cmd-proj-ctx-create"),
            projectId,
            title: "Demo",
            workspaceRoot,
            useGlobalContext: true,
          });

          const updated = yield* context.updateInstructions({
            projectId,
            instructions: "Always prefer Effect services. ".repeat(120),
            globalInstructions: "Reply concisely.",
          });
          expect(updated.repoInstructionFiles.map((file) => file.relativePath)).toEqual([
            "AGENTS.md",
            ".claude/rules/testing.md",
          ]);

          const withMem = yield* context.upsertMemory({
            projectId,
            title: "Use GPT for backend and Antigravity for UI",
            summary:
              "Assign backend implementation workers to GPT and design/research to Antigravity.",
            content: "Full convention details for multi-model worker dispatch.",
            pinned: true,
            source: "coordinator",
            sourceThreadId: ThreadId.make("thread-coord"),
          });
          expect(withMem.memories).toHaveLength(1);

          const withFile = yield* context.addFile({
            projectId,
            kind: "knowledge",
            name: "prd.md",
            content: "# PRD\nSplit pane workspace.\n",
            summary: "Product requirements",
          });
          expect(withFile.files).toHaveLength(1);

          const promptBlock = yield* context.compilePromptBlock(projectId);
          expect(promptBlock).toContain("<project_context>");
          expect(promptBlock).toContain("</project_context>");
          expect(promptBlock).toContain("Use GPT for backend and Antigravity for UI");
          expect(promptBlock).toContain("prd.md");
          expect(new TextEncoder().encode(promptBlock).length).toBeLessThan(
            CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
          );

          // Verify zero extra files were written inside the git repository root.
          const repoEntries = yield* fileSystem.readDirectory(workspaceRoot);
          expect(repoEntries.sort()).toEqual([".claude", "AGENTS.md"]);

          // Verify MEMORY.md index exists under stateDir/project-contexts/<projectId>/memory/MEMORY.md.
          const memoryIndex = yield* fileSystem.readFileString(
            path.join(updated.storagePath, "memory", "MEMORY.md"),
          );
          expect(memoryIndex).toContain("Use GPT for backend and Antigravity for UI");

          // Two Chinese-titled memories with overlapping ASCII substrings must not overwrite each other.
          const firstCn = yield* context.upsertMemory({
            projectId,
            title: "数据库 API 约定",
            summary: "SQLite 写路径使用事务",
            content: "详细规范 A",
          });
          const secondCn = yield* context.upsertMemory({
            projectId,
            title: "API 错误处理",
            summary: "统一返回结构化错误码",
            content: "详细规范 B",
          });
          expect(firstCn.memories).toHaveLength(2);
          expect(secondCn.memories).toHaveLength(3);
          const cnTitles = secondCn.memories.map((entry) => entry.title);
          expect(cnTitles).toContain("数据库 API 约定");
          expect(cnTitles).toContain("API 错误处理");

          // Corrupted manifest.json must fail safely instead of silently wiping stored entries.
          yield* fileSystem.writeFileString(
            path.join(updated.storagePath, "manifest.json"),
            "{not valid json",
          );
          const readCorrupt = yield* context.read({ projectId }).pipe(Effect.exit);
          expect(readCorrupt._tag).toBe("Failure");
          const writeCorrupt = yield* context
            .upsertMemory({
              projectId,
              title: "Should fail",
              summary: "Must not overwrite corrupt manifest",
              content: "No-op",
            })
            .pipe(Effect.exit);
          expect(writeCorrupt._tag).toBe("Failure");
        }).pipe(Effect.provide(makeTestLayer(tempRoot)));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
