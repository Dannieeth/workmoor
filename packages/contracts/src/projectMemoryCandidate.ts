import * as Schema from "effect/Schema";
import {
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const ProjectMemoryCandidateStatus = Schema.Literals(["pending", "approved", "rejected"]);
export type ProjectMemoryCandidateStatus = typeof ProjectMemoryCandidateStatus.Type;

export const ProjectMemoryCandidateSourceKind = Schema.Literals([
  "worker_complete",
  "pre_compact",
  "pre_reset",
  "manual",
]);
export type ProjectMemoryCandidateSourceKind = typeof ProjectMemoryCandidateSourceKind.Type;

export const ProjectMemoryCandidate = Schema.Struct({
  id: TrimmedNonEmptyString,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  summary: TrimmedNonEmptyString,
  content: Schema.String,
  status: ProjectMemoryCandidateStatus,
  sourceKind: ProjectMemoryCandidateSourceKind,
  sourceThreadId: Schema.NullOr(ThreadId),
  dedupeHash: TrimmedNonEmptyString,
  approvedMemoryId: Schema.NullOr(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type ProjectMemoryCandidate = typeof ProjectMemoryCandidate.Type;

export const ProjectMemoryCandidateListInput = Schema.Struct({
  projectId: ProjectId,
  status: Schema.optional(ProjectMemoryCandidateStatus),
});
export type ProjectMemoryCandidateListInput = typeof ProjectMemoryCandidateListInput.Type;

export const ProjectMemoryCandidateListResult = Schema.Struct({
  projectId: ProjectId,
  candidates: Schema.Array(ProjectMemoryCandidate),
});
export type ProjectMemoryCandidateListResult = typeof ProjectMemoryCandidateListResult.Type;

export const ProjectMemoryCandidateProposeInput = Schema.Struct({
  projectId: ProjectId,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  summary: TrimmedNonEmptyString.check(Schema.isMaxLength(400)),
  content: Schema.String,
  sourceKind: Schema.optional(ProjectMemoryCandidateSourceKind),
  sourceThreadId: Schema.optional(Schema.NullOr(ThreadId)),
});
export type ProjectMemoryCandidateProposeInput = typeof ProjectMemoryCandidateProposeInput.Type;

export const ProjectMemoryCandidateReviewInput = Schema.Struct({
  projectId: ProjectId,
  candidateId: TrimmedNonEmptyString,
  decision: Schema.Literals(["approve", "reject"]),
  pinned: Schema.optional(Schema.Boolean),
});
export type ProjectMemoryCandidateReviewInput = typeof ProjectMemoryCandidateReviewInput.Type;

export const ProjectMemoryCandidateReviewResult = Schema.Struct({
  candidate: ProjectMemoryCandidate,
  approvedMemoryId: Schema.NullOr(TrimmedNonEmptyString),
});
export type ProjectMemoryCandidateReviewResult = typeof ProjectMemoryCandidateReviewResult.Type;

export const ProjectContextInspectionSection = Schema.Struct({
  label: TrimmedNonEmptyString,
  byteLength: NonNegativeInt,
  included: Schema.Boolean,
  truncated: Schema.Boolean,
});
export type ProjectContextInspectionSection = typeof ProjectContextInspectionSection.Type;

export const ProjectContextInspectionInput = Schema.Struct({
  projectId: ProjectId,
  ownedPaths: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
});
export type ProjectContextInspectionInput = typeof ProjectContextInspectionInput.Type;

export const ProjectContextInspectionSnapshot = Schema.Struct({
  projectId: ProjectId,
  totalBytes: NonNegativeInt,
  budgetBytes: NonNegativeInt,
  truncated: Schema.Boolean,
  sections: Schema.Array(ProjectContextInspectionSection),
  matchedRuleFiles: Schema.Array(TrimmedNonEmptyString),
  compiledPrompt: Schema.String,
  checkedAt: IsoDateTime,
});
export type ProjectContextInspectionSnapshot = typeof ProjectContextInspectionSnapshot.Type;

export class ProjectMemoryCandidateError extends Schema.TaggedError<ProjectMemoryCandidateError>()(
  "ProjectMemoryCandidateError",
  {
    projectId: ProjectId,
    code: Schema.Literals(["candidate_not_found", "invalid_state", "operation_failed"]),
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
