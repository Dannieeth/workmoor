import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { CommandId, ProjectId, ThreadId } from "@t6tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import migration188 from "../persistence/Migrations/188_ProjectMemoryCandidates.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ProjectContextService from "./ProjectContextService.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as ProjectMemoryCandidateService from "./ProjectMemoryCandidateService.ts";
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
  ProjectMemoryCandidateService.layer.pipe(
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

describe("ProjectMemoryCandidateService", () => {
  it.live(
    "dedupes proposed candidates, promotes on approval, and rejects without writing context",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const tempRoot = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t6-mem-cand-" });
        const projectId = ProjectId.make("proj-mem-1");

        yield* Effect.gen(function* () {
          yield* migration188;
          const projects = yield* ProjectService.ProjectService;
          const candidates = yield* ProjectMemoryCandidateService.ProjectMemoryCandidateService;
          const context = yield* ProjectContextService.ProjectContextService;

          yield* projects.create({
            commandId: CommandId.make("cmd-proj-mem-create"),
            projectId,
            title: "Memory Candidate Demo",
            workspaceRoot: tempRoot,
          });

          // Proposing identical content twice returns the exact same deduped candidate.
          const first = yield* candidates.propose({
            projectId,
            title: "JWT Header Convention",
            summary: "Always read bearer tokens from Authorization header.",
            content: "Do not fall back to query-string tokens.",
            sourceKind: "worker_complete",
            sourceThreadId: ThreadId.make("worker-1"),
          });
          const duplicate = yield* candidates.propose({
            projectId,
            title: "  jwt header convention ",
            summary: "Always read bearer tokens from Authorization header.",
            content: "Do not fall back to query-string tokens.",
            sourceKind: "worker_complete",
          });
          expect(first.status).toBe("pending");
          expect(duplicate.id).toBe(first.id);

          // Before approval, shared project memories remain empty (pending-by-default invariant).
          const beforeSnap = yield* context.read({ projectId });
          expect(beforeSnap.memories).toHaveLength(0);

          const approved = yield* candidates.review({
            projectId,
            candidateId: first.id,
            decision: "approve",
            pinned: true,
          });
          expect(approved.candidate.status).toBe("approved");
          expect(approved.approvedMemoryId).not.toBeNull();

          const afterSnap = yield* context.read({ projectId });
          expect(afterSnap.memories).toHaveLength(1);
          expect(afterSnap.memories[0]?.pinned).toBe(true);

          // Second candidate rejected must NOT write into shared memories.
          const second = yield* candidates.propose({
            projectId,
            title: "Unverified hunch",
            summary: "Maybe cache responses forever.",
            content: "Should be rejected.",
            sourceKind: "worker_complete",
          });
          const rejected = yield* candidates.review({
            projectId,
            candidateId: second.id,
            decision: "reject",
          });
          expect(rejected.candidate.status).toBe("rejected");
          expect(rejected.approvedMemoryId).toBeNull();

          const finalSnap = yield* context.read({ projectId });
          expect(finalSnap.memories).toHaveLength(1);

          // P1-7: Rejected candidates cannot be approved later and must never leak into shared memories.
          const illegalApprove = yield* candidates
            .review({
              projectId,
              candidateId: second.id,
              decision: "approve",
            })
            .pipe(Effect.flip);
          expect(illegalApprove.code).toBe("invalid_state");
          expect((yield* context.read({ projectId })).memories).toHaveLength(1);

          // Structured extraction helper recognizes explicit durable lines and skips noise.
          expect(
            ProjectMemoryCandidateService.extractMemoryCandidateFromWorkerSummary({
              taskTitle: "Auth",
              summary: "Finished editing 2 files and tests pass.",
            }),
          ).toBeNull();
          const extracted = ProjectMemoryCandidateService.extractMemoryCandidateFromWorkerSummary({
            taskTitle: "Auth",
            summary:
              "Implemented refresh rotation.\nConvention: Refresh tokens expire after 7 days.",
          });
          expect(extracted?.summary).toContain("Refresh tokens expire after 7 days");
        }).pipe(Effect.provide(makeTestLayer(tempRoot)));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
