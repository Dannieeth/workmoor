import type { ApplicationProjectEvent } from "@t6tools/contracts/applicationEvent";
import { IsoDateTime, ProjectId, ThreadId } from "@t6tools/contracts/baseSchemas";
import { ThreadEnvMode } from "@t6tools/contracts/environment";
import { ModelSelection } from "@t6tools/contracts/modelSelection";
import type { OrchestrationProjectShell } from "@t6tools/contracts/orchestrationProject";
import {
  StoredProjectIcon,
  ProjectDeviceHome,
  ProjectDevices,
  ProjectScript,
  ProjectTrackedFolders,
  ProjectWorkerRoleModelSelections,
  ProjectWorktreePolicy,
} from "@t6tools/contracts/project";
import * as Context from "effect/Context";
import * as NodeSqliteClient from "@t6tools/shared/nodeSqliteClient";
import { isWindowsAbsolutePath, normalizeProjectPathForComparison } from "@t6tools/shared/path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

export class ProjectStoreV2Error extends Schema.TaggedError<ProjectStoreV2Error>()(
  "ProjectStoreV2Error",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Project store operation '${this.operation}' failed.`;
  }
}

export const ProjectRow = Schema.Struct({
  projectId: ProjectId,
  title: Schema.String,
  hasCustomTitle: Schema.Boolean,
  workspaceRoot: Schema.String,
  defaultModelSelection: Schema.NullOr(ModelSelection),
  coordinatorThreadId: Schema.NullOr(ThreadId),
  coordinatorModelSelection: Schema.NullOr(ModelSelection),
  workerDefaultModelSelection: Schema.NullOr(ModelSelection),
  workerRoleModelSelections: Schema.NullOr(ProjectWorkerRoleModelSelections),
  worktreePolicy: Schema.NullOr(ProjectWorktreePolicy),
  useGlobalContext: Schema.Boolean,
  devices: ProjectDevices,
  deviceHome: Schema.NullOr(ProjectDeviceHome),
  defaultThreadEnvMode: Schema.NullOr(ThreadEnvMode),
  autoPull: Schema.Boolean,
  faviconPath: Schema.NullOr(Schema.String),
  projectIcon: Schema.NullOr(StoredProjectIcon),
  scripts: Schema.Array(ProjectScript),
  trackedFolders: ProjectTrackedFolders,
  pinnedAt: Schema.NullOr(IsoDateTime),
  archivedAt: Schema.NullOr(IsoDateTime),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  deletedAt: Schema.NullOr(IsoDateTime),
});
export type ProjectRow = typeof ProjectRow.Type;

const ProjectDbRow = Schema.Struct({
  ...ProjectRow.fields,
  defaultModelSelection: Schema.NullOr(Schema.fromJsonString(ModelSelection)),
  coordinatorModelSelection: Schema.NullOr(Schema.fromJsonString(ModelSelection)),
  workerDefaultModelSelection: Schema.NullOr(Schema.fromJsonString(ModelSelection)),
  workerRoleModelSelections: Schema.NullOr(Schema.fromJsonString(ProjectWorkerRoleModelSelections)),
  worktreePolicy: Schema.NullOr(Schema.fromJsonString(ProjectWorktreePolicy)),
  useGlobalContext: Schema.BooleanFromBit,
  devices: Schema.fromJsonString(ProjectDevices),
  deviceHome: Schema.NullOr(Schema.fromJsonString(ProjectDeviceHome)),
  hasCustomTitle: Schema.BooleanFromBit,
  autoPull: Schema.BooleanFromBit,
  projectIcon: Schema.NullOr(Schema.fromJsonString(StoredProjectIcon)),
  scripts: Schema.fromJsonString(Schema.Array(ProjectScript)),
  trackedFolders: Schema.fromJsonString(ProjectTrackedFolders),
});

function toShell(row: ProjectRow): OrchestrationProjectShell {
  return {
    id: row.projectId,
    title: row.title,
    hasCustomTitle: row.hasCustomTitle,
    workspaceRoot: row.workspaceRoot,
    repositoryIdentity: null,
    defaultModelSelection: row.defaultModelSelection,
    coordinatorThreadId: row.coordinatorThreadId,
    coordinatorModelSelection: row.coordinatorModelSelection,
    workerDefaultModelSelection: row.workerDefaultModelSelection,
    workerRoleModelSelections: row.workerRoleModelSelections,
    worktreePolicy: row.worktreePolicy,
    useGlobalContext: row.useGlobalContext,
    devices: row.devices,
    deviceHome: row.deviceHome,
    defaultThreadEnvMode: row.defaultThreadEnvMode,
    autoPull: row.autoPull,
    faviconPath: row.faviconPath,
    projectIcon: row.projectIcon,
    scripts: row.scripts,
    trackedFolders: row.trackedFolders,
    pinnedAt: row.pinnedAt,
    archivedAt: row.archivedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export class ProjectStoreV2 extends Context.Service<
  ProjectStoreV2,
  {
    /** Call inside the commit transaction. */
    readonly apply: (event: ApplicationProjectEvent) => Effect.Effect<void, ProjectStoreV2Error>;
    readonly get: (
      projectId: ProjectId,
      options?: { readonly includeDeleted?: boolean },
    ) => Effect.Effect<Option.Option<ProjectRow>, ProjectStoreV2Error>;
    readonly list: (options?: {
      readonly projectIds?: ReadonlyArray<ProjectId>;
      readonly workspaceRoots?: ReadonlyArray<string>;
      readonly includeDeleted?: boolean;
    }) => Effect.Effect<ReadonlyArray<ProjectRow>, ProjectStoreV2Error>;
    /** Workspace roots match by exact string; callers normalize before asking. */
    readonly findActiveByWorkspaceRoot: (
      workspaceRoot: string,
    ) => Effect.Effect<Option.Option<ProjectRow>, ProjectStoreV2Error>;
    readonly getShell: (
      projectId: ProjectId,
    ) => Effect.Effect<Option.Option<OrchestrationProjectShell>, ProjectStoreV2Error>;
    readonly listShells: (options?: {
      readonly projectIds?: ReadonlyArray<ProjectId>;
      readonly workspaceRoots?: ReadonlyArray<string>;
    }) => Effect.Effect<ReadonlyArray<OrchestrationProjectShell>, ProjectStoreV2Error>;
  }
>()("t6/orchestration-v2/ProjectStore/ProjectStoreV2") {}

/** @public */
export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const encodeRow = Schema.encodeEffect(ProjectDbRow);

  const selectRows = SqlSchema.findAll({
    Request: Schema.Struct({
      projectId: Schema.optional(ProjectId),
      projectIds: Schema.optional(Schema.Array(ProjectId)),
      workspaceRoot: Schema.optional(Schema.String),
      workspaceRoots: Schema.optional(Schema.Array(Schema.String)),
      includeDeleted: Schema.Boolean,
    }),
    Result: ProjectDbRow,
    execute: (request) => sql`
      SELECT
        project_id AS "projectId",
        title,
        has_custom_title AS "hasCustomTitle",
        workspace_root AS "workspaceRoot",
        default_model_selection_json AS "defaultModelSelection",
        coordinator_thread_id AS "coordinatorThreadId",
        coordinator_model_selection_json AS "coordinatorModelSelection",
        worker_default_model_selection_json AS "workerDefaultModelSelection",
        worker_role_model_selections_json AS "workerRoleModelSelections",
        worktree_policy_json AS "worktreePolicy",
        use_global_context AS "useGlobalContext",
        devices_json AS "devices",
        device_home_json AS "deviceHome",
        default_thread_env_mode AS "defaultThreadEnvMode",
        auto_pull AS "autoPull",
        favicon_path AS "faviconPath",
        project_icon_json AS "projectIcon",
        scripts_json AS "scripts",
        tracked_folders_json AS "trackedFolders",
        pinned_at AS "pinnedAt",
        archived_at AS "archivedAt",
        created_at AS "createdAt",
        updated_at AS "updatedAt",
        deleted_at AS "deletedAt"
      FROM projection_projects
      WHERE ${sql.and([
        ...(request.includeDeleted ? [] : [sql`deleted_at IS NULL`]),
        ...(request.projectId === undefined ? [] : [sql`project_id = ${request.projectId}`]),
        ...(request.projectIds === undefined ? [] : [sql.in("project_id", request.projectIds)]),
        ...(request.workspaceRoot === undefined
          ? []
          : [sql`workspace_root = ${request.workspaceRoot}`]),
        ...(request.workspaceRoots === undefined
          ? []
          : [sql.in("workspace_root", request.workspaceRoots)]),
      ])}
      ORDER BY created_at ASC, project_id ASC
    `,
  });

  const upsertRow = (row: ProjectRow) =>
    encodeRow(row).pipe(
      Effect.flatMap(
        (encoded) => sql`
          INSERT INTO projection_projects (
            project_id,
            title,
            has_custom_title,
            workspace_root,
            default_model_selection_json,
            coordinator_thread_id,
            coordinator_model_selection_json,
            worker_default_model_selection_json,
            worker_role_model_selections_json,
            worktree_policy_json,
            use_global_context,
            devices_json,
            device_home_json,
            default_thread_env_mode,
            auto_pull,
            favicon_path,
            project_icon_json,
            scripts_json,
            tracked_folders_json,
            pinned_at,
            archived_at,
            threads_converged_at,
            created_at,
            updated_at,
            deleted_at
          )
          VALUES (
            ${encoded.projectId},
            ${encoded.title},
            ${encoded.hasCustomTitle},
            ${encoded.workspaceRoot},
            ${encoded.defaultModelSelection},
            ${encoded.coordinatorThreadId},
            ${encoded.coordinatorModelSelection},
            ${encoded.workerDefaultModelSelection},
            ${encoded.workerRoleModelSelections},
            ${encoded.worktreePolicy},
            ${encoded.useGlobalContext},
            ${encoded.devices},
            ${encoded.deviceHome},
            ${encoded.defaultThreadEnvMode},
            ${encoded.autoPull},
            ${encoded.faviconPath},
            ${encoded.projectIcon},
            ${encoded.scripts},
            ${encoded.trackedFolders},
            ${encoded.pinnedAt},
            ${encoded.archivedAt},
            ${encoded.createdAt},
            ${encoded.createdAt},
            ${encoded.updatedAt},
            ${encoded.deletedAt}
          )
          ON CONFLICT (project_id)
          DO UPDATE SET
            title = CASE
              WHEN projection_projects.has_custom_title = 1 AND excluded.has_custom_title = 0
                THEN projection_projects.title
              ELSE excluded.title
            END,
            has_custom_title = MAX(projection_projects.has_custom_title, excluded.has_custom_title),
            workspace_root = excluded.workspace_root,
            default_model_selection_json = excluded.default_model_selection_json,
            coordinator_thread_id = excluded.coordinator_thread_id,
            coordinator_model_selection_json = excluded.coordinator_model_selection_json,
            worker_default_model_selection_json = excluded.worker_default_model_selection_json,
            worker_role_model_selections_json = excluded.worker_role_model_selections_json,
            worktree_policy_json = excluded.worktree_policy_json,
            use_global_context = excluded.use_global_context,
            devices_json = excluded.devices_json,
            device_home_json = excluded.device_home_json,
            default_thread_env_mode = excluded.default_thread_env_mode,
            auto_pull = excluded.auto_pull,
            favicon_path = excluded.favicon_path,
            project_icon_json = excluded.project_icon_json,
            scripts_json = excluded.scripts_json,
            tracked_folders_json = excluded.tracked_folders_json,
            pinned_at = excluded.pinned_at,
            archived_at = excluded.archived_at,
            created_at = excluded.created_at,
            updated_at = excluded.updated_at,
            deleted_at = excluded.deleted_at
        `,
      ),
    );

  const mapError =
    (operation: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.mapError((cause) => new ProjectStoreV2Error({ operation, cause })));

  const get: ProjectStoreV2["Service"]["get"] = (projectId, options) =>
    selectRows({ projectId, includeDeleted: options?.includeDeleted === true }).pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => Option.fromUndefinedOr(rows[0])),
      mapError("get"),
    );

  const list: ProjectStoreV2["Service"]["list"] = (options) =>
    selectRows({
      ...(options?.projectIds === undefined ? {} : { projectIds: options.projectIds }),
      ...(options?.workspaceRoots === undefined ? {} : { workspaceRoots: options.workspaceRoots }),
      includeDeleted: options?.includeDeleted === true,
    }).pipe(NodeSqliteClient.readOnly, mapError("list"));

  const findActiveByWorkspaceRoot: ProjectStoreV2["Service"]["findActiveByWorkspaceRoot"] = (
    workspaceRoot,
  ) =>
    selectRows({ workspaceRoot, includeDeleted: false }).pipe(
      Effect.flatMap(([exact]) =>
        exact !== undefined || !isWindowsAbsolutePath(workspaceRoot)
          ? Effect.succeed(exact)
          : // Windows paths are case-insensitive: another spelling of the folder is the same project.
            selectRows({ includeDeleted: false }).pipe(
              Effect.map((rows) =>
                rows.find(
                  (row) =>
                    normalizeProjectPathForComparison(row.workspaceRoot) ===
                    normalizeProjectPathForComparison(workspaceRoot),
                ),
              ),
            ),
      ),
      NodeSqliteClient.readOnly,
      Effect.map(Option.fromUndefinedOr),
      mapError("findActiveByWorkspaceRoot"),
    );

  const apply: ProjectStoreV2["Service"]["apply"] = Effect.fn("ProjectStoreV2.apply")(
    function* (event) {
      if (event.type === "project.created") {
        const payload = event.payload;
        return yield* upsertRow({
          projectId: payload.projectId,
          title: payload.title,
          hasCustomTitle: false,
          workspaceRoot: payload.workspaceRoot,
          defaultModelSelection: payload.defaultModelSelection,
          coordinatorThreadId: payload.coordinatorThreadId ?? null,
          coordinatorModelSelection: payload.coordinatorModelSelection ?? null,
          workerDefaultModelSelection: payload.workerDefaultModelSelection ?? null,
          workerRoleModelSelections: null,
          worktreePolicy: payload.worktreePolicy ?? null,
          useGlobalContext: payload.useGlobalContext ?? true,
          devices: [],
          deviceHome: null,
          defaultThreadEnvMode: payload.defaultThreadEnvMode ?? null,
          autoPull: false,
          faviconPath: payload.faviconPath ?? null,
          projectIcon: payload.projectIcon ?? null,
          scripts: payload.scripts,
          trackedFolders: payload.trackedFolders ?? [],
          pinnedAt: null,
          archivedAt: null,
          createdAt: payload.createdAt,
          updatedAt: payload.updatedAt,
          deletedAt: null,
        }).pipe(mapError("apply"));
      }
      const existing = yield* get(event.payload.projectId, { includeDeleted: true });
      if (Option.isNone(existing)) return;
      const row = existing.value;
      if (event.type === "project.deleted") {
        return yield* upsertRow({
          ...row,
          deletedAt: event.payload.deletedAt,
          updatedAt: event.payload.deletedAt,
        }).pipe(mapError("apply"));
      }
      const payload = event.payload;
      yield* upsertRow({
        ...row,
        ...(payload.title === undefined ? {} : { title: payload.title, hasCustomTitle: true }),
        ...(payload.workspaceRoot === undefined ? {} : { workspaceRoot: payload.workspaceRoot }),
        ...(payload.defaultModelSelection === undefined
          ? {}
          : { defaultModelSelection: payload.defaultModelSelection }),
        ...(payload.coordinatorThreadId === undefined
          ? {}
          : { coordinatorThreadId: payload.coordinatorThreadId }),
        ...(payload.coordinatorModelSelection === undefined
          ? {}
          : { coordinatorModelSelection: payload.coordinatorModelSelection }),
        ...(payload.workerDefaultModelSelection === undefined
          ? {}
          : { workerDefaultModelSelection: payload.workerDefaultModelSelection }),
        ...(payload.worktreePolicy === undefined ? {} : { worktreePolicy: payload.worktreePolicy }),
        ...(payload.useGlobalContext === undefined
          ? {}
          : { useGlobalContext: payload.useGlobalContext }),
        ...(payload.devices === undefined ? {} : { devices: payload.devices }),
        ...(payload.deviceHome === undefined ? {} : { deviceHome: payload.deviceHome }),
        ...(payload.defaultThreadEnvMode === undefined
          ? {}
          : { defaultThreadEnvMode: payload.defaultThreadEnvMode }),
        ...(payload.autoPull === undefined ? {} : { autoPull: payload.autoPull }),
        ...(payload.faviconPath === undefined ? {} : { faviconPath: payload.faviconPath }),
        ...(payload.projectIcon === undefined ? {} : { projectIcon: payload.projectIcon }),
        ...(payload.scripts === undefined ? {} : { scripts: payload.scripts }),
        ...(payload.trackedFolders === undefined ? {} : { trackedFolders: payload.trackedFolders }),
        ...(payload.pinnedAt === undefined ? {} : { pinnedAt: payload.pinnedAt }),
        ...(payload.archivedAt === undefined ? {} : { archivedAt: payload.archivedAt }),
        updatedAt: payload.updatedAt,
      }).pipe(mapError("apply"));
    },
  );

  return ProjectStoreV2.of({
    apply,
    get,
    list,
    findActiveByWorkspaceRoot,
    getShell: Effect.fn("ProjectStoreV2.getShell")(function (projectId) {
      return get(projectId).pipe(Effect.map(Option.map(toShell)));
    }),
    listShells: Effect.fn("ProjectStoreV2.listShells")(function (options) {
      return list({
        ...(options?.projectIds === undefined ? {} : { projectIds: options.projectIds }),
        ...(options?.workspaceRoots === undefined
          ? {}
          : { workspaceRoots: options.workspaceRoots }),
      }).pipe(Effect.map((rows) => rows.map(toShell)));
    }),
  });
});

export const layer = Layer.effect(ProjectStoreV2, make);
