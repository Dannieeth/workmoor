import {
  GitRefName,
  IsoDateTime,
  type ProjectId,
  type ThreadId,
} from "@t6tools/contracts/baseSchemas";
import {
  ProjectAssemblyStep,
  type ProjectAssemblySession,
  type ProjectAssemblySessionStatus,
} from "@t6tools/contracts/projectAssembly";
import {
  ProjectAssemblyError,
  type ProjectAssemblyMergeStrategy,
} from "@t6tools/contracts/projectContext";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as VcsProcess from "../vcs/VcsProcess.ts";

interface AssemblySessionRow {
  readonly project_id: string;
  readonly id: string;
  readonly repo_relative_path: string;
  readonly target_branch: string;
  readonly strategy: string;
  readonly integration_branch: string;
  readonly integration_worktree_path: string;
  readonly status: string;
  readonly steps_json: string;
  readonly current_step_index: number;
  readonly conflict_files_json: string;
  readonly resolver_thread_id: string | null;
  readonly error_message: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

const StepsJsonSchema = Schema.fromJsonString(Schema.Array(ProjectAssemblyStep));
const StringArrayJsonSchema = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeStepsJson = Schema.decodeUnknownOption(StepsJsonSchema);
const decodeStringArrayJson = Schema.decodeUnknownOption(StringArrayJsonSchema);
const encodeStepsJson = Schema.encodeEffect(StepsJsonSchema);
const encodeStringArrayJson = Schema.encodeEffect(StringArrayJsonSchema);

function decodeSessionRow(row: AssemblySessionRow): ProjectAssemblySession {
  const steps = Option.getOrElse(decodeStepsJson(row.steps_json), () => []);
  const conflictFiles = Option.getOrElse(decodeStringArrayJson(row.conflict_files_json), () => []);
  return {
    id: row.id,
    projectId: row.project_id as ProjectId,
    repoRelativePath: row.repo_relative_path,
    targetBranch: GitRefName.make(row.target_branch),
    strategy: row.strategy as ProjectAssemblyMergeStrategy,
    integrationBranch: GitRefName.make(row.integration_branch),
    integrationWorktreePath: row.integration_worktree_path,
    status: row.status as ProjectAssemblySessionStatus,
    steps,
    currentStepIndex: Math.max(0, Math.floor(row.current_step_index)),
    conflictFiles,
    resolverThreadId: row.resolver_thread_id as ThreadId | null,
    errorMessage: row.error_message,
    createdAt: row.created_at as IsoDateTime,
    updatedAt: row.updated_at as IsoDateTime,
  };
}

export interface MergeTreeDryRunOutcome {
  readonly hasConflicts: boolean;
  readonly conflictFiles: ReadonlyArray<string>;
  readonly treeOid: string | null;
  readonly fallbackUsed: boolean;
}

/**
 * Parses `git merge-tree --write-tree --name-only -z <base> <head>` output.
 * Format (git 2.38+):
 *   <tree-oid>\0<conflicted-file-1>\0<conflicted-file-2>\0\0<informational messages...>
 */
export function parseMergeTreeNameOnlyOutput(stdout: string): {
  readonly treeOid: string | null;
  readonly conflictFiles: ReadonlyArray<string>;
} {
  if (stdout.length === 0) return { treeOid: null, conflictFiles: [] };
  const parts = stdout.split("\0");
  const first = parts[0]?.trim() ?? "";
  const treeOid = /^[0-9a-f]{40,64}$/i.test(first) ? first : null;
  const conflictFiles: Array<string> = [];
  for (let i = 1; i < parts.length; i++) {
    const entry = parts[i] ?? "";
    // Empty NUL-delimited field marks the end of conflicted filenames and start of human messages.
    if (entry === "") break;
    conflictFiles.push(entry);
  }
  return { treeOid, conflictFiles };
}

/**
 * Non-destructive conflict trial between `baseRef` and `headCommitSha` using
 * `git merge-tree --write-tree --name-only -z`. Never mutates the working tree or index.
 */
export const runMergeTreeDryRun = Effect.fn("ProjectAssemblySessionStore.runMergeTreeDryRun")(
  function* (input: {
    readonly cwd: string;
    readonly baseRef: string;
    readonly headCommitSha: string;
    readonly vcsProcess: VcsProcess.VcsProcess["Service"];
  }): Effect.fn.Return<MergeTreeDryRunOutcome> {
    const result = yield* input.vcsProcess
      .run({
        operation: "project-assembly-merge-tree-dry-run",
        command: "git",
        args: [
          "merge-tree",
          "--write-tree",
          "--name-only",
          "-z",
          input.baseRef,
          input.headCommitSha,
        ],
        cwd: input.cwd,
        allowNonZeroExit: true,
        timeoutMs: 15_000,
      })
      .pipe(Effect.orElseSucceed(() => null));

    if (result === null) {
      return { hasConflicts: false, conflictFiles: [], treeOid: null, fallbackUsed: true };
    }
    // Exit 0 = clean merge; Exit 1 = merge conflict; Exit 129/128 = unsupported flag (Git < 2.38) or git error.
    if (result.exitCode === 0) {
      const parsed = parseMergeTreeNameOnlyOutput(result.stdout);
      return {
        hasConflicts: false,
        conflictFiles: [],
        treeOid: parsed.treeOid,
        fallbackUsed: false,
      };
    }
    if (result.exitCode === 1) {
      const parsed = parseMergeTreeNameOnlyOutput(result.stdout);
      return {
        hasConflicts: true,
        conflictFiles: parsed.conflictFiles,
        treeOid: parsed.treeOid,
        fallbackUsed: false,
      };
    }
    return { hasConflicts: false, conflictFiles: [], treeOid: null, fallbackUsed: true };
  },
);

export interface ProjectAssemblySessionStoreShape {
  readonly create: (
    session: ProjectAssemblySession,
  ) => Effect.Effect<ProjectAssemblySession, ProjectAssemblyError>;
  readonly get: (
    projectId: ProjectId,
    sessionId: string,
  ) => Effect.Effect<Option.Option<ProjectAssemblySession>, ProjectAssemblyError>;
  readonly list: (input: {
    readonly projectId: ProjectId;
    readonly includeClosed?: boolean;
  }) => Effect.Effect<ReadonlyArray<ProjectAssemblySession>, ProjectAssemblyError>;
  readonly update: (input: {
    readonly projectId: ProjectId;
    readonly sessionId: string;
    readonly status: ProjectAssemblySessionStatus;
    readonly steps: ReadonlyArray<ProjectAssemblyStep>;
    readonly currentStepIndex: number;
    readonly conflictFiles: ReadonlyArray<string>;
    readonly resolverThreadId?: ThreadId | null;
    readonly errorMessage?: string | null;
  }) => Effect.Effect<ProjectAssemblySession, ProjectAssemblyError>;
}

export class ProjectAssemblySessionStore extends Context.Service<
  ProjectAssemblySessionStore,
  ProjectAssemblySessionStoreShape
>()("t6/project/ProjectAssemblySessionStore") {}

export const makeProjectAssemblySessionStore = Effect.fn("ProjectAssemblySessionStore.make")(
  function* () {
    const sql = yield* SqlClient.SqlClient;

    const mapSqlError =
      (projectId: ProjectId, operation: string) =>
      (cause: unknown): ProjectAssemblyError =>
        new ProjectAssemblyError({
          projectId,
          code: "operation_failed",
          message: `Assembly session ${operation} failed.`,
          cause,
        });

    const get: ProjectAssemblySessionStoreShape["get"] = Effect.fn(
      "ProjectAssemblySessionStore.get",
    )(function* (projectId, sessionId) {
      const rows = yield* sql<AssemblySessionRow>`
      SELECT *
      FROM project_assembly_sessions
      WHERE project_id = ${projectId} AND id = ${sessionId}
      LIMIT 1
    `.pipe(Effect.mapError(mapSqlError(projectId, "lookup")));
      const row = rows[0];
      return row === undefined ? Option.none() : Option.some(decodeSessionRow(row));
    });

    const create: ProjectAssemblySessionStoreShape["create"] = Effect.fn(
      "ProjectAssemblySessionStore.create",
    )(function* (session) {
      const stepsJson = yield* encodeStepsJson(session.steps).pipe(
        Effect.mapError(mapSqlError(session.projectId, "encode steps")),
      );
      const conflictFilesJson = yield* encodeStringArrayJson(session.conflictFiles).pipe(
        Effect.mapError(mapSqlError(session.projectId, "encode conflict files")),
      );
      yield* sql`
      INSERT INTO project_assembly_sessions (
        project_id,
        id,
        repo_relative_path,
        target_branch,
        strategy,
        integration_branch,
        integration_worktree_path,
        status,
        steps_json,
        current_step_index,
        conflict_files_json,
        resolver_thread_id,
        error_message,
        created_at,
        updated_at
      )
      VALUES (
        ${session.projectId},
        ${session.id},
        ${session.repoRelativePath},
        ${session.targetBranch},
        ${session.strategy},
        ${session.integrationBranch},
        ${session.integrationWorktreePath},
        ${session.status},
        ${stepsJson},
        ${session.currentStepIndex},
        ${conflictFilesJson},
        ${session.resolverThreadId},
        ${session.errorMessage},
        ${session.createdAt},
        ${session.updatedAt}
      )
    `.pipe(Effect.mapError(mapSqlError(session.projectId, "create")));
      return session;
    });

    const list: ProjectAssemblySessionStoreShape["list"] = Effect.fn(
      "ProjectAssemblySessionStore.list",
    )(function* (input) {
      const rows =
        input.includeClosed === true
          ? yield* sql<AssemblySessionRow>`
            SELECT *
            FROM project_assembly_sessions
            WHERE project_id = ${input.projectId}
            ORDER BY updated_at DESC
            LIMIT 25
          `.pipe(Effect.mapError(mapSqlError(input.projectId, "list")))
          : yield* sql<AssemblySessionRow>`
            SELECT *
            FROM project_assembly_sessions
            WHERE project_id = ${input.projectId}
              AND status IN ('running', 'conflicted', 'failed')
            ORDER BY updated_at DESC
            LIMIT 25
          `.pipe(Effect.mapError(mapSqlError(input.projectId, "list")));
      return rows.map(decodeSessionRow);
    });

    const update: ProjectAssemblySessionStoreShape["update"] = Effect.fn(
      "ProjectAssemblySessionStore.update",
    )(function* (input) {
      const existingOpt = yield* get(input.projectId, input.sessionId);
      if (Option.isNone(existingOpt)) {
        return yield* new ProjectAssemblyError({
          projectId: input.projectId,
          code: "operation_failed",
          message: `Assembly session '${input.sessionId}' was not found.`,
        });
      }
      const existing = existingOpt.value;
      const now = DateTime.formatIso(yield* DateTime.now) as IsoDateTime;
      const nextResolver =
        input.resolverThreadId !== undefined ? input.resolverThreadId : existing.resolverThreadId;
      const nextError =
        input.errorMessage !== undefined ? input.errorMessage : existing.errorMessage;
      const stepsJson = yield* encodeStepsJson(input.steps).pipe(
        Effect.mapError(mapSqlError(input.projectId, "encode steps")),
      );
      const conflictFilesJson = yield* encodeStringArrayJson(input.conflictFiles).pipe(
        Effect.mapError(mapSqlError(input.projectId, "encode conflict files")),
      );

      yield* sql`
      UPDATE project_assembly_sessions
      SET
        status = ${input.status},
        steps_json = ${stepsJson},
        current_step_index = ${input.currentStepIndex},
        conflict_files_json = ${conflictFilesJson},
        resolver_thread_id = ${nextResolver},
        error_message = ${nextError},
        updated_at = ${now}
      WHERE project_id = ${input.projectId} AND id = ${input.sessionId}
    `.pipe(Effect.mapError(mapSqlError(input.projectId, "update")));

      return {
        ...existing,
        status: input.status,
        steps: [...input.steps],
        currentStepIndex: input.currentStepIndex,
        conflictFiles: [...input.conflictFiles],
        resolverThreadId: nextResolver,
        errorMessage: nextError,
        updatedAt: now,
      };
    });

    return {
      create,
      get,
      list,
      update,
    } satisfies ProjectAssemblySessionStoreShape;
  },
);

export const layer = Layer.effect(ProjectAssemblySessionStore, makeProjectAssemblySessionStore());
