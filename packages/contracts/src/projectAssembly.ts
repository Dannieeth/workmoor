import * as Schema from "effect/Schema";
import {
  GitRefName,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProjectAssemblyMergeStrategy } from "./projectContext.ts";

export const ProjectAssemblySessionStatus = Schema.Literals([
  "running",
  "conflicted",
  "completed",
  "aborted",
  "failed",
]);
export type ProjectAssemblySessionStatus = typeof ProjectAssemblySessionStatus.Type;

export const ProjectAssemblyStepStatus = Schema.Literals([
  "pending",
  "merged",
  "conflicted",
  "failed",
  "skipped",
]);
export type ProjectAssemblyStepStatus = typeof ProjectAssemblyStepStatus.Type;

export const ProjectAssemblyStep = Schema.Struct({
  workerThreadId: ThreadId,
  branch: GitRefName,
  commitSha: TrimmedNonEmptyString,
  baseCommitSha: Schema.NullOr(TrimmedNonEmptyString),
  stepBaseHeadSha: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  pendingCommitShas: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  repoRelativePath: Schema.String,
  status: ProjectAssemblyStepStatus,
  conflictFiles: Schema.Array(Schema.String),
  errorMessage: Schema.NullOr(Schema.String),
});
export type ProjectAssemblyStep = typeof ProjectAssemblyStep.Type;

export const ProjectAssemblySession = Schema.Struct({
  id: TrimmedNonEmptyString,
  projectId: ProjectId,
  repoRelativePath: Schema.String,
  targetBranch: GitRefName,
  strategy: ProjectAssemblyMergeStrategy,
  integrationBranch: GitRefName,
  integrationWorktreePath: TrimmedNonEmptyString,
  status: ProjectAssemblySessionStatus,
  steps: Schema.Array(ProjectAssemblyStep),
  currentStepIndex: NonNegativeInt,
  conflictFiles: Schema.Array(Schema.String),
  resolverThreadId: Schema.NullOr(ThreadId),
  errorMessage: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type ProjectAssemblySession = typeof ProjectAssemblySession.Type;

export const ProjectAssemblyDryRunPair = Schema.Struct({
  workerThreadId: ThreadId,
  branch: GitRefName,
  commitSha: TrimmedNonEmptyString,
  hasConflicts: Schema.Boolean,
  conflictFiles: Schema.Array(Schema.String),
  /** True when `git merge-tree --write-tree` was unavailable and file overlap fallback was used. */
  fallbackUsed: Schema.Boolean,
});
export type ProjectAssemblyDryRunPair = typeof ProjectAssemblyDryRunPair.Type;

export const ProjectAssemblyDryRunInput = Schema.Struct({
  projectId: ProjectId,
  targetBranch: GitRefName,
  orderedWorkerThreadIds: Schema.Array(ThreadId).check(Schema.isMinLength(1)),
  repoRelativePath: Schema.optional(Schema.String),
});
export type ProjectAssemblyDryRunInput = typeof ProjectAssemblyDryRunInput.Type;

export const ProjectAssemblyDryRunResult = Schema.Struct({
  projectId: ProjectId,
  targetBranch: GitRefName,
  repoRelativePath: Schema.String,
  clean: Schema.Boolean,
  results: Schema.Array(ProjectAssemblyDryRunPair),
  checkedAt: IsoDateTime,
});
export type ProjectAssemblyDryRunResult = typeof ProjectAssemblyDryRunResult.Type;

export const ProjectAssemblySessionListInput = Schema.Struct({
  projectId: ProjectId,
  includeClosed: Schema.optional(Schema.Boolean),
});
export type ProjectAssemblySessionListInput = typeof ProjectAssemblySessionListInput.Type;

export const ProjectAssemblySessionListResult = Schema.Struct({
  projectId: ProjectId,
  sessions: Schema.Array(ProjectAssemblySession),
});
export type ProjectAssemblySessionListResult = typeof ProjectAssemblySessionListResult.Type;

export const ProjectAssemblySessionActionInput = Schema.Struct({
  projectId: ProjectId,
  sessionId: TrimmedNonEmptyString,
  /** Only set after explicit user confirmation to discard uncommitted/conflicted edits on abort. */
  force: Schema.optional(Schema.Boolean),
});
export type ProjectAssemblySessionActionInput = typeof ProjectAssemblySessionActionInput.Type;
