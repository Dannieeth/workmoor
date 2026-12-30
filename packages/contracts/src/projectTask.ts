import {
  GitRefName,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProjectWorkerTaskRole } from "./project.ts";
import * as Schema from "effect/Schema";

export const ProjectTaskStatus = Schema.Literals([
  "planned",
  "queued",
  "running",
  "needs_input",
  "review",
  "done",
  "failed",
  "cancelled",
]);
export type ProjectTaskStatus = typeof ProjectTaskStatus.Type;

export const ProjectTaskRepositoryBaseline = Schema.Struct({
  path: TrimmedNonEmptyString,
  baseCommit: Schema.NullOr(TrimmedNonEmptyString),
  branch: Schema.NullOr(GitRefName),
});
export type ProjectTaskRepositoryBaseline = typeof ProjectTaskRepositoryBaseline.Type;

export const ProjectTask = Schema.Struct({
  id: TrimmedNonEmptyString,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  objective: Schema.String,
  acceptance: Schema.String,
  role: ProjectWorkerTaskRole,
  status: ProjectTaskStatus,
  dependsOn: Schema.Array(TrimmedNonEmptyString),
  ownedPaths: Schema.Array(TrimmedNonEmptyString),
  workerThreadId: Schema.NullOr(ThreadId),
  repositories: Schema.Array(ProjectTaskRepositoryBaseline),
  resultSummary: Schema.NullOr(Schema.String),
  humanSteered: Schema.Boolean,
  revision: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type ProjectTask = typeof ProjectTask.Type;

export const ProjectTaskListInput = Schema.Struct({
  projectId: ProjectId,
});
export type ProjectTaskListInput = typeof ProjectTaskListInput.Type;

export const ProjectTaskListResult = Schema.Struct({
  projectId: ProjectId,
  tasks: Schema.Array(ProjectTask),
});
export type ProjectTaskListResult = typeof ProjectTaskListResult.Type;

export const ProjectTaskUpsertInput = Schema.Struct({
  projectId: ProjectId,
  id: Schema.optional(TrimmedNonEmptyString),
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  objective: Schema.optional(Schema.String),
  acceptance: Schema.optional(Schema.String),
  role: Schema.optional(ProjectWorkerTaskRole),
  status: Schema.optional(ProjectTaskStatus),
  dependsOn: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  ownedPaths: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  workerThreadId: Schema.optional(Schema.NullOr(ThreadId)),
  repositories: Schema.optional(Schema.Array(ProjectTaskRepositoryBaseline)),
  resultSummary: Schema.optional(Schema.NullOr(Schema.String)),
  humanSteered: Schema.optional(Schema.Boolean),
});
export type ProjectTaskUpsertInput = typeof ProjectTaskUpsertInput.Type;

export const ProjectTaskDeleteInput = Schema.Struct({
  projectId: ProjectId,
  taskId: TrimmedNonEmptyString,
});
export type ProjectTaskDeleteInput = typeof ProjectTaskDeleteInput.Type;

export const ProjectTaskDeleteResult = Schema.Struct({
  projectId: ProjectId,
  taskId: TrimmedNonEmptyString,
  deleted: Schema.Boolean,
});
export type ProjectTaskDeleteResult = typeof ProjectTaskDeleteResult.Type;

export const ProjectTaskHandBackInput = Schema.Struct({
  projectId: ProjectId,
  taskId: Schema.optional(TrimmedNonEmptyString),
  workerThreadId: Schema.optional(ThreadId),
  note: Schema.optional(Schema.String),
});
export type ProjectTaskHandBackInput = typeof ProjectTaskHandBackInput.Type;

export const ProjectTaskHandBackResult = Schema.Struct({
  projectId: ProjectId,
  task: ProjectTask,
  notifiedCoordinator: Schema.Boolean,
});
export type ProjectTaskHandBackResult = typeof ProjectTaskHandBackResult.Type;

export class ProjectTaskError extends Schema.TaggedError<ProjectTaskError>()("ProjectTaskError", {
  projectId: ProjectId,
  taskId: Schema.optional(TrimmedNonEmptyString),
  code: Schema.Literals([
    "project_not_found",
    "task_not_found",
    "invalid_input",
    "operation_failed",
  ]),
  message: TrimmedNonEmptyString,
  cause: Schema.optional(Schema.Defect()),
}) {}
