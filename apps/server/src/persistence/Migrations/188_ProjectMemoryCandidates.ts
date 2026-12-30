import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS project_memory_candidates (
      project_id TEXT NOT NULL,
      id TEXT NOT NULL,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      source_kind TEXT NOT NULL DEFAULT 'worker_complete',
      source_thread_id TEXT,
      dedupe_hash TEXT NOT NULL,
      approved_memory_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (project_id, id)
    )
  `;

  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS project_memory_candidates_dedupe_idx
      ON project_memory_candidates (project_id, dedupe_hash)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS project_memory_candidates_status_idx
      ON project_memory_candidates (project_id, status, updated_at DESC)
  `;
});
