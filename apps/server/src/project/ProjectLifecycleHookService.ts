import { IsoDateTime, NonNegativeInt, type ProjectId } from "@t6tools/contracts/baseSchemas";
import {
  PROJECT_LIFECYCLE_HOOK_DEFAULT_TIMEOUT_MS,
  PROJECT_LIFECYCLE_HOOK_MAX_TIMEOUT_MS,
  ProjectLifecycleHookError,
  ProjectLifecycleHookSpec,
  type ProjectLifecycleHookApproveInput,
  type ProjectLifecycleHookEvent,
  type ProjectLifecycleHookListInput,
  type ProjectLifecycleHookListResult,
  type ProjectLifecycleHookRevokeInput,
  type ProjectLifecycleHookRunResult,
  type ProjectLifecycleHookStatus,
} from "@t6tools/contracts/projectHooks";
import { T6_PROJECT_FILE_NAME } from "@t6tools/contracts/t6ProjectFile";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Synchronous SHA-256 hash for hook command content approval.
import * as NodeCrypto from "node:crypto";

import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "./ProjectService.ts";

interface HookApprovalRow {
  readonly project_id: string;
  readonly hook_id: string;
  readonly command_sha256: string;
  readonly approved_at: string;
}

const T6HooksFileSchema = Schema.fromJsonString(
  Schema.Struct({
    lifecycleHooks: Schema.optional(Schema.Array(ProjectLifecycleHookSpec)),
  }),
);
const decodeHooksFile = Schema.decodeUnknownOption(T6HooksFileSchema);

export function computeHookCommandSha256(
  event: ProjectLifecycleHookEvent,
  command: string,
): string {
  return NodeCrypto.createHash("sha256")
    .update(`${event}\n${command.trim()}`, "utf8")
    .digest("hex");
}

export interface ProjectLifecycleHookServiceShape {
  readonly list: (
    input: ProjectLifecycleHookListInput,
  ) => Effect.Effect<ProjectLifecycleHookListResult, ProjectLifecycleHookError>;
  readonly approve: (
    input: ProjectLifecycleHookApproveInput,
  ) => Effect.Effect<ProjectLifecycleHookStatus, ProjectLifecycleHookError>;
  readonly revoke: (
    input: ProjectLifecycleHookRevokeInput,
  ) => Effect.Effect<void, ProjectLifecycleHookError>;
  readonly runForEvent: (input: {
    readonly projectId: ProjectId;
    readonly event: ProjectLifecycleHookEvent;
    readonly cwd: string;
    readonly env?: Readonly<Record<string, string>>;
  }) => Effect.Effect<ReadonlyArray<ProjectLifecycleHookRunResult>, ProjectLifecycleHookError>;
}

export class ProjectLifecycleHookService extends Context.Service<
  ProjectLifecycleHookService,
  ProjectLifecycleHookServiceShape
>()("t6/project/ProjectLifecycleHookService") {}

export const makeProjectLifecycleHookService = Effect.fn("ProjectLifecycleHookService.make")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const projects = yield* ProjectService.ProjectService;
    const processRunner = yield* ProcessRunner.ProcessRunner;

    const mapError =
      (projectId: ProjectId, message: string) =>
      (cause: unknown): ProjectLifecycleHookError =>
        new ProjectLifecycleHookError({
          projectId,
          code: "operation_failed",
          message,
          cause,
        });

    const requireProject = Effect.fn("ProjectLifecycleHookService.requireProject")(function* (
      projectId: ProjectId,
    ) {
      const projOpt = yield* projects
        .getById(projectId)
        .pipe(Effect.mapError(mapError(projectId, "Failed to load project.")));
      if (Option.isNone(projOpt) || projOpt.value.deletedAt !== null) {
        return yield* new ProjectLifecycleHookError({
          projectId,
          code: "project_not_found",
          message: `Project '${projectId}' was not found.`,
        });
      }
      return projOpt.value;
    });

    const loadSpecs = Effect.fn("ProjectLifecycleHookService.loadSpecs")(function* (
      workspaceRoot: string,
    ) {
      const configPath = path.join(workspaceRoot, T6_PROJECT_FILE_NAME);
      const stat = yield* fileSystem.lstat(configPath).pipe(Effect.orElseSucceed(() => null));
      if (stat === null || stat.type !== "File") {
        return [] as ReadonlyArray<ProjectLifecycleHookSpec>;
      }
      const raw = yield* fileSystem
        .readFileString(configPath)
        .pipe(Effect.orElseSucceed(() => null));
      if (raw === null) return [] as ReadonlyArray<ProjectLifecycleHookSpec>;
      const parsed = decodeHooksFile(raw);
      return Option.isSome(parsed) ? (parsed.value.lifecycleHooks ?? []) : [];
    });

    const list: ProjectLifecycleHookServiceShape["list"] = Effect.fn(
      "ProjectLifecycleHookService.list",
    )(function* (input) {
      const project = yield* requireProject(input.projectId);
      const specs = yield* loadSpecs(project.workspaceRoot);
      const approvals = yield* sql<HookApprovalRow>`
        SELECT project_id, hook_id, command_sha256, approved_at
        FROM project_hook_approvals
        WHERE project_id = ${input.projectId}
      `.pipe(Effect.mapError(mapError(input.projectId, "Failed to read hook approvals.")));
      const approvalByHookId = new Map(approvals.map((row) => [row.hook_id, row]));

      const hooks: Array<ProjectLifecycleHookStatus> = specs.map((spec) => {
        const commandSha256 = computeHookCommandSha256(spec.event, spec.command);
        const approval = approvalByHookId.get(spec.id);
        const approved = approval !== undefined && approval.command_sha256 === commandSha256;
        return {
          spec,
          commandSha256,
          approved,
          approvedAt: approved ? (approval.approved_at as IsoDateTime) : null,
        };
      });

      return { projectId: input.projectId, hooks };
    });

    const approve: ProjectLifecycleHookServiceShape["approve"] = Effect.fn(
      "ProjectLifecycleHookService.approve",
    )(function* (input) {
      const project = yield* requireProject(input.projectId);
      const specs = yield* loadSpecs(project.workspaceRoot);
      const spec = specs.find((candidate) => candidate.id === input.hookId);
      if (spec === undefined) {
        return yield* new ProjectLifecycleHookError({
          projectId: input.projectId,
          code: "hook_not_found",
          message: `Lifecycle hook '${input.hookId}' was not found in ${T6_PROJECT_FILE_NAME}.`,
        });
      }
      const currentSha = computeHookCommandSha256(spec.event, spec.command);
      if (currentSha !== input.commandSha256) {
        return yield* new ProjectLifecycleHookError({
          projectId: input.projectId,
          code: "hash_mismatch",
          message: `Hook '${input.hookId}' command changed since review. Reload and re-approve the updated command.`,
        });
      }
      const now = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
      yield* sql`
        INSERT INTO project_hook_approvals (project_id, hook_id, command_sha256, approved_at)
        VALUES (${input.projectId}, ${input.hookId}, ${currentSha}, ${now})
        ON CONFLICT(project_id, hook_id) DO UPDATE SET
          command_sha256 = excluded.command_sha256,
          approved_at = excluded.approved_at
      `.pipe(Effect.mapError(mapError(input.projectId, "Failed to save hook approval.")));

      return {
        spec,
        commandSha256: currentSha,
        approved: true,
        approvedAt: now,
      };
    });

    const revoke: ProjectLifecycleHookServiceShape["revoke"] = Effect.fn(
      "ProjectLifecycleHookService.revoke",
    )(function* (input) {
      yield* requireProject(input.projectId);
      yield* sql`
        DELETE FROM project_hook_approvals
        WHERE project_id = ${input.projectId} AND hook_id = ${input.hookId}
      `.pipe(Effect.mapError(mapError(input.projectId, "Failed to revoke hook approval.")));
    });

    const runForEvent: ProjectLifecycleHookServiceShape["runForEvent"] = Effect.fn(
      "ProjectLifecycleHookService.runForEvent",
    )(function* (input) {
      const { hooks } = yield* list({ projectId: input.projectId });
      const matching = hooks.filter(
        (hook) => hook.spec.event === input.event && hook.spec.enabled !== false,
      );
      const results: Array<ProjectLifecycleHookRunResult> = [];

      for (const hook of matching) {
        if (!hook.approved) {
          results.push({
            hookId: hook.spec.id,
            event: hook.spec.event,
            commandSha256: hook.commandSha256,
            executed: false,
            approved: false,
            exitCode: null,
            stdout: "",
            stderr: "",
            durationMs: NonNegativeInt.make(0),
            blockedReason: `Hook '${hook.spec.id}' is not approved for SHA-256 ${hook.commandSha256.slice(0, 12)}.`,
          });
          continue;
        }
        const timeoutMs = Math.min(
          PROJECT_LIFECYCLE_HOOK_MAX_TIMEOUT_MS,
          hook.spec.timeoutMs ?? PROJECT_LIFECYCLE_HOOK_DEFAULT_TIMEOUT_MS,
        );
        const startMs = DateTime.toEpochMillis(yield* DateTime.now);
        const runOut = yield* processRunner
          .run({
            command: "/bin/sh",
            args: ["-lc", hook.spec.command],
            cwd: input.cwd,
            timeout: `${timeoutMs} millis`,
            ...(input.env
              ? {
                  env: {
                    ...process.env,
                    ...input.env,
                    T6_PROJECT_ID: input.projectId,
                    T6_HOOK_EVENT: input.event,
                  },
                }
              : {
                  env: {
                    ...process.env,
                    T6_PROJECT_ID: input.projectId,
                    T6_HOOK_EVENT: input.event,
                  },
                }),
          })
          .pipe(Effect.orElseSucceed(() => null));
        const endMs = DateTime.toEpochMillis(yield* DateTime.now);
        const durationMs = NonNegativeInt.make(Math.max(0, endMs - startMs));

        if (runOut === null) {
          results.push({
            hookId: hook.spec.id,
            event: hook.spec.event,
            commandSha256: hook.commandSha256,
            executed: true,
            approved: true,
            exitCode: null,
            stdout: "",
            stderr: "Hook command timed out or failed to execute.",
            durationMs,
            blockedReason: null,
          });
          continue;
        }

        results.push({
          hookId: hook.spec.id,
          event: hook.spec.event,
          commandSha256: hook.commandSha256,
          executed: true,
          approved: true,
          exitCode: runOut.code === null ? null : Number(runOut.code),
          stdout: runOut.stdout.slice(0, 8_000),
          stderr: runOut.stderr.slice(0, 8_000),
          durationMs,
          blockedReason: null,
        });
      }

      return results;
    });

    return {
      list,
      approve,
      revoke,
      runForEvent,
    } satisfies ProjectLifecycleHookServiceShape;
  },
);

export const layer = Layer.effect(ProjectLifecycleHookService, makeProjectLifecycleHookService());
