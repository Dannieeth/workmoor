import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Adds Project coordinator/worker workspace columns and rebuilds the active/settled thread shell
// indexes to include $.projectRole so idle project worker threads stay visible without parsing JSON.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE projection_projects ADD COLUMN coordinator_thread_id TEXT`;
  yield* sql`ALTER TABLE projection_projects ADD COLUMN coordinator_model_selection_json TEXT`;
  yield* sql`ALTER TABLE projection_projects ADD COLUMN worker_default_model_selection_json TEXT`;
  yield* sql`ALTER TABLE projection_projects ADD COLUMN worker_role_model_selections_json TEXT`;
  yield* sql`ALTER TABLE projection_projects ADD COLUMN worktree_policy_json TEXT`;
  yield* sql`ALTER TABLE projection_projects ADD COLUMN use_global_context INTEGER NOT NULL DEFAULT 1`;

  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_threads_active_shell_idx`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_threads_active_shell_idx
    ON orchestration_v2_projection_threads(
      updated_at,
      thread_id,
      project_id,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.relationshipToParent') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.parentThreadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.rootThreadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.sideChat') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.workflowStep') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.projectRole') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.environmentId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.threadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.title') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledOverride') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledAt') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.pinnedAt') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.pinOrderKey') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.snoozedUntil') END,
      CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.pullRequests[0]') END
    )
    WHERE deleted_at IS NULL AND archived_at IS NULL
  `;
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_threads_project_settled_idx`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_threads_project_settled_idx
    ON orchestration_v2_projection_threads(
      project_id,
      deleted_at,
      archived_at,
      thread_id,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.relationshipToParent') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.rootThreadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.sideChat') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.workflowStep') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.projectRole') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.environmentId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.threadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledOverride') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledAt') END
    )
  `;
});
