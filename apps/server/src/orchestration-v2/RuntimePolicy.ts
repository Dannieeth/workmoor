import { ProjectId, ThreadId } from "@t6tools/contracts/baseSchemas";
import { managedRuntimeModeCeilingMessage } from "@t6tools/contracts/managedPolicy";
import { ModelSelection } from "@t6tools/contracts/modelSelection";
import { OrchestrationV2AppThread } from "@t6tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t6tools/contracts/providerInstance";
import { isRuntimeModeAbove, RuntimeMode } from "@t6tools/contracts/providerPolicy";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderAdapter from "@t6tools/provider-core/server/ProviderAdapter";
import * as ProjectContextService from "../project/ProjectContextService.ts";
import * as ProjectTaskService from "../project/ProjectTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentSourceControlEnvironment from "../sourceControl/AgentSourceControlEnvironment.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as ProjectStore from "./ProjectStore.ts";

export class RuntimePolicyResolveError extends Schema.TaggedError<RuntimePolicyResolveError>()(
  "RuntimePolicyResolveError",
  {
    projectId: ProjectId,
    providerInstanceId: ProviderInstanceId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to resolve runtime policy for provider instance ${this.providerInstanceId} in project ${this.projectId}.`;
  }
}

/**
 * A turn would start in a mode above the policy's ceiling. The orchestrator refuses those when
 * they are dispatched; this catches the ones it never saw, such as a run resumed after a restart
 * on a thread whose mode predates the policy.
 */
export class RuntimePolicyAboveCeilingError extends Schema.TaggedError<RuntimePolicyAboveCeilingError>()(
  "RuntimePolicyAboveCeilingError",
  {
    threadId: ThreadId,
    runtimeMode: RuntimeMode,
    maxRuntimeMode: RuntimeMode,
    organization: Schema.String,
  },
) {
  override get message(): string {
    return `${managedRuntimeModeCeilingMessage(this.organization, this.maxRuntimeMode)} Switch this thread's mode to continue.`;
  }
}

export const isRuntimePolicyAboveCeilingError = Schema.is(RuntimePolicyAboveCeilingError);

export const RuntimePolicyV2Error = Schema.Union([
  RuntimePolicyResolveError,
  RuntimePolicyAboveCeilingError,
]);
export type RuntimePolicyV2Error = typeof RuntimePolicyV2Error.Type;

export const RuntimePolicyV2Override = Schema.Struct({
  cwd: Schema.optional(Schema.String),
  approvalPolicy: Schema.optional(Schema.Unknown),
  sandboxPolicy: Schema.optional(Schema.Unknown),
  reasoningEffort: Schema.optional(Schema.String),
});
export type RuntimePolicyV2Override = typeof RuntimePolicyV2Override.Type;

export interface RuntimePolicyV2Shape {
  readonly resolve: (input: {
    readonly thread: OrchestrationV2AppThread;
    readonly modelSelection: ModelSelection;
    readonly includeWorkspace?: boolean;
  }) => Effect.Effect<ProviderAdapter.ProviderAdapterRuntimePolicy, RuntimePolicyV2Error>;
}

export class RuntimePolicyV2 extends Context.Service<RuntimePolicyV2, RuntimePolicyV2Shape>()(
  "t6/orchestration-v2/RuntimePolicy/RuntimePolicyV2",
) {}

const runtimePolicyTextEncoder = new TextEncoder();
// Strict combined ceiling below Codex's 4,000-byte additionalContext entry cap.
const COMBINED_PROJECT_CONTEXT_MAX_BYTES = 3_600;

function truncateUtf8ToBytes(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (runtimePolicyTextEncoder.encode(value).length <= maxBytes) return value;
  let low = 0;
  let high = value.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (runtimePolicyTextEncoder.encode(value.slice(0, mid)).length <= maxBytes) low = mid;
    else high = mid - 1;
  }
  // Avoid splitting a UTF-16 surrogate pair (e.g. emoji) at the boundary.
  if (low > 0) {
    const lastUnit = value.charCodeAt(low - 1);
    if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
      low -= 1;
    }
  }
  return value.slice(0, low).trimEnd();
}

export function combineProjectContextWithBudget(
  baseContextPrompt: string,
  taskLedgerSummary: string,
): string {
  const base = baseContextPrompt.trim();
  const ledger = taskLedgerSummary.trim();
  if (ledger === "") {
    if (runtimePolicyTextEncoder.encode(base).length <= COMBINED_PROJECT_CONTEXT_MAX_BYTES) {
      return base;
    }
    const closing = "\n</project_context>";
    const inner = truncateUtf8ToBytes(
      base,
      COMBINED_PROJECT_CONTEXT_MAX_BYTES - runtimePolicyTextEncoder.encode(closing).length,
    );
    return `${inner}${closing}`;
  }
  const openTag = "<project_context>\n";
  const closeTag = "\n</project_context>";
  const wrapperBytes = runtimePolicyTextEncoder.encode(openTag + closeTag).length;
  const maxLedgerBytes = Math.min(1_200, COMBINED_PROJECT_CONTEXT_MAX_BYTES - wrapperBytes);
  const cappedLedger = truncateUtf8ToBytes(ledger, maxLedgerBytes);
  if (base === "") {
    return `${openTag}${cappedLedger}${closeTag}`;
  }
  const closeIndex = base.lastIndexOf("</project_context>");
  const baseWithoutClose = (closeIndex === -1 ? base : base.slice(0, closeIndex)).trimEnd();
  const separator = "\n\n";
  const reservedBytes =
    runtimePolicyTextEncoder.encode(separator).length +
    runtimePolicyTextEncoder.encode(cappedLedger).length +
    runtimePolicyTextEncoder.encode(closeTag).length;
  const maxBaseBytes = Math.max(0, COMBINED_PROJECT_CONTEXT_MAX_BYTES - reservedBytes);
  const fittedBase =
    runtimePolicyTextEncoder.encode(baseWithoutClose).length <= maxBaseBytes
      ? baseWithoutClose
      : `${truncateUtf8ToBytes(baseWithoutClose, Math.max(0, maxBaseBytes - 4))}...`;
  return `${fittedBase}${separator}${cappedLedger}${closeTag}`;
}

export function providerRuntimeMode(
  runtimeMode: RuntimeMode,
  supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined,
): RuntimeMode {
  return supportedRuntimeModes === undefined ||
    supportedRuntimeModes.length === 0 ||
    supportedRuntimeModes.includes(runtimeMode)
    ? runtimeMode
    : "approval-required";
}

const refuseAboveCeiling = (
  managedPolicy: ServerSettings.ServerSettingsService["Service"]["managedPolicy"],
  thread: OrchestrationV2AppThread,
) => {
  const maxRuntimeMode = managedPolicy?.limits?.maxRuntimeMode;
  return managedPolicy !== undefined &&
    maxRuntimeMode !== undefined &&
    isRuntimeModeAbove(thread.runtimeMode, maxRuntimeMode)
    ? Effect.fail(
        new RuntimePolicyAboveCeilingError({
          threadId: thread.id,
          runtimeMode: thread.runtimeMode,
          maxRuntimeMode,
          organization: managedPolicy.organization,
        }),
      )
    : Effect.void;
};

/** Lays the policy's ceiling over another runtime policy, as `layerFromProjectStore` does. */
export const layerEnforcingCeiling: Layer.Layer<
  RuntimePolicyV2,
  never,
  RuntimePolicyV2 | ServerSettings.ServerSettingsService
> = Layer.effect(
  RuntimePolicyV2,
  Effect.gen(function* () {
    const base = yield* RuntimePolicyV2;
    const { managedPolicy } = yield* ServerSettings.ServerSettingsService;
    return RuntimePolicyV2.of({
      resolve: Effect.fn("RuntimePolicyV2.resolveWithinCeiling")(function* (input) {
        yield* refuseAboveCeiling(managedPolicy, input.thread);
        return yield* base.resolve(input);
      }),
    });
  }),
);

export const layerFromProjectStore: Layer.Layer<
  RuntimePolicyV2,
  never,
  | ProjectStore.ProjectStoreV2
  | ProviderInstanceRegistry.ProviderInstanceRegistry
  | ServerSettings.ServerSettingsService
  | WorkspaceFolders.WorkspaceFolders
  | AgentSourceControlEnvironment.AgentSourceControlEnvironment
> = Layer.effect(
  RuntimePolicyV2,
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const projectContext = Option.getOrUndefined(
      yield* Effect.serviceOption(ProjectContextService.ProjectContextService),
    );
    const sqlClient = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
    const agentEnvironment = yield* AgentSourceControlEnvironment.AgentSourceControlEnvironment;
    const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
    const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    // The same ceiling the orchestrator enforces, fixed for the server's life.
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const { managedPolicy } = serverSettings;
    const maxRuntimeMode = managedPolicy?.limits?.maxRuntimeMode;
    return RuntimePolicyV2.of({
      resolve: Effect.fn("RuntimePolicyV2.resolve")(function* (input) {
        yield* refuseAboveCeiling(managedPolicy, input.thread);
        const instance = yield* providerInstances.getInstance(input.modelSelection.instanceId);
        const supportedRuntimeModes =
          instance === undefined
            ? undefined
            : (yield* instance.snapshot.getSnapshot).supportedRuntimeModes;
        const cwd =
          input.thread.worktreePath ??
          (yield* projects.get(input.thread.projectId).pipe(
            Effect.mapError(
              (cause) =>
                new RuntimePolicyResolveError({
                  projectId: input.thread.projectId,
                  providerInstanceId: input.modelSelection.instanceId,
                  cause,
                }),
            ),
            Effect.flatMap(
              Option.match({
                onNone: () =>
                  Effect.fail(
                    new RuntimePolicyResolveError({
                      projectId: input.thread.projectId,
                      providerInstanceId: input.modelSelection.instanceId,
                      cause: "Project not found.",
                    }),
                  ),
                onSome: (project) => Effect.succeed(project.workspaceRoot),
              }),
            ),
          ));
        const policy = {
          runtimeMode: providerRuntimeMode(input.thread.runtimeMode, supportedRuntimeModes),
          interactionMode: input.thread.interactionMode,
          cwd,
          ...(maxRuntimeMode === undefined ? {} : { maxRuntimeMode }),
          ...(input.thread.projectRole == null ? {} : { projectRole: input.thread.projectRole }),
        };
        if (input.includeWorkspace === false)
          return ProviderAdapter.ProviderAdapterRuntimePolicy.make(policy);
        // The turn can still run in its own cwd, as a single-folder thread does.
        const readWorkspace = workspaceFolders
          .forThread({
            projectId: input.thread.projectId,
            worktreePath: input.thread.worktreePath,
          })
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not resolve the thread's tracked folders.", cause).pipe(
                Effect.as(undefined),
              ),
            ),
          );
        // A GitHub token set on the provider instance itself names who that agent is.
        const readEnvironment = serverSettings.getSettings.pipe(
          Effect.map((settings) =>
            (settings.providerInstances[input.modelSelection.instanceId]?.environment ?? []).some(
              (variable) => variable.name === "GH_TOKEN" || variable.name === "GITHUB_TOKEN",
            ),
          ),
          Effect.orElseSucceed(() => false),
          Effect.flatMap((instanceSetsToken) =>
            instanceSetsToken ? Effect.succeed({}) : agentEnvironment.forCheckout(cwd),
          ),
        );
        const readProjectContext =
          projectContext === undefined
            ? Effect.succeed("")
            : projectContext.compilePromptBlock(input.thread.projectId);
        const readTaskLedger =
          sqlClient === undefined || input.thread.projectRole !== "coordinator"
            ? Effect.succeed("")
            : ProjectTaskService.readProjectTaskHandoffSummary(sqlClient, input.thread.projectId);
        const [workspace, environment, baseContextPrompt, taskLedgerSummary] = yield* Effect.all(
          [readWorkspace, readEnvironment, readProjectContext, readTaskLedger],
          { concurrency: 4 },
        );
        const projectContextPrompt = combineProjectContextWithBudget(
          baseContextPrompt,
          taskLedgerSummary,
        );
        return ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          ...policy,
          ...(workspace === undefined || workspace.folders.length === 0 ? {} : { workspace }),
          ...(projectContextPrompt === "" ? {} : { projectContextPrompt }),
          ...(Object.keys(environment).length === 0 ? {} : { environment }),
        });
      }),
    });
  }),
);

export function layerWithOverride(
  override: RuntimePolicyV2Override,
): Layer.Layer<RuntimePolicyV2, never, RuntimePolicyV2> {
  return Layer.effect(
    RuntimePolicyV2,
    Effect.gen(function* () {
      const base = yield* RuntimePolicyV2;
      return {
        resolve: (input) =>
          base.resolve(input).pipe(
            Effect.map((policy) =>
              ProviderAdapter.ProviderAdapterRuntimePolicy.make({
                ...policy,
                ...(override.cwd === undefined ? {} : { cwd: override.cwd }),
                ...(override.approvalPolicy === undefined
                  ? {}
                  : { approvalPolicy: override.approvalPolicy }),
                ...(override.sandboxPolicy === undefined
                  ? {}
                  : { sandboxPolicy: override.sandboxPolicy }),
                ...(override.reasoningEffort === undefined
                  ? {}
                  : { reasoningEffort: override.reasoningEffort }),
              }),
            ),
          ),
      } satisfies RuntimePolicyV2Shape;
    }),
  );
}
