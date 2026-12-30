import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE projection_projects SET worker_role_model_selections_json = NULL
    WHERE worker_role_model_selections_json IS NOT NULL`;
  yield* sql`UPDATE projection_projects SET worktree_policy_json = json_remove(
      worktree_policy_json,
      '$.roleProfiles.implementation.modelSelection',
      '$.roleProfiles.research.modelSelection',
      '$.roleProfiles.review.modelSelection',
      '$.roleProfiles.design.modelSelection',
      '$.roleProfiles.test.modelSelection',
      '$.roleProfiles.general.modelSelection'
    ) WHERE json_valid(worktree_policy_json) AND worktree_policy_json LIKE '%"modelSelection"%'`;
});
