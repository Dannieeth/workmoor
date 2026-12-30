import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS project_assembly_sessions (
      project_id TEXT NOT NULL,
      id TEXT NOT NULL,
      repo_relative_path TEXT NOT NULL DEFAULT '',
      target_branch TEXT NOT NULL,
      strategy TEXT NOT NULL,
      integration_branch TEXT NOT NULL,
      integration_worktree_path TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'running',
      steps_json TEXT NOT NULL DEFAULT '[]',
      current_step_index INTEGER NOT NULL DEFAULT 0,
      conflict_files_json TEXT NOT NULL DEFAULT '[]',
      resolver_thread_id TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (project_id, id)
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS project_assembly_sessions_project_status_idx
      ON project_assembly_sessions (project_id, status, updated_at DESC)
  `;
});
