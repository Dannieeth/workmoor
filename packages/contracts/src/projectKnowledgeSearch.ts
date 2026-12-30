import * as Schema from "effect/Schema";
import { NonNegativeInt, PositiveInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const ProjectKnowledgeEntryKind = Schema.Literals(["memory", "knowledge", "artifact"]);
export type ProjectKnowledgeEntryKind = typeof ProjectKnowledgeEntryKind.Type;

export const ProjectKnowledgeSearchInput = Schema.Struct({
  projectId: ProjectId,
  query: TrimmedNonEmptyString.check(Schema.isMaxLength(400)),
  kinds: Schema.optional(Schema.Array(ProjectKnowledgeEntryKind)),
  limit: Schema.optional(PositiveInt),
});
export type ProjectKnowledgeSearchInput = typeof ProjectKnowledgeSearchInput.Type;

export const ProjectKnowledgeSearchHit = Schema.Struct({
  kind: ProjectKnowledgeEntryKind,
  entryId: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  chunkIndex: NonNegativeInt,
  byteOffset: NonNegativeInt,
  byteLength: NonNegativeInt,
  snippet: Schema.String,
  score: Schema.Number,
});
export type ProjectKnowledgeSearchHit = typeof ProjectKnowledgeSearchHit.Type;

export const ProjectKnowledgeSearchResult = Schema.Struct({
  projectId: ProjectId,
  query: Schema.String,
  hits: Schema.Array(ProjectKnowledgeSearchHit),
  indexedChunks: NonNegativeInt,
});
export type ProjectKnowledgeSearchResult = typeof ProjectKnowledgeSearchResult.Type;

export const ProjectKnowledgeReadChunkInput = Schema.Struct({
  projectId: ProjectId,
  kind: ProjectKnowledgeEntryKind,
  id: TrimmedNonEmptyString,
  offsetBytes: Schema.optional(NonNegativeInt),
  limitBytes: Schema.optional(PositiveInt),
});
export type ProjectKnowledgeReadChunkInput = typeof ProjectKnowledgeReadChunkInput.Type;

export const ProjectKnowledgeReadChunkResult = Schema.Struct({
  projectId: ProjectId,
  kind: ProjectKnowledgeEntryKind,
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  content: Schema.String,
  offsetBytes: NonNegativeInt,
  nextOffsetBytes: Schema.NullOr(NonNegativeInt),
  totalBytes: NonNegativeInt,
  hasMore: Schema.Boolean,
});
export type ProjectKnowledgeReadChunkResult = typeof ProjectKnowledgeReadChunkResult.Type;

export class ProjectKnowledgeSearchError extends Schema.TaggedError<ProjectKnowledgeSearchError>()(
  "ProjectKnowledgeSearchError",
  {
    projectId: ProjectId,
    code: Schema.Literals(["project_not_found", "entry_not_found", "operation_failed"]),
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
