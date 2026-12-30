import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

const REMOTE_DELEGATED_TASK_CONDITION = `origin = 'app_owned' AND child_thread_id IS NULL
  AND json_valid(payload_json) AND json_type(payload_json, '$.remoteChild') = 'object'`;

const OPEN_REMOTE_DELEGATED_TASK = `(
  json_type(payload_json, '$.result') = 'null'
  OR (
    json_extract(payload_json, '$.status') IN ('cancelled', 'interrupted')
    AND json_type(payload_json, '$.remoteChild.stoppedThere') IS NOT 'true'
  )
  OR json_type(payload_json, '$.remoteChild.stoppedThere') = 'false'
)`;

/**
 * The active shell index reads remote delegated tasks' threads from this index alone, and startup
 * recovery seeks the open ones. Neither parses the payloads of the thousands automations finish.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_remote_idx
    ON orchestration_v2_projection_subagents(${OPEN_REMOTE_DELEGATED_TASK}, thread_id)
    WHERE ${REMOTE_DELEGATED_TASK_CONDITION}
  `);
});
