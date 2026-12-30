import {
  GitRefName,
  IsoDateTime,
  type ProjectId,
  type ThreadId,
} from "@t6tools/contracts/baseSchemas";
import {
  ProjectTaskRepositoryBaseline,
  type ProjectTaskStatus,
} from "@t6tools/contracts/projectTask";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

interface TaskOutcomeRow {
  readonly id: string;
  readonly project_id: string;
  readonly status: string;
  readonly repositories_json: string;
  readonly result_summary: string | null;
}

const RepositoriesJsonSchema = Schema.fromJsonString(Schema.Array(ProjectTaskRepositoryBaseline));
const decodeRepositoriesJson = Schema.decodeUnknownOption(RepositoriesJsonSchema);
const encodeRepositoriesJson = Schema.encodeEffect(RepositoriesJsonSchema);

/**
 * Atomically syncs a worker thread's terminal or waiting outcome into `project_tasks`.
 * Scoped by `(project_id, worker_thread_id)` and guarded by `status IN ('running', 'needs_input')`
 * so repeated historical reads or stale completions never overwrite user-reopened or closed tasks.
 */
export const syncWorkerTaskOutcomeSql = Effect.fn("projectTaskOutcomeSql.syncWorkerTaskOutcomeSql")(
  function* (
    sql: SqlClient.SqlClient,
    input: {
      readonly projectId: ProjectId;
      readonly workerThreadId: ThreadId;
      readonly status: ProjectTaskStatus;
      readonly branch?: string | null | undefined;
      readonly resultSummary?: string | null | undefined;
    },
  ) {
    const rows = yield* sql<TaskOutcomeRow>`
      SELECT id, project_id, status, repositories_json, result_summary
      FROM project_tasks
      WHERE project_id = ${input.projectId}
        AND worker_thread_id = ${input.workerThreadId}
        AND status IN ('running', 'needs_input')
      ORDER BY updated_at DESC
      LIMIT 1
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<TaskOutcomeRow>));

    const row = rows[0];
    if (row === undefined) return false;

    const repos = Option.getOrElse(decodeRepositoriesJson(row.repositories_json), () => []);
    const nextBranch =
      input.branch !== undefined && input.branch !== null ? GitRefName.make(input.branch) : null;
    const nextRepos =
      nextBranch !== null && repos.length > 0
        ? repos.map((repo, idx) => (idx === 0 ? { ...repo, branch: nextBranch } : repo))
        : repos;
    const nextSummary =
      input.resultSummary !== undefined ? input.resultSummary : row.result_summary;

    const unchanged =
      row.status === input.status &&
      row.result_summary === nextSummary &&
      (nextBranch === null || repos[0]?.branch === nextBranch);
    if (unchanged) return false;

    const encodedRepos = yield* encodeRepositoriesJson(nextRepos).pipe(
      Effect.orElseSucceed(() => row.repositories_json),
    );
    const now = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));

    yield* sql`
      UPDATE project_tasks
      SET
        status = ${input.status},
        repositories_json = ${encodedRepos},
        result_summary = ${nextSummary},
        revision = revision + 1,
        updated_at = ${now}
      WHERE project_id = ${row.project_id}
        AND id = ${row.id}
        AND worker_thread_id = ${input.workerThreadId}
        AND status IN ('running', 'needs_input')
    `.pipe(Effect.ignore);
    return true;
  },
);
