import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE project_device_workers ADD COLUMN fetched_commit_sha TEXT`;
  yield* sql`ALTER TABLE project_device_workers ADD COLUMN fetched_run_id TEXT`;
  yield* sql`ALTER TABLE project_device_workers ADD COLUMN latest_run_id TEXT`;
});
