import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { CommandId, NonNegativeInt, PositiveInt, ProjectId } from "@t6tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import migration189 from "../persistence/Migrations/189_ProjectKnowledgeFts.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ProjectContextService from "./ProjectContextService.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as ProjectKnowledgeSearchService from "./ProjectKnowledgeSearchService.ts";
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
  ProjectKnowledgeSearchService.layer.pipe(
    Layer.provideMerge(ProjectContextService.layer),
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

describe("ProjectKnowledgeSearchService", () => {
  it.live("indexes memories and knowledge files with CJK FTS5 search and chunked reads", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const tempRoot = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t6-kb-fts-" });
      const projectId = ProjectId.make("proj-kb-1");

      yield* Effect.gen(function* () {
        yield* migration189;
        const projects = yield* ProjectService.ProjectService;
        const context = yield* ProjectContextService.ProjectContextService;
        const kb = yield* ProjectKnowledgeSearchService.ProjectKnowledgeSearchService;

        yield* projects.create({
          commandId: CommandId.make("cmd-proj-kb-create"),
          projectId,
          title: "KB Demo",
          workspaceRoot: tempRoot,
        });

        yield* context.upsertMemory({
          projectId,
          title: "鉴权规范",
          summary: "所有写接口必须校验权限范围",
          content: "鉴权中间件统一读取 Bearer 令牌，禁止使用 URL 查询参数传递密钥。",
          pinned: true,
        });

        const longDoc = `${"Architecture overview paragraph.\n".repeat(45)}\nKEYSTONE_TOKEN_LIMIT=4096\n`;
        yield* context.addFile({
          projectId,
          kind: "knowledge",
          name: "architecture.md",
          content: longDoc,
          summary: "System architecture notes",
        });

        // 2-character CJK search hits memory via CJK bigram index.
        const cjkRes = yield* kb.search({ projectId, query: "鉴权" });
        expect(cjkRes.hits.length).toBeGreaterThan(0);
        expect(cjkRes.hits[0]?.kind).toBe("memory");

        // English token deep inside a multi-chunk file hits the right chunk.
        const engRes = yield* kb.search({
          projectId,
          query: "KEYSTONE_TOKEN_LIMIT",
          kinds: ["knowledge"],
        });
        expect(engRes.hits).toHaveLength(1);
        expect(engRes.hits[0]?.entryId).toBe("architecture.md");
        expect(engRes.hits[0]?.byteOffset).toBeGreaterThan(0);

        // Segmented byte-offset chunk read pages through the file cleanly.
        const firstPage = yield* kb.readChunk({
          projectId,
          kind: "knowledge",
          id: "architecture.md",
          offsetBytes: NonNegativeInt.make(0),
          limitBytes: PositiveInt.make(512),
        });
        expect(firstPage.hasMore).toBe(true);
        expect(firstPage.nextOffsetBytes).toBe(512);

        const secondPage = yield* kb.readChunk({
          projectId,
          kind: "knowledge",
          id: "architecture.md",
          offsetBytes: firstPage.nextOffsetBytes!,
          limitBytes: PositiveInt.make(4096),
        });
        expect(secondPage.content).toContain("KEYSTONE_TOKEN_LIMIT=4096");
        expect(secondPage.hasMore).toBe(false);

        // P1-5: Files larger than 256 KB preview limit are still fully indexed and chunk-readable on valid UTF-8 boundaries.
        const largeTailMarker = "DEEP_TAIL_MARKER_BEYOND_256KB";
        const largeDoc = `${"中文架构说明段落。".repeat(12_000)}\n${largeTailMarker}\n`;
        expect(new TextEncoder().encode(largeDoc).length).toBeGreaterThan(260_000);
        yield* context.addFile({
          projectId,
          kind: "knowledge",
          name: "large-spec.md",
          content: largeDoc,
          summary: "Large specification beyond 256 KB preview cap",
        });

        const deepHit = yield* kb.search({
          projectId,
          query: largeTailMarker,
          kinds: ["knowledge"],
        });
        expect(deepHit.hits).toHaveLength(1);
        expect(deepHit.hits[0]?.entryId).toBe("large-spec.md");
        expect(deepHit.hits[0]?.byteOffset).toBeGreaterThan(256_000);

        const deepChunk = yield* kb.readChunk({
          projectId,
          kind: "knowledge",
          id: "large-spec.md",
          offsetBytes: deepHit.hits[0]!.byteOffset,
          limitBytes: PositiveInt.make(2048),
        });
        expect(deepChunk.content).toContain(largeTailMarker);
        expect(deepChunk.content).not.toContain("\uFFFD");

        // P1-6: Kind filter runs BEFORE SQL LIMIT so lower-ranked kinds are never crowded out.
        yield* context.addFile({
          projectId,
          kind: "artifact",
          name: "token-report.md",
          content: "KEYSTONE_TOKEN_LIMIT artifact summary.",
        });
        const artifactOnly = yield* kb.search({
          projectId,
          query: "KEYSTONE_TOKEN_LIMIT",
          kinds: ["artifact"],
          limit: PositiveInt.make(1),
        });
        expect(artifactOnly.hits).toHaveLength(1);
        expect(artifactOnly.hits[0]?.kind).toBe("artifact");
      }).pipe(Effect.provide(makeTestLayer(tempRoot)));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
