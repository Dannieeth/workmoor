import { ProjectId, type EnvironmentId } from "@t6tools/contracts/baseSchemas";
import { PullRequestRef } from "@t6tools/contracts/pullRequest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import {
  requestGuarded as request,
  type EnvironmentRpcInput,
  type EnvironmentUnaryRpcTag,
} from "../rpc/client.ts";

const isRef = Schema.is(PullRequestRef);
const hasProjectId = Schema.is(Schema.Struct({ projectId: ProjectId }));

export interface PullRequestRequestOptions {
  /** Called on each successful reply that carries a `projectId`: the project that served it. */
  readonly onServingProject?: (
    environmentId: EnvironmentId,
    reference: PullRequestRef,
    servingProjectId: ProjectId,
  ) => void;
}

export function createPullRequestRequest(options?: PullRequestRequestOptions) {
  return Effect.fn("PullRequestRequest.request")(function* <T extends EnvironmentUnaryRpcTag>(
    tag: T,
    input: EnvironmentRpcInput<T>,
  ) {
    const { target } = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    return yield* request(tag, input).pipe(
      Effect.tap((result) =>
        Effect.sync(() => {
          if (options?.onServingProject === undefined || !isRef(input) || !hasProjectId(result)) {
            return;
          }
          options.onServingProject(target.environmentId, input, result.projectId);
        }),
      ),
    );
  });
}
