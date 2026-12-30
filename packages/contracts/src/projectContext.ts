import * as Schema from "effect/Schema";
import {
  GitRefName,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { OrchestrationV2ShellThreadStatus } from "./orchestrationV2.ts";

export const PROJECT_CONTEXT_MAX_INSTRUCTIONS_BYTES = 128_000;
export const PROJECT_CONTEXT_MAX_MEMORY_BYTES = 64_000;
export const PROJECT_CONTEXT_MAX_FILE_BYTES = 2 * 1024 * 1024;

export const ProjectContextFileKind = Schema.Literals(["knowledge", "artifact"]);
export type ProjectContextFileKind = typeof ProjectContextFileKind.Type;

export const ProjectMemorySource = Schema.Literals(["user", "coordinator", "worker"]);
export type ProjectMemorySource = typeof ProjectMemorySource.Type;

export const ProjectContextFileMeta = Schema.Struct({
  id: TrimmedNonEmptyString,
  kind: ProjectContextFileKind,
  name: TrimmedNonEmptyString,
  mimeType: Schema.String,
  byteLength: NonNegativeInt,
  /** Monotonic artifact version counter (v1, v2, ...) preserved across updates. */
  version: Schema.optional(PositiveInt),
  summary: Schema.optional(Schema.String),
  sourceThreadId: Schema.optional(Schema.NullOr(ThreadId)),
  updatedAt: IsoDateTime,
});
export type ProjectContextFileMeta = typeof ProjectContextFileMeta.Type;

export const ProjectMemoryEntry = Schema.Struct({
  id: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  summary: TrimmedNonEmptyString,
  relativePath: TrimmedNonEmptyString,
  pinned: Schema.Boolean,
  source: ProjectMemorySource,
  sourceThreadId: Schema.optional(Schema.NullOr(ThreadId)),
  updatedAt: IsoDateTime,
});
export type ProjectMemoryEntry = typeof ProjectMemoryEntry.Type;

export const ProjectRepoInstructionFile = Schema.Struct({
  relativePath: TrimmedNonEmptyString,
  byteLength: NonNegativeInt,
});
export type ProjectRepoInstructionFile = typeof ProjectRepoInstructionFile.Type;

export const ProjectContextSnapshot = Schema.Struct({
  projectId: ProjectId,
  storagePath: TrimmedNonEmptyString,
  instructions: Schema.String,
  useGlobalContext: Schema.Boolean,
  globalInstructions: Schema.String,
  repoInstructionFiles: Schema.Array(ProjectRepoInstructionFile),
  memories: Schema.Array(ProjectMemoryEntry),
  files: Schema.Array(ProjectContextFileMeta),
  updatedAt: IsoDateTime,
});
export type ProjectContextSnapshot = typeof ProjectContextSnapshot.Type;

export const ProjectContextReadInput = Schema.Struct({
  projectId: ProjectId,
});
export type ProjectContextReadInput = typeof ProjectContextReadInput.Type;

export const ProjectContextReadEntryInput = Schema.Struct({
  projectId: ProjectId,
  kind: Schema.Literals(["instructions", "global_instructions", "memory", "knowledge", "artifact"]),
  id: Schema.optional(TrimmedNonEmptyString),
});
export type ProjectContextReadEntryInput = typeof ProjectContextReadEntryInput.Type;

export const ProjectContextReadEntryResult = Schema.Struct({
  projectId: ProjectId,
  kind: ProjectContextReadEntryInput.fields.kind,
  id: Schema.NullOr(TrimmedNonEmptyString),
  name: TrimmedNonEmptyString,
  content: Schema.String,
  byteLength: NonNegativeInt,
  truncated: Schema.Boolean,
  updatedAt: Schema.NullOr(IsoDateTime),
});
export type ProjectContextReadEntryResult = typeof ProjectContextReadEntryResult.Type;

export const ProjectContextUpdateInstructionsInput = Schema.Struct({
  projectId: ProjectId,
  instructions: Schema.optional(Schema.String),
  useGlobalContext: Schema.optional(Schema.Boolean),
  globalInstructions: Schema.optional(Schema.String),
});
export type ProjectContextUpdateInstructionsInput =
  typeof ProjectContextUpdateInstructionsInput.Type;

export const ProjectContextUpsertMemoryInput = Schema.Struct({
  projectId: ProjectId,
  id: Schema.optional(TrimmedNonEmptyString),
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  summary: TrimmedNonEmptyString.check(Schema.isMaxLength(400)),
  content: Schema.String,
  pinned: Schema.optional(Schema.Boolean),
  source: Schema.optional(ProjectMemorySource),
  sourceThreadId: Schema.optional(Schema.NullOr(ThreadId)),
});
export type ProjectContextUpsertMemoryInput = typeof ProjectContextUpsertMemoryInput.Type;

export const ProjectContextDeleteMemoryInput = Schema.Struct({
  projectId: ProjectId,
  id: TrimmedNonEmptyString,
});
export type ProjectContextDeleteMemoryInput = typeof ProjectContextDeleteMemoryInput.Type;

export const ProjectContextAddFileInput = Schema.Struct({
  projectId: ProjectId,
  kind: ProjectContextFileKind,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  content: Schema.String,
  mimeType: Schema.optional(Schema.String),
  summary: Schema.optional(Schema.String),
  sourceThreadId: Schema.optional(Schema.NullOr(ThreadId)),
});
export type ProjectContextAddFileInput = typeof ProjectContextAddFileInput.Type;

export const ProjectContextRemoveFileInput = Schema.Struct({
  projectId: ProjectId,
  kind: ProjectContextFileKind,
  id: TrimmedNonEmptyString,
});
export type ProjectContextRemoveFileInput = typeof ProjectContextRemoveFileInput.Type;

export class ProjectContextError extends Schema.TaggedError<ProjectContextError>()(
  "ProjectContextError",
  {
    projectId: ProjectId,
    code: Schema.Literals([
      "project_not_found",
      "entry_not_found",
      "invalid_path",
      "payload_too_large",
      "operation_failed",
    ]),
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const ProjectWorkerStatusRow = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  status: OrchestrationV2ShellThreadStatus,
  /** Null for a worker on another device. */
  modelSelection: Schema.NullOr(ModelSelection),
  /** The other device the worker runs on. Its rows count commits only: files stay there. */
  deviceLabel: Schema.optional(Schema.String),
  branch: Schema.NullOr(GitRefName),
  worktreePath: Schema.NullOr(Schema.String),
  aheadCount: NonNegativeInt,
  dirtyFileCount: NonNegativeInt,
  changedFiles: Schema.Array(Schema.String),
  linkedPullRequestUrl: Schema.NullOr(Schema.String),
  updatedAt: IsoDateTime,
});
export type ProjectWorkerStatusRow = typeof ProjectWorkerStatusRow.Type;

export const ProjectWorkerFileConflict = Schema.Struct({
  filePath: Schema.String,
  workerThreadIds: Schema.Array(ThreadId),
});
export type ProjectWorkerFileConflict = typeof ProjectWorkerFileConflict.Type;

export const ProjectAssemblyStatusInput = Schema.Struct({
  projectId: ProjectId,
});
export type ProjectAssemblyStatusInput = typeof ProjectAssemblyStatusInput.Type;

export const ProjectAssemblyStatus = Schema.Struct({
  projectId: ProjectId,
  defaultBranch: Schema.NullOr(GitRefName),
  workers: Schema.Array(ProjectWorkerStatusRow),
  conflicts: Schema.Array(ProjectWorkerFileConflict),
  checkedAt: IsoDateTime,
});
export type ProjectAssemblyStatus = typeof ProjectAssemblyStatus.Type;

export const ProjectAssemblyMergeStrategy = Schema.Literals(["merge", "squash", "cherry-pick"]);
export type ProjectAssemblyMergeStrategy = typeof ProjectAssemblyMergeStrategy.Type;

export const ProjectAssemblyMergeInput = Schema.Struct({
  projectId: ProjectId,
  targetBranch: GitRefName,
  strategy: ProjectAssemblyMergeStrategy,
  orderedWorkerThreadIds: Schema.Array(ThreadId).check(Schema.isMinLength(1)),
});
export type ProjectAssemblyMergeInput = typeof ProjectAssemblyMergeInput.Type;

export const ProjectAssemblyMergeResult = Schema.Struct({
  projectId: ProjectId,
  integrationBranch: GitRefName,
  integrationWorktreePath: TrimmedNonEmptyString,
  mergedWorkerThreadIds: Schema.Array(ThreadId),
  conflictedWorkerThreadId: Schema.NullOr(ThreadId),
  conflictFiles: Schema.Array(Schema.String),
});
export type ProjectAssemblyMergeResult = typeof ProjectAssemblyMergeResult.Type;

export class ProjectAssemblyError extends Schema.TaggedError<ProjectAssemblyError>()(
  "ProjectAssemblyError",
  {
    projectId: ProjectId,
    code: Schema.Literals([
      "project_not_found",
      "not_git_repository",
      "worker_not_found",
      "worker_without_branch",
      "worker_dirty_worktree",
      "operation_failed",
    ]),
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
