import * as Schema from "effect/Schema";
import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const PROJECT_LIFECYCLE_HOOK_MAX_RETRIES = 2;
export const PROJECT_LIFECYCLE_HOOK_DEFAULT_TIMEOUT_MS = 60_000;
export const PROJECT_LIFECYCLE_HOOK_MAX_TIMEOUT_MS = 300_000;

export const ProjectLifecycleHookEvent = Schema.Literals([
  "beforeWorkerDispatch",
  "afterWorktreeCreate",
  "afterRun",
  "beforeAssemblyCommit",
  "afterAssembly",
  "onSettle",
]);
export type ProjectLifecycleHookEvent = typeof ProjectLifecycleHookEvent.Type;

export const ProjectLifecycleHookSpec = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  event: ProjectLifecycleHookEvent,
  command: TrimmedNonEmptyString.check(Schema.isMaxLength(2000)),
  timeoutMs: Schema.optional(PositiveInt),
  /** Applies to `afterRun`: max automatic bounce-backs to the same worker (capped at 2). */
  maxRetries: Schema.optional(NonNegativeInt),
  enabled: Schema.optional(Schema.Boolean),
});
export type ProjectLifecycleHookSpec = typeof ProjectLifecycleHookSpec.Type;

export const ProjectLifecycleHookStatus = Schema.Struct({
  spec: ProjectLifecycleHookSpec,
  commandSha256: TrimmedNonEmptyString,
  approved: Schema.Boolean,
  approvedAt: Schema.NullOr(IsoDateTime),
});
export type ProjectLifecycleHookStatus = typeof ProjectLifecycleHookStatus.Type;

export const ProjectLifecycleHookRunResult = Schema.Struct({
  hookId: TrimmedNonEmptyString,
  event: ProjectLifecycleHookEvent,
  commandSha256: TrimmedNonEmptyString,
  executed: Schema.Boolean,
  approved: Schema.Boolean,
  exitCode: Schema.NullOr(Schema.Number),
  stdout: Schema.String,
  stderr: Schema.String,
  durationMs: NonNegativeInt,
  blockedReason: Schema.NullOr(Schema.String),
});
export type ProjectLifecycleHookRunResult = typeof ProjectLifecycleHookRunResult.Type;

export const ProjectLifecycleHookListInput = Schema.Struct({
  projectId: ProjectId,
});
export type ProjectLifecycleHookListInput = typeof ProjectLifecycleHookListInput.Type;

export const ProjectLifecycleHookListResult = Schema.Struct({
  projectId: ProjectId,
  hooks: Schema.Array(ProjectLifecycleHookStatus),
});
export type ProjectLifecycleHookListResult = typeof ProjectLifecycleHookListResult.Type;

export const ProjectLifecycleHookApproveInput = Schema.Struct({
  projectId: ProjectId,
  hookId: TrimmedNonEmptyString,
  commandSha256: TrimmedNonEmptyString,
});
export type ProjectLifecycleHookApproveInput = typeof ProjectLifecycleHookApproveInput.Type;

export const ProjectLifecycleHookRevokeInput = Schema.Struct({
  projectId: ProjectId,
  hookId: TrimmedNonEmptyString,
});
export type ProjectLifecycleHookRevokeInput = typeof ProjectLifecycleHookRevokeInput.Type;

export class ProjectLifecycleHookError extends Schema.TaggedError<ProjectLifecycleHookError>()(
  "ProjectLifecycleHookError",
  {
    projectId: ProjectId,
    code: Schema.Literals([
      "project_not_found",
      "hook_not_found",
      "hash_mismatch",
      "operation_failed",
    ]),
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
