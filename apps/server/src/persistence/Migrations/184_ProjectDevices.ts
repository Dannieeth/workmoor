import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE projection_projects ADD COLUMN devices_json TEXT NOT NULL DEFAULT '[]'`;
  yield* sql`ALTER TABLE projection_projects ADD COLUMN device_home_json TEXT`;

  // Workers on other devices that belong to a coordinator here.
  yield* sql`
    CREATE TABLE IF NOT EXISTS project_device_workers (
      environment_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      device_project_id TEXT NOT NULL,
      coordinator_thread_id TEXT NOT NULL,
      title TEXT NOT NULL,
      role TEXT,
      status TEXT NOT NULL,
      base_commit TEXT,
      branch TEXT,
      fetched_ref TEXT,
      fetch_error TEXT,
      reported_run_id TEXT,
      reported_request_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (environment_id, thread_id)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS project_device_workers_project_idx
    ON project_device_workers(project_id, created_at)
  `;

  // Messages workers here sent to a coordinator on another device. A row goes once it is taken.
  yield* sql`
    CREATE TABLE IF NOT EXISTS project_device_outbox (
      id TEXT PRIMARY KEY,
      home_environment_id TEXT NOT NULL,
      from_thread_id TEXT NOT NULL,
      from_project_id TEXT NOT NULL,
      from_title TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS project_device_outbox_home_idx
    ON project_device_outbox(home_environment_id, created_at)
  `;
});
