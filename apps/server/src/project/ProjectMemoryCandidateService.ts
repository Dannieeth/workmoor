import { IsoDateTime, type ProjectId, type ThreadId } from "@t6tools/contracts/baseSchemas";
import {
  ProjectMemoryCandidateError,
  type ProjectMemoryCandidate,
  type ProjectMemoryCandidateListInput,
  type ProjectMemoryCandidateListResult,
  type ProjectMemoryCandidateProposeInput,
  type ProjectMemoryCandidateReviewInput,
  type ProjectMemoryCandidateReviewResult,
  type ProjectMemoryCandidateSourceKind,
  type ProjectMemoryCandidateStatus,
} from "@t6tools/contracts/projectMemoryCandidate";
import * as KeyedLock from "@t6tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Synchronous SHA-256 content digest & UUID generation for deduplication.
import * as NodeCrypto from "node:crypto";

import * as ProjectContextService from "./ProjectContextService.ts";

interface MemoryCandidateRow {
  readonly project_id: string;
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly content: string;
  readonly status: string;
  readonly source_kind: string;
  readonly source_thread_id: string | null;
  readonly dedupe_hash: string;
  readonly approved_memory_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

function decodeCandidateRow(row: MemoryCandidateRow): ProjectMemoryCandidate {
  return {
    id: row.id,
    projectId: row.project_id as ProjectId,
    title: row.title,
    summary: row.summary,
    content: row.content,
    status: row.status as ProjectMemoryCandidateStatus,
    sourceKind: row.source_kind as ProjectMemoryCandidateSourceKind,
    sourceThreadId: row.source_thread_id as ThreadId | null,
    dedupeHash: row.dedupe_hash,
    approvedMemoryId: row.approved_memory_id,
    createdAt: row.created_at as IsoDateTime,
    updatedAt: row.updated_at as IsoDateTime,
  };
}

export function computeMemoryCandidateHash(
  title: string,
  summary: string,
  content: string,
): string {
  const normalized = [title, summary, content]
    .map((part) => part.trim().replace(/\s+/g, " ").toLowerCase())
    .join("\n---\n");
  return NodeCrypto.createHash("sha256").update(normalized, "utf8").digest("hex");
}

/**
 * Pure SQL helper to enqueue a deduplicated `pending` memory candidate directly from the
 * Orchestrator run-completion event reactor without introducing a ProjectService layer dependency.
 */
export const proposeMemoryCandidateSql = Effect.fn(
  "ProjectMemoryCandidateService.proposeMemoryCandidateSql",
)(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly projectId: ProjectId;
    readonly title: string;
    readonly summary: string;
    readonly content: string;
    readonly sourceKind?: ProjectMemoryCandidateSourceKind;
    readonly sourceThreadId?: ThreadId | null;
  },
) {
  const dedupeHash = computeMemoryCandidateHash(input.title, input.summary, input.content);
  const id = `mc_${NodeCrypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const now = DateTime.formatIso(yield* DateTime.now);
  const sourceKind = input.sourceKind ?? "worker_complete";
  const sourceThreadId = input.sourceThreadId ?? null;
  yield* sql`
    INSERT INTO project_memory_candidates (
      project_id,
      id,
      title,
      summary,
      content,
      status,
      source_kind,
      source_thread_id,
      dedupe_hash,
      approved_memory_id,
      created_at,
      updated_at
    )
    VALUES (
      ${input.projectId},
      ${id},
      ${input.title},
      ${input.summary},
      ${input.content},
      'pending',
      ${sourceKind},
      ${sourceThreadId},
      ${dedupeHash},
      NULL,
      ${now},
      ${now}
    )
    ON CONFLICT(project_id, dedupe_hash) DO NOTHING
  `.pipe(Effect.ignore);
});

/**
 * Extracts optional durable memory candidates from a worker completion summary.
 * Only triggers when the summary explicitly surfaces architectural decisions, conventions,
 * or constraints (e.g. `Decision:`, `Convention:`, `Gotcha:`, or `[memory]` markers) so routine
 * task chatter never floods the candidate queue.
 */
export function extractMemoryCandidateFromWorkerSummary(input: {
  readonly taskTitle: string;
  readonly summary: string;
}): { readonly title: string; readonly summary: string; readonly content: string } | null {
  const trimmed = input.summary.trim();
  if (trimmed.length < 24) return null;

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const durableLine = lines.find((line) =>
    /^(?:[-*]\s*)?(?:\[memory\]|decision:|convention:|gotcha:|invariant:|rule:|约定[:：]|决策[:：]|注意[:：])/i.test(
      line,
    ),
  );
  if (durableLine === undefined) return null;

  const cleanSummary = durableLine
    .replace(/^(?:[-*]\s*)?(?:\[memory\]\s*)?/i, "")
    .trim()
    .slice(0, 380);
  if (cleanSummary.length < 8) return null;

  const cleanTitle = `${input.taskTitle.trim().slice(0, 120)}: Note`;
  return {
    title: cleanTitle,
    summary: cleanSummary,
    content: trimmed.slice(0, 4000),
  };
}

export interface ProjectMemoryCandidateServiceShape {
  readonly list: (
    input: ProjectMemoryCandidateListInput,
  ) => Effect.Effect<ProjectMemoryCandidateListResult, ProjectMemoryCandidateError>;
  readonly propose: (
    input: ProjectMemoryCandidateProposeInput,
  ) => Effect.Effect<ProjectMemoryCandidate, ProjectMemoryCandidateError>;
  readonly review: (
    input: ProjectMemoryCandidateReviewInput,
  ) => Effect.Effect<ProjectMemoryCandidateReviewResult, ProjectMemoryCandidateError>;
}

export class ProjectMemoryCandidateService extends Context.Service<
  ProjectMemoryCandidateService,
  ProjectMemoryCandidateServiceShape
>()("t6/project/ProjectMemoryCandidateService") {}

export const makeProjectMemoryCandidateService = Effect.fn("ProjectMemoryCandidateService.make")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectContext = yield* ProjectContextService.ProjectContextService;
    const reviewLocks = yield* KeyedLock.make<string>();

    const mapSqlError =
      (projectId: ProjectId, operation: string) =>
      (cause: unknown): ProjectMemoryCandidateError =>
        new ProjectMemoryCandidateError({
          projectId,
          code: "operation_failed",
          message: `Memory candidate ${operation} failed.`,
          cause,
        });

    const list: ProjectMemoryCandidateServiceShape["list"] = Effect.fn(
      "ProjectMemoryCandidateService.list",
    )(function* (input) {
      const rows =
        input.status !== undefined
          ? yield* sql<MemoryCandidateRow>`
            SELECT *
            FROM project_memory_candidates
            WHERE project_id = ${input.projectId} AND status = ${input.status}
            ORDER BY updated_at DESC
            LIMIT 100
          `.pipe(Effect.mapError(mapSqlError(input.projectId, "list")))
          : yield* sql<MemoryCandidateRow>`
            SELECT *
            FROM project_memory_candidates
            WHERE project_id = ${input.projectId}
            ORDER BY
              CASE status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END ASC,
              updated_at DESC
            LIMIT 100
          `.pipe(Effect.mapError(mapSqlError(input.projectId, "list")));

      return {
        projectId: input.projectId,
        candidates: rows.map(decodeCandidateRow),
      };
    });

    const propose: ProjectMemoryCandidateServiceShape["propose"] = Effect.fn(
      "ProjectMemoryCandidateService.propose",
    )(function* (input) {
      const dedupeHash = computeMemoryCandidateHash(input.title, input.summary, input.content);
      const existingRows = yield* sql<MemoryCandidateRow>`
      SELECT *
      FROM project_memory_candidates
      WHERE project_id = ${input.projectId} AND dedupe_hash = ${dedupeHash}
      LIMIT 1
    `.pipe(Effect.mapError(mapSqlError(input.projectId, "dedupe lookup")));

      if (existingRows[0] !== undefined) {
        return decodeCandidateRow(existingRows[0]);
      }

      const id = `mc_${NodeCrypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
      const now = DateTime.formatIso(yield* DateTime.now) as IsoDateTime;
      const sourceKind = input.sourceKind ?? "worker_complete";
      const sourceThreadId = input.sourceThreadId ?? null;

      yield* sql`
      INSERT INTO project_memory_candidates (
        project_id,
        id,
        title,
        summary,
        content,
        status,
        source_kind,
        source_thread_id,
        dedupe_hash,
        approved_memory_id,
        created_at,
        updated_at
      )
      VALUES (
        ${input.projectId},
        ${id},
        ${input.title},
        ${input.summary},
        ${input.content},
        'pending',
        ${sourceKind},
        ${sourceThreadId},
        ${dedupeHash},
        NULL,
        ${now},
        ${now}
      )
      ON CONFLICT(project_id, dedupe_hash) DO NOTHING
    `.pipe(Effect.mapError(mapSqlError(input.projectId, "insert")));

      const persistedRows = yield* sql<MemoryCandidateRow>`
      SELECT *
      FROM project_memory_candidates
      WHERE project_id = ${input.projectId} AND dedupe_hash = ${dedupeHash}
      LIMIT 1
    `.pipe(Effect.mapError(mapSqlError(input.projectId, "reload")));

      const persisted = persistedRows[0];
      if (persisted === undefined) {
        return yield* new ProjectMemoryCandidateError({
          projectId: input.projectId,
          code: "operation_failed",
          message: "Failed to persist memory candidate.",
        });
      }
      return decodeCandidateRow(persisted);
    });

    const review: ProjectMemoryCandidateServiceShape["review"] = Effect.fn(
      "ProjectMemoryCandidateService.review",
    )(function* (input) {
      return yield* reviewLocks.withLock(
        `${input.projectId}:${input.candidateId}`,
        Effect.gen(function* () {
          const rows = yield* sql<MemoryCandidateRow>`
            SELECT *
            FROM project_memory_candidates
            WHERE project_id = ${input.projectId} AND id = ${input.candidateId}
            LIMIT 1
          `.pipe(Effect.mapError(mapSqlError(input.projectId, "lookup")));

          const row = rows[0];
          if (row === undefined) {
            return yield* new ProjectMemoryCandidateError({
              projectId: input.projectId,
              code: "candidate_not_found",
              message: `Memory candidate '${input.candidateId}' was not found.`,
            });
          }

          const candidate = decodeCandidateRow(row);
          if (candidate.status === "approved") {
            if (input.decision === "reject") {
              return yield* new ProjectMemoryCandidateError({
                projectId: input.projectId,
                code: "invalid_state",
                message: "Approved memory candidates cannot be rejected.",
              });
            }
            return {
              candidate,
              approvedMemoryId: candidate.approvedMemoryId,
            };
          }
          if (candidate.status === "rejected") {
            if (input.decision === "approve") {
              return yield* new ProjectMemoryCandidateError({
                projectId: input.projectId,
                code: "invalid_state",
                message: "Rejected memory candidates cannot be approved.",
              });
            }
            return {
              candidate,
              approvedMemoryId: null,
            };
          }

          const now = DateTime.formatIso(yield* DateTime.now) as IsoDateTime;

          if (input.decision === "reject") {
            const rejectedRows = yield* sql<{ readonly id: string }>`
              UPDATE project_memory_candidates
              SET status = 'rejected', updated_at = ${now}
              WHERE project_id = ${input.projectId}
                AND id = ${input.candidateId}
                AND status = 'pending'
              RETURNING id
            `.pipe(Effect.mapError(mapSqlError(input.projectId, "reject")));
            if (rejectedRows.length === 0) {
              return yield* new ProjectMemoryCandidateError({
                projectId: input.projectId,
                code: "invalid_state",
                message: `Memory candidate '${input.candidateId}' is no longer pending and cannot be rejected.`,
              });
            }
            return {
              candidate: { ...candidate, status: "rejected" as const, updatedAt: now },
              approvedMemoryId: null,
            };
          }

          // Claim pending -> approved atomically BEFORE writing shared memory, and roll back if memory write fails (P1-7).
          const stableMemoryId = `cand-${candidate.id}`;
          const claimedRows = yield* sql<{ readonly id: string }>`
            UPDATE project_memory_candidates
            SET
              status = 'approved',
              approved_memory_id = ${stableMemoryId},
              updated_at = ${now}
            WHERE project_id = ${input.projectId}
              AND id = ${input.candidateId}
              AND status = 'pending'
            RETURNING id
          `.pipe(Effect.mapError(mapSqlError(input.projectId, "approve")));
          if (claimedRows.length === 0) {
            return yield* new ProjectMemoryCandidateError({
              projectId: input.projectId,
              code: "invalid_state",
              message: `Memory candidate '${input.candidateId}' is no longer pending and cannot be approved.`,
            });
          }

          yield* projectContext
            .upsertMemory({
              projectId: input.projectId,
              id: stableMemoryId,
              title: candidate.title,
              summary: candidate.summary,
              content: candidate.content,
              pinned: input.pinned ?? false,
              source: candidate.sourceKind === "manual" ? "user" : "worker",
              ...(candidate.sourceThreadId !== null
                ? { sourceThreadId: candidate.sourceThreadId }
                : {}),
            })
            .pipe(
              Effect.tapError(() =>
                sql`
                  UPDATE project_memory_candidates
                  SET status = 'pending', approved_memory_id = NULL, updated_at = ${now}
                  WHERE project_id = ${input.projectId}
                    AND id = ${input.candidateId}
                    AND status = 'approved'
                    AND approved_memory_id = ${stableMemoryId}
                `.pipe(Effect.ignore),
              ),
              Effect.mapError(
                (cause) =>
                  new ProjectMemoryCandidateError({
                    projectId: input.projectId,
                    code: "operation_failed",
                    message: `Failed to promote memory candidate into project context: ${cause.message}`,
                    cause,
                  }),
              ),
            );

          return {
            candidate: {
              ...candidate,
              status: "approved" as const,
              approvedMemoryId: stableMemoryId,
              updatedAt: now,
            },
            approvedMemoryId: stableMemoryId,
          };
        }),
      );
    });

    return {
      list,
      propose,
      review,
    } satisfies ProjectMemoryCandidateServiceShape;
  },
);

export const layer = Layer.effect(
  ProjectMemoryCandidateService,
  makeProjectMemoryCandidateService(),
);
