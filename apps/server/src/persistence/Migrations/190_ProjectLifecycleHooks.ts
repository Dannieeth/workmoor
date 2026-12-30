import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS project_hook_approvals (
      project_id TEXT NOT NULL,
      hook_id TEXT NOT NULL,
      command_sha256 TEXT NOT NULL,
      approved_at TEXT NOT NULL,
      PRIMARY KEY (project_id, hook_id)
    )
  `;
});
