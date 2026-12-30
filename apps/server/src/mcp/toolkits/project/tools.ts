import { McpAttachmentInput } from "../attachment/input.ts";
import {
  EnvironmentId,
  GitRefName,
  NonBlankString,
  NonNegativeInt,
  TrimmedNonEmptyString,
  ThreadId,
  RunId,
  ProjectId,
} from "@t6tools/contracts/baseSchemas";
import { ModelSelection } from "@t6tools/contracts/modelSelection";
import { OrchestrationV2RunStatus } from "@t6tools/contracts/orchestrationV2";
import {
  clampedPositiveInt,
  OrchestratorMcpClientRequestId,
  OrchestratorMcpFailure,
  OrchestratorMcpModelSelection,
} from "@t6tools/contracts/orchestratorMcp";
import {
  PROJECT_TRACKED_FOLDERS_MAX,
  Project,
  ProjectCreatePayload,
  ProjectUpdatePayload,
  ProjectWorkerTaskRole,
} from "@t6tools/contracts/project";
import {
  ProjectAssemblyStatus,
  ProjectContextReadEntryInput,
  ProjectContextReadEntryResult,
  ProjectContextSnapshot,
  ProjectMemoryEntry,
} from "@t6tools/contracts/projectContext";
import {
  DEVICE_MESSAGE_MAX_LENGTH,
  ProjectDevicesSnapshot,
  ProjectDeviceWorker,
} from "@t6tools/contracts/projectDevice";
import {
  ProjectKnowledgeEntryKind,
  ProjectKnowledgeReadChunkResult,
  ProjectKnowledgeSearchResult,
} from "@t6tools/contracts/projectKnowledgeSearch";
import {
  ProjectTask,
  ProjectTaskListResult,
  ProjectTaskStatus,
} from "@t6tools/contracts/projectTask";
import { RepositoryIdentity } from "@t6tools/contracts/environment";
import { RuntimeMode, ProviderInteractionMode } from "@t6tools/contracts/providerPolicy";
import {
  SourceControlCloneRepositoryInput,
  SourceControlCloneRepositoryResult,
} from "@t6tools/contracts/sourceControl";
import * as FileSystem from "effect/FileSystem";
import * as DocumentText from "../../../provider/DocumentText.ts";
import * as ServerConfig from "../../../config.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ThreadLaunchService from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SourceControlRepositoryService from "../../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  success: Project,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ProjectService.ProjectService,
    ServerSettings.ServerSettingsService,
    SecureRandom.SecureRandom,
  ],
};
/**
 * A listed project. Clients outside a thread get every `Project` field. An agent's rows only
 * identify the project; `t6_project_read` returns the rest.
 */
const ProjectListRow = Schema.Struct({
  ...Project.fields,
  repositoryIdentity: Schema.optional(
    Schema.NullOr(RepositoryIdentity.mapFields(Struct.mapPick(["locator"], Schema.optional))),
  ),
  ...Struct.map(
    Struct.pick(Project.fields, [
      "defaultModelSelection",
      "scripts",
      "createdAt",
      "updatedAt",
      "deletedAt",
    ]),
    Schema.optional,
  ),
});
export type ProjectListRow = typeof ProjectListRow.Type;
const ProjectListTool = Tool.make("t6_project_list", {
  ...shared,
  description: "List projects. Pages can shift.",
  parameters: Schema.Struct({
    cursor: Schema.optional(NonNegativeInt),
    limit: Schema.optional(clampedPositiveInt(100)),
  }),
  success: Schema.Struct({
    projects: Schema.Array(ProjectListRow),
    nextCursor: Schema.NullOr(NonNegativeInt),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const ProjectReadTool = Tool.make("t6_project_read", {
  ...shared,
  description: "Read one project: workspace and saved scripts.",
  parameters: Schema.Struct({
    projectId: ProjectId,
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const ProjectCreateTool = Tool.make("t6_project_create", {
  ...shared,
  description:
    "Register a project folder. `createWorkspaceRootIfMissing` creates it; a registered folder is rejected. No `workspaceRoot`: makes a git repo from `title` with README, icon, first commit (`commitError` on failure; project still exists). Clone first with `t6_project_clone` if needed.",
  parameters: Schema.Struct({
    ...ProjectCreatePayload.fields,
    workspaceRoot: Schema.optional(ProjectCreatePayload.fields.workspaceRoot),
    defaultModelSelection: Schema.optional(Schema.NullOr(OrchestratorMcpModelSelection)),
  }),
  success: Schema.Struct({ ...Project.fields, commitError: Schema.optional(Schema.String) }),
  dependencies: [...shared.dependencies, ManagedProjectFolders.ManagedProjectFolders],
}).annotate(Tool.Destructive, true);
const ProjectUpdateTool = Tool.make("t6_project_update", {
  ...shared,
  description: "Update one project's settings. Omitted fields are unchanged.",
  parameters: Schema.Struct({
    projectId: ProjectId,
    ...ProjectUpdatePayload.fields,
    defaultModelSelection: Schema.optional(Schema.NullOr(OrchestratorMcpModelSelection)),
  }),
}).annotate(Tool.Destructive, true);
const ProjectDeleteTool = Tool.make("t6_project_delete", {
  ...shared,
  description: "Delete one project. Nonempty needs `force: true`. Folder on disk stays.",
  parameters: Schema.Struct({
    projectId: ProjectId,
    force: Schema.optionalKey(Schema.Boolean),
  }),
  dependencies: [
    ...shared.dependencies,
    ProjectCloneTracker.ProjectCloneTracker,
    ManagedProjectFolders.ManagedProjectFolders,
  ],
}).annotate(Tool.Destructive, true);
const ProjectCloneTool = Tool.make("t6_project_clone", {
  ...shared,
  description:
    "Clone a repository (`destinationPath` new or empty). Register after with `t6_project_create`, with the same `environmentId`.",
  parameters: Schema.Struct({
    ...SourceControlCloneRepositoryInput.fields,
  }),
  success: SourceControlCloneRepositoryResult,
  dependencies: [
    ...shared.dependencies,
    SourceControlRepositoryService.SourceControlRepositoryService,
  ],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);
const ThreadLaunchWorkspaceStrategy = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("root"),
    branch: Schema.optional(GitRefName),
  }),
  Schema.Struct({
    type: Schema.Literal("existing_worktree"),
    worktreePath: TrimmedNonEmptyString,
    branch: Schema.optional(GitRefName),
  }),
  Schema.Struct({
    type: Schema.Literal("worktree"),
    baseRef: Schema.optional(GitRefName),
    branch: Schema.optional(GitRefName),
    startFromOrigin: Schema.optional(Schema.Boolean),
    repositories: Schema.optional(
      Schema.Array(Schema.Struct({ path: NonBlankString }))
        .check(Schema.isMaxLength(PROJECT_TRACKED_FOLDERS_MAX))
        .annotate({
          description: "Tracked Git folders to give a worktree. Default: all, or none above 8.",
        }),
    ),
  }),
]);
const ThreadLaunchTool = Tool.make("t6_thread_launch", {
  ...shared,
  description:
    "Top-level thread. Task in `message`. Inherits project, model, modes (cannot exceed yours). Outside a thread: `projectId` or `scratch`. Reuse `clientRequestId` to retry or check via `t6_thread_list`. Follow: `t6_thread_read`/`t6_thread_wait`. Cite `link`.",
  parameters: Schema.Struct({
    projectId: Schema.optional(ProjectId),
    scratch: Schema.optional(
      Schema.Boolean.annotate({
        description:
          "No project: a new Scratch folder. Not with `projectId` or `workspaceStrategy`.",
      }),
    ),
    reviewPullRequest: Schema.optional(
      Schema.String.annotate({
        description: "Dedicated review thread's PR URL; it settles on merge.",
      }),
    ),
    title: TrimmedNonEmptyString,
    generateTitle: Schema.optional(Schema.Boolean),
    modelSelection: Schema.optional(OrchestratorMcpModelSelection),
    runtimeMode: Schema.optional(RuntimeMode),
    interactionMode: Schema.optional(ProviderInteractionMode),
    workspaceStrategy: Schema.optional(
      ThreadLaunchWorkspaceStrategy.annotate({
        description:
          "worktree: from baseRef. Honor a requested base; else independent work: remote/branch (e.g. origin/main), startFromOrigin true; no remote: local default. Stacked/unpublished: local base, startFromOrigin false. existing_worktree: bind worktreePath. root (default): project checkout, not yours. Uncommitted edits not copied.",
      }),
    ),
    message: Schema.optional(
      Schema.String.check(Schema.isMaxLength(120000)).annotate({
        description: "First prompt. Omit it and `attachments` for idle.",
      }),
    ),
    attachments: Schema.optional(Schema.Array(McpAttachmentInput).check(Schema.isMaxLength(8))),
    outputSchema: Schema.optional(
      Schema.Record(Schema.String, Schema.Json).annotate({
        description: "As in `t6_thread_send`. Needs `message`.",
      }),
    ),
    clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
    notifyOnCompletion: Schema.optional(
      Schema.Boolean.annotate({
        description:
          "Wake you once when its first run ends, only to act on its result. Best effort.",
      }),
    ),
  }),
  success: Schema.Struct({
    threadId: ThreadId,
    link: Schema.optional(Schema.String),
    projectId: ProjectId,
    modelSelection: ModelSelection,
    runId: Schema.NullOr(RunId),
    status: Schema.NullOr(OrchestrationV2RunStatus),
  }),
  dependencies: [
    ...shared.dependencies,
    ThreadLaunchService.ThreadLaunchService,
    ManagedProjectFolders.ManagedProjectFolders,
    GitVcsDriver.GitVcsDriver,
    FileSystem.FileSystem,
    ServerConfig.ServerConfig,
    ServerSettings.ServerSettingsService,
    ProviderRegistry.ProviderRegistry,
    DocumentText.DocumentText,
    Digest.Digest,
  ],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const ProjectContextReadTool = Tool.make("t6_project_context_read", {
  ...shared,
  description:
    "Read the current project's shared context snapshot (instructions, memory index, knowledge files, artifacts), or read the full text of a specific entry by kind and id.",
  parameters: Schema.Struct({
    projectId: Schema.optional(ProjectId),
    kind: Schema.optional(ProjectContextReadEntryInput.fields.kind),
    id: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Union([ProjectContextSnapshot, ProjectContextReadEntryResult]),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ProjectContextWriteArtifactTool = Tool.make("t6_project_context_write_artifact", {
  ...shared,
  description:
    "Save a durable markdown/text artifact into the project's shared context space (artifacts/) so the coordinator and all worker threads can read it.",
  parameters: Schema.Struct({
    projectId: Schema.optional(ProjectId),
    name: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
    content: Schema.String,
    summary: Schema.optional(Schema.String),
  }),
  success: ProjectContextSnapshot,
}).annotate(Tool.Destructive, false);

const ProjectMemoryReadTool = Tool.make("t6_project_memory_read", {
  ...shared,
  description:
    "List shared project memories (optionally filtered by query), or read one memory's full content when id is given.",
  parameters: Schema.Struct({
    projectId: Schema.optional(ProjectId),
    id: Schema.optional(TrimmedNonEmptyString),
    query: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Union([
    Schema.Struct({ memories: Schema.Array(ProjectMemoryEntry) }),
    ProjectContextReadEntryResult,
  ]),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ProjectMemoryWriteTool = Tool.make("t6_project_memory_write", {
  ...shared,
  description:
    "Create or update a shared project memory entry in MEMORY.md + memory/<id>.md so future coordinator and worker threads inherit durable decisions and user corrections.",
  parameters: Schema.Struct({
    projectId: Schema.optional(ProjectId),
    id: Schema.optional(TrimmedNonEmptyString),
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
    summary: TrimmedNonEmptyString.check(Schema.isMaxLength(400)),
    content: Schema.String,
    pinned: Schema.optional(Schema.Boolean),
  }),
  success: ProjectContextSnapshot,
}).annotate(Tool.Destructive, false);

const ProjectWorkersStatusTool = Tool.make("t6_project_workers_status", {
  ...shared,
  description:
    "Inspect all managed worker threads in this project: statuses, models, branches, changed files per worktree, linked PRs, and cross-worktree file conflicts.",
  parameters: Schema.Struct({
    projectId: Schema.optional(ProjectId),
  }),
  success: ProjectAssemblyStatus,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const DeviceThreadTarget = {
  environmentId: EnvironmentId.annotate({
    description: "The device, from t6_project_devices.",
  }),
  threadId: ThreadId,
};

const ProjectDevicesTool = Tool.make("t6_project_devices", {
  ...shared,
  description:
    "List this project's other devices (the user's other machines with a copy of the project): connection, ready providers and models, and the workers running there for this project.",
  parameters: Schema.Struct({ projectId: Schema.optional(ProjectId) }),
  success: ProjectDevicesSnapshot,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ProjectDeviceLaunchTool = Tool.make("t6_project_device_launch", {
  ...shared,
  description:
    "Start a worker on another of this project's devices. It runs with that machine's files, tools and accounts. With isolation 'worktree', your commit is copied there and its commits come back as a ref here when it ends; uncommitted edits stay out both ways. Its end and its messages wake this thread, so do not wait or poll.",
  parameters: Schema.Struct({
    environmentId: DeviceThreadTarget.environmentId,
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
    task: TrimmedNonEmptyString.annotate({
      description: "A complete brief. The worker sees none of this conversation.",
    }),
    role: Schema.optional(ProjectWorkerTaskRole),
    isolation: Schema.optional(
      Schema.Literals(["shared", "worktree"]).annotate({
        description:
          "All roles default to 'worktree' unless project policy overrides it. Use 'shared' for the device's existing folder when there is no Git commit.",
      }),
    ),
    baseBranch: Schema.optional(
      TrimmedNonEmptyString.annotate({
        description:
          "With 'worktree': the ref here to start from, such as another worker's fetchedRef. Default: your commit.",
      }),
    ),
    modelSelection: Schema.optional(
      ModelSelection.annotate({
        description:
          "A provider and model that device lists. Instance ids can differ per device. Defaults to the worker model or inherits the coordinator's model.",
      }),
    ),
    clientRequestId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  }),
  success: Schema.Struct({
    worker: ProjectDeviceWorker,
    link: Schema.String,
    modelSelection: ModelSelection,
  }),
})
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true);

const ProjectDeviceMessageTool = Tool.make("t6_project_device_message", {
  ...shared,
  description:
    "Send a message to a thread of this project on another device. From a worker whose coordinator is on another device, omit environmentId and threadId to reach that coordinator. An answer arrives in this thread as a message.",
  parameters: Schema.Struct({
    environmentId: Schema.optional(DeviceThreadTarget.environmentId),
    threadId: Schema.optional(ThreadId),
    text: TrimmedNonEmptyString.check(Schema.isMaxLength(DEVICE_MESSAGE_MAX_LENGTH - 1_000)),
  }),
  success: Schema.Struct({ sentTo: Schema.String }),
})
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true);

const ProjectDeviceReadTool = Tool.make("t6_project_device_read", {
  ...shared,
  description:
    "Read the latest messages of a thread of this project on another device. A worker's result comes to you by itself, so use this only for more detail.",
  parameters: Schema.Struct({
    ...DeviceThreadTarget,
    limit: Schema.optional(clampedPositiveInt(50)),
  }),
  success: Schema.Struct({
    threadId: ThreadId,
    environmentId: EnvironmentId,
    title: Schema.String,
    status: Schema.String,
    branch: Schema.NullOr(Schema.String),
    messages: Schema.Array(
      Schema.Struct({ role: Schema.String, text: Schema.String, createdAt: Schema.String }),
    ),
  }),
})
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients)
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ProjectDeviceStopTool = Tool.make("t6_project_device_stop", {
  ...shared,
  description: "Stop a worker this project started on another device.",
  parameters: Schema.Struct(DeviceThreadTarget),
  success: Schema.Struct({ stopping: Schema.Literal(true) }),
})
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients)
  .annotate(Tool.Destructive, true);

const ProjectDeviceAddTool = Tool.make("t6_project_device_add", {
  ...shared,
  description:
    "Let this project use another of the user's machines. deviceProjectId is the project on that machine that holds the same code. Only when the user asks.",
  parameters: Schema.Struct({
    projectId: Schema.optional(ProjectId),
    environmentId: DeviceThreadTarget.environmentId,
    deviceProjectId: ProjectId,
  }),
  success: ProjectDevicesSnapshot,
}).annotate(Tool.Destructive, false);

const ProjectDeviceRemoveTool = Tool.make("t6_project_device_remove", {
  ...shared,
  description:
    "Stop using a device for this project. Its project and threads stay on it. Only when the user asks.",
  parameters: Schema.Struct({
    projectId: Schema.optional(ProjectId),
    environmentId: DeviceThreadTarget.environmentId,
  }),
  success: ProjectDevicesSnapshot,
}).annotate(Tool.Destructive, true);

const ProjectTasksListTool = Tool.make("t6_project_tasks_list", {
  ...shared,
  description:
    "List the persistent project task ledger (planned, running, needs_input, review, done, failed, cancelled) with owned paths, baseline commits, and worker thread bindings.",
  parameters: Schema.Struct({
    projectId: Schema.optional(ProjectId),
  }),
  success: ProjectTaskListResult,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ProjectTaskUpsertTool = Tool.make("t6_project_task_upsert", {
  ...shared,
  description:
    "Create or update a task in the persistent project task ledger so the plan survives compaction and coordinator resets.",
  parameters: Schema.Struct({
    projectId: Schema.optional(ProjectId),
    id: Schema.optional(TrimmedNonEmptyString),
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
    objective: Schema.optional(Schema.String),
    acceptance: Schema.optional(Schema.String),
    role: Schema.optional(ProjectWorkerTaskRole),
    status: Schema.optional(ProjectTaskStatus),
    dependsOn: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
    ownedPaths: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
    workerThreadId: Schema.optional(Schema.NullOr(ThreadId)),
    resultSummary: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  success: ProjectTask,
}).annotate(Tool.Destructive, false);

const ProjectKnowledgeSearchTool = Tool.make("t6_project_knowledge_search", {
  ...shared,
  description:
    "Full-text search (SQLite FTS5 with CJK support) across the project's shared memories, knowledge files, and artifacts. Returns ranked snippets with byte offsets for segmented reading.",
  parameters: Schema.Struct({
    projectId: Schema.optional(ProjectId),
    query: TrimmedNonEmptyString.check(Schema.isMaxLength(400)),
    kinds: Schema.optional(Schema.Array(ProjectKnowledgeEntryKind)),
    limit: Schema.optional(clampedPositiveInt(40)),
  }),
  success: ProjectKnowledgeSearchResult,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ProjectKnowledgeReadChunkTool = Tool.make("t6_project_knowledge_read_chunk", {
  ...shared,
  description:
    "Read a specific UTF-8 byte range (offsetBytes + limitBytes) of a project memory, knowledge file, or artifact without loading the entire document into context.",
  parameters: Schema.Struct({
    projectId: Schema.optional(ProjectId),
    kind: ProjectKnowledgeEntryKind,
    id: TrimmedNonEmptyString,
    offsetBytes: Schema.optional(NonNegativeInt),
    limitBytes: Schema.optional(clampedPositiveInt(65_536)),
  }),
  success: ProjectKnowledgeReadChunkResult,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

export const ProjectToolkit = Toolkit.make(
  ThreadLaunchTool,
  ProjectListTool,
  ProjectReadTool,
  ProjectCreateTool,
  ProjectUpdateTool,
  ProjectDeleteTool,
  ProjectCloneTool,
  ProjectContextReadTool,
  ProjectContextWriteArtifactTool,
  ProjectKnowledgeSearchTool,
  ProjectKnowledgeReadChunkTool,
  ProjectMemoryReadTool,
  ProjectMemoryWriteTool,
  ProjectWorkersStatusTool,
  ProjectTasksListTool,
  ProjectTaskUpsertTool,
  ProjectDevicesTool,
  ProjectDeviceAddTool,
  ProjectDeviceRemoveTool,
  ProjectDeviceLaunchTool,
  ProjectDeviceMessageTool,
  ProjectDeviceReadTool,
  ProjectDeviceStopTool,
);
