import { NonNegativeInt, type ProjectId } from "@t6tools/contracts/baseSchemas";
import {
  ProjectKnowledgeSearchError,
  type ProjectKnowledgeEntryKind,
  type ProjectKnowledgeReadChunkInput,
  type ProjectKnowledgeReadChunkResult,
  type ProjectKnowledgeSearchHit,
  type ProjectKnowledgeSearchInput,
  type ProjectKnowledgeSearchResult,
} from "@t6tools/contracts/projectKnowledgeSearch";
import * as KeyedLock from "@t6tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { cjkSearchPairs } from "../orchestration-v2/messageSearchIndex.ts";
import * as ProjectContextService from "./ProjectContextService.ts";

const CHUNK_TARGET_CHARS = 1_000;
const CHUNK_OVERLAP_CHARS = 120;
const DEFAULT_SEARCH_LIMIT = 12;
const MAX_SEARCH_LIMIT = 40;
const DEFAULT_READ_CHUNK_BYTES = 16_384;
const MAX_READ_CHUNK_BYTES = 65_536;
const textEncoder = new TextEncoder();

export interface TextChunk {
  readonly chunkIndex: number;
  readonly byteOffset: number;
  readonly byteLength: number;
  readonly content: string;
}

/** Splits text into overlapping UTF-16 surrogate-safe chunks with exact UTF-8 byte offsets. */
export function chunkTextForSearch(text: string): ReadonlyArray<TextChunk> {
  if (text.length === 0) return [];
  const chunks: Array<TextChunk> = [];
  let charStart = 0;
  let byteOffset = 0;
  let chunkIndex = 0;

  while (charStart < text.length) {
    let charEnd = Math.min(text.length, charStart + CHUNK_TARGET_CHARS);
    if (charEnd < text.length) {
      // Avoid splitting a UTF-16 surrogate pair at the boundary.
      const prevUnit = text.charCodeAt(charEnd - 1);
      if (prevUnit >= 0xd800 && prevUnit <= 0xdbff) {
        charEnd -= 1;
      }
      // Prefer snapping to a newline or space near the end of the chunk.
      const snapFloor = Math.max(charStart + 200, charEnd - 160);
      const nl = text.lastIndexOf("\n", charEnd);
      if (nl >= snapFloor) {
        charEnd = nl + 1;
      }
    }
    const slice = text.slice(charStart, charEnd);
    const sliceBytes = textEncoder.encode(slice).length;
    chunks.push({
      chunkIndex,
      byteOffset,
      byteLength: sliceBytes,
      content: slice,
    });
    chunkIndex += 1;
    if (charEnd >= text.length) break;

    let nextStart = Math.max(charStart + 1, charEnd - CHUNK_OVERLAP_CHARS);
    if (nextStart > 0) {
      const prevUnit = text.charCodeAt(nextStart - 1);
      if (prevUnit >= 0xd800 && prevUnit <= 0xdbff) {
        nextStart += 1;
      }
    }
    byteOffset += textEncoder.encode(text.slice(charStart, nextStart)).length;
    charStart = nextStart;
  }

  return chunks;
}

function buildFtsMatchQuery(rawQuery: string): string | null {
  const trimmed = rawQuery.trim();
  if (trimmed.length === 0) return null;
  const terms: Array<string> = [];

  // Extract ASCII/Unicode word tokens (quoted to neutralize FTS5 operators).
  for (const match of trimmed.matchAll(/[a-zA-Z0-9_.-]+/g)) {
    const token = match[0].replaceAll('"', "");
    if (token.length > 0) {
      terms.push(`"${token}"*`);
    }
  }

  // Extract CJK bigrams matching `cjkSearchPairs` so 2+ character CJK terms match cleanly.
  const cjkPairs = cjkSearchPairs(trimmed) ?? "";
  if (cjkPairs.length > 0) {
    for (const pair of cjkPairs.split(/\s+/)) {
      if (pair.length > 0) {
        terms.push(`"${pair.replaceAll('"', "")}"`);
      }
    }
  } else {
    // Handle single-character CJK queries.
    const nonAscii = trimmed.replaceAll(/[a-zA-Z0-9_.\s-]+/g, "").trim();
    if (nonAscii.length > 0) {
      terms.push(`"${nonAscii.replaceAll('"', "")}"`);
    }
  }

  if (terms.length === 0) return null;
  return terms.slice(0, 12).join(" AND ");
}

function makeSnippet(content: string, query: string): string {
  const lower = content.toLowerCase();
  const needle = query.trim().toLowerCase().split(/\s+/)[0] ?? "";
  const idx = needle.length > 0 ? lower.indexOf(needle) : -1;
  const start = idx === -1 ? 0 : Math.max(0, idx - 80);
  let end = Math.min(content.length, start + 240);
  if (end > 0 && end < content.length) {
    const unit = content.charCodeAt(end - 1);
    if (unit >= 0xd800 && unit <= 0xdbff) end -= 1;
  }
  const prefix = start > 0 ? "..." : "";
  const suffix = end < content.length ? "..." : "";
  return `${prefix}${content.slice(start, end).replace(/\s+/g, " ").trim()}${suffix}`;
}

interface SearchRow {
  readonly kind: string;
  readonly entry_id: string;
  readonly name: string;
  readonly chunk_index: number;
  readonly byte_offset: number;
  readonly byte_length: number;
  readonly content: string;
  readonly rank: number;
}

export interface ProjectKnowledgeSearchServiceShape {
  readonly reindexProject: (
    projectId: ProjectId,
  ) => Effect.Effect<number, ProjectKnowledgeSearchError>;
  readonly search: (
    input: ProjectKnowledgeSearchInput,
  ) => Effect.Effect<ProjectKnowledgeSearchResult, ProjectKnowledgeSearchError>;
  readonly readChunk: (
    input: ProjectKnowledgeReadChunkInput,
  ) => Effect.Effect<ProjectKnowledgeReadChunkResult, ProjectKnowledgeSearchError>;
}

export class ProjectKnowledgeSearchService extends Context.Service<
  ProjectKnowledgeSearchService,
  ProjectKnowledgeSearchServiceShape
>()("t6/project/ProjectKnowledgeSearchService") {}

export const makeProjectKnowledgeSearchService = Effect.fn("ProjectKnowledgeSearchService.make")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectContext = yield* ProjectContextService.ProjectContextService;
    const reindexLocks = yield* KeyedLock.make<ProjectId>();

    const mapError =
      (projectId: ProjectId, message: string) =>
      (cause: unknown): ProjectKnowledgeSearchError =>
        new ProjectKnowledgeSearchError({
          projectId,
          code: "operation_failed",
          message,
          cause,
        });

    const reindexProject: ProjectKnowledgeSearchServiceShape["reindexProject"] = Effect.fn(
      "ProjectKnowledgeSearchService.reindexProject",
    )(function* (projectId) {
      return yield* reindexLocks.withLock(
        projectId,
        Effect.gen(function* () {
          const snapshot = yield* projectContext.read({ projectId }).pipe(
            Effect.mapError(
              (cause) =>
                new ProjectKnowledgeSearchError({
                  projectId,
                  code:
                    cause.code === "project_not_found" ? "project_not_found" : "operation_failed",
                  message: cause.message,
                  cause,
                }),
            ),
          );

          // Pre-read bounded full entries (up to 2 MiB) outside the SQLite write transaction (P1-5/P1-6).
          const preparedChunks: Array<{
            readonly kind: ProjectKnowledgeEntryKind;
            readonly id: string;
            readonly name: string;
            readonly chunkIndex: number;
            readonly byteOffset: number;
            readonly byteLength: number;
            readonly content: string;
            readonly bigrams: string;
          }> = [];

          const collectEntry = (entry: {
            readonly kind: ProjectKnowledgeEntryKind;
            readonly id: string;
            readonly name: string;
            readonly content: string;
          }) => {
            const chunks = chunkTextForSearch(entry.content);
            for (const chunk of chunks) {
              const bigrams = cjkSearchPairs(`${entry.name}\n${chunk.content}`) ?? "";
              preparedChunks.push({
                kind: entry.kind,
                id: entry.id,
                name: entry.name,
                chunkIndex: chunk.chunkIndex,
                byteOffset: chunk.byteOffset,
                byteLength: chunk.byteLength,
                content: chunk.content,
                bigrams,
              });
            }
          };

          for (const mem of snapshot.memories) {
            const entry = yield* projectContext
              .readEntryFull({ projectId, kind: "memory", id: mem.id })
              .pipe(Effect.orElseSucceed(() => null));
            const body = `${mem.title}\n${mem.summary}\n\n${entry?.content ?? ""}`.trim();
            collectEntry({ kind: "memory", id: mem.id, name: mem.title, content: body });
          }

          for (const file of snapshot.files) {
            const entry = yield* projectContext
              .readEntryFull({ projectId, kind: file.kind, id: file.id })
              .pipe(Effect.orElseSucceed(() => null));
            if (entry === null || entry.content.trim().length === 0) continue;
            collectEntry({
              kind: file.kind,
              id: file.id,
              name: file.name,
              content: entry.content,
            });
          }

          const now = DateTime.formatIso(yield* DateTime.now);
          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* sql`DELETE FROM project_knowledge_chunks WHERE project_id = ${projectId}`;
                for (const chunk of preparedChunks) {
                  yield* sql`
                    INSERT INTO project_knowledge_chunks (
                      project_id, kind, entry_id, chunk_index, name,
                      byte_offset, byte_length, content, cjk_bigrams, updated_at
                    ) VALUES (
                      ${projectId}, ${chunk.kind}, ${chunk.id}, ${chunk.chunkIndex}, ${chunk.name},
                      ${chunk.byteOffset}, ${chunk.byteLength}, ${chunk.content}, ${chunk.bigrams}, ${now}
                    )
                  `;
                }
              }),
            )
            .pipe(
              Effect.mapError(mapError(projectId, "Failed to replace project knowledge index.")),
            );

          return preparedChunks.length;
        }),
      );
    });

    const search: ProjectKnowledgeSearchServiceShape["search"] = Effect.fn(
      "ProjectKnowledgeSearchService.search",
    )(function* (input) {
      const indexedChunks = yield* reindexProject(input.projectId);
      const limit = Math.min(MAX_SEARCH_LIMIT, input.limit ?? DEFAULT_SEARCH_LIMIT);
      const kindsFilter =
        input.kinds !== undefined && input.kinds.length > 0 ? [...new Set(input.kinds)] : null;

      const ftsQuery = buildFtsMatchQuery(input.query);
      let rows: ReadonlyArray<SearchRow> = [];

      // Filter by entry kind in SQL BEFORE LIMIT so high-ranking other kinds never crowd out matches (P1-6).
      if (ftsQuery !== null) {
        rows = yield* (
          kindsFilter !== null
            ? sql<SearchRow>`
                SELECT
                  c.kind,
                  c.entry_id,
                  c.name,
                  c.chunk_index,
                  c.byte_offset,
                  c.byte_length,
                  c.content,
                  bm25(project_knowledge_fts) AS rank
                FROM project_knowledge_fts f
                JOIN project_knowledge_chunks c ON c.rowid = f.rowid
                WHERE c.project_id = ${input.projectId}
                  AND ${sql.in("c.kind", kindsFilter)}
                  AND project_knowledge_fts MATCH ${ftsQuery}
                ORDER BY rank ASC
                LIMIT ${limit}
              `
            : sql<SearchRow>`
                SELECT
                  c.kind,
                  c.entry_id,
                  c.name,
                  c.chunk_index,
                  c.byte_offset,
                  c.byte_length,
                  c.content,
                  bm25(project_knowledge_fts) AS rank
                FROM project_knowledge_fts f
                JOIN project_knowledge_chunks c ON c.rowid = f.rowid
                WHERE c.project_id = ${input.projectId}
                  AND project_knowledge_fts MATCH ${ftsQuery}
                ORDER BY rank ASC
                LIMIT ${limit}
              `
        ).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<SearchRow>));
      }

      // Fallback substring scan if FTS5 returned nothing (e.g. punctuation/symbol queries or no FTS5).
      if (rows.length === 0) {
        const pattern = `%${input.query.trim().toLowerCase()}%`;
        rows = yield* (
          kindsFilter !== null
            ? sql<SearchRow>`
                SELECT
                  kind,
                  entry_id,
                  name,
                  chunk_index,
                  byte_offset,
                  byte_length,
                  content,
                  0 AS rank
                FROM project_knowledge_chunks
                WHERE project_id = ${input.projectId}
                  AND ${sql.in("kind", kindsFilter)}
                  AND (LOWER(name) LIKE ${pattern} OR LOWER(content) LIKE ${pattern})
                ORDER BY updated_at DESC, chunk_index ASC
                LIMIT ${limit}
              `
            : sql<SearchRow>`
                SELECT
                  kind,
                  entry_id,
                  name,
                  chunk_index,
                  byte_offset,
                  byte_length,
                  content,
                  0 AS rank
                FROM project_knowledge_chunks
                WHERE project_id = ${input.projectId}
                  AND (LOWER(name) LIKE ${pattern} OR LOWER(content) LIKE ${pattern})
                ORDER BY updated_at DESC, chunk_index ASC
                LIMIT ${limit}
              `
        ).pipe(Effect.mapError(mapError(input.projectId, "Knowledge search query failed.")));
      }

      const hits: Array<ProjectKnowledgeSearchHit> = rows.slice(0, limit).map((row) => ({
        kind: row.kind as ProjectKnowledgeEntryKind,
        entryId: row.entry_id,
        name: row.name,
        chunkIndex: NonNegativeInt.make(Math.max(0, Math.floor(row.chunk_index))),
        byteOffset: NonNegativeInt.make(Math.max(0, Math.floor(row.byte_offset))),
        byteLength: NonNegativeInt.make(Math.max(0, Math.floor(row.byte_length))),
        snippet: makeSnippet(row.content, input.query),
        score: Number.isFinite(row.rank) ? Math.abs(row.rank) : 0,
      }));

      return {
        projectId: input.projectId,
        query: input.query,
        hits,
        indexedChunks: NonNegativeInt.make(indexedChunks),
      } satisfies ProjectKnowledgeSearchResult;
    });

    const readChunk: ProjectKnowledgeSearchServiceShape["readChunk"] = Effect.fn(
      "ProjectKnowledgeSearchService.readChunk",
    )(function* (input) {
      const entry = yield* projectContext
        .readEntryFull({
          projectId: input.projectId,
          kind: input.kind,
          id: input.id,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProjectKnowledgeSearchError({
                projectId: input.projectId,
                code:
                  cause.code === "entry_not_found"
                    ? "entry_not_found"
                    : cause.code === "project_not_found"
                      ? "project_not_found"
                      : "operation_failed",
                message: cause.message,
                cause,
              }),
          ),
        );

      const rawBytes = textEncoder.encode(entry.content);
      const totalBytes = rawBytes.length;
      let startBytes = Math.min(totalBytes, input.offsetBytes ?? 0);
      // Align startBytes forward past any UTF-8 continuation bytes (10xxxxxx).
      while (startBytes < totalBytes && (rawBytes[startBytes]! & 0xc0) === 0x80) {
        startBytes += 1;
      }
      const limitBytes = Math.min(
        MAX_READ_CHUNK_BYTES,
        input.limitBytes ?? DEFAULT_READ_CHUNK_BYTES,
      );
      let endBytes = Math.min(totalBytes, startBytes + limitBytes);
      // Align endBytes back to a valid UTF-8 code-point boundary so multi-byte characters are never split (P1-5).
      if (endBytes < totalBytes) {
        while (endBytes > startBytes && (rawBytes[endBytes]! & 0xc0) === 0x80) {
          endBytes -= 1;
        }
        // Guarantee forward progress if limitBytes was smaller than one multi-byte character.
        if (endBytes === startBytes && startBytes < totalBytes) {
          endBytes = startBytes + 1;
          while (endBytes < totalBytes && (rawBytes[endBytes]! & 0xc0) === 0x80) {
            endBytes += 1;
          }
        }
      }
      const content = new TextDecoder("utf-8", { fatal: false }).decode(
        rawBytes.subarray(startBytes, endBytes),
      );
      const hasMore = endBytes < totalBytes;

      return {
        projectId: input.projectId,
        kind: input.kind,
        id: input.id,
        name: entry.name,
        content,
        offsetBytes: NonNegativeInt.make(startBytes),
        nextOffsetBytes: hasMore ? NonNegativeInt.make(endBytes) : null,
        totalBytes: NonNegativeInt.make(totalBytes),
        hasMore,
      } satisfies ProjectKnowledgeReadChunkResult;
    });

    return {
      reindexProject,
      search,
      readChunk,
    } satisfies ProjectKnowledgeSearchServiceShape;
  },
);

export const layer = Layer.effect(
  ProjectKnowledgeSearchService,
  makeProjectKnowledgeSearchService(),
);
