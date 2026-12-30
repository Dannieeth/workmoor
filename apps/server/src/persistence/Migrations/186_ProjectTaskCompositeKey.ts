import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Rebuild project_tasks so (project_id, id) is the composite primary key on databases
  // that already applied an earlier revision of migration 185.
  yield* sql`
    CREATE TABLE IF NOT EXISTS project_tasks_v2 (
      id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      objective TEXT NOT NULL DEFAULT '',
      acceptance TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT 'general',
      status TEXT NOT NULL DEFAULT 'planned',
      depends_on_json TEXT NOT NULL DEFAULT '[]',
      owned_paths_json TEXT NOT NULL DEFAULT '[]',
      worker_thread_id TEXT,
      repositories_json TEXT NOT NULL DEFAULT '[]',
      result_summary TEXT,
      human_steered INTEGER NOT NULL DEFAULT 0,
      revision INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (project_id, id)
    )
  `;
  yield* sql`
    INSERT OR IGNORE INTO project_tasks_v2 (
      id, project_id, title, objective, acceptance, role, status,
      depends_on_json, owned_paths_json, worker_thread_id, repositories_json,
      result_summary, human_steered, revision, created_at, updated_at
    )
    SELECT
      id, project_id, title, objective, acceptance, role, status,
      depends_on_json, owned_paths_json, worker_thread_id, repositories_json,
      result_summary, human_steered, revision, created_at, updated_at
    FROM project_tasks
  `;
  yield* sql`DROP TABLE project_tasks`;
  yield* sql`ALTER TABLE project_tasks_v2 RENAME TO project_tasks`;
  yield* sql`
    CREATE INDEX IF NOT EXISTS project_tasks_project_idx
    ON project_tasks(project_id, updated_at DESC)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS project_tasks_worker_idx
    ON project_tasks(project_id, worker_thread_id)
    WHERE worker_thread_id IS NOT NULL
  `;
});
