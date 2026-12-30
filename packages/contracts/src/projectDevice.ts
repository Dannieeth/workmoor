import * as Schema from "effect/Schema";
import {
  CommandId,
  EnvironmentId,
  GitRefName,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { OrchestrationV2ShellThreadStatus } from "./orchestrationV2.ts";
import { ProjectDevice, ProjectDeviceHome, ProjectWorkerTaskRole } from "./project.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { RuntimeMode } from "./providerPolicy.ts";

export const DEVICE_TASK_MAX_LENGTH = 200_000;
export const DEVICE_MESSAGE_MAX_LENGTH = 32_000;
export const DEVICE_LINKS_MAX = 32;

/**
 * Another machine's server, as this server reaches it. Only the desktop app that holds the SSH
 * forward sends these. They stay in memory, and no read returns one.
 */
export const DeviceLink = Schema.Struct({
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
  /** This computer's end of the SSH forward. */
  httpBaseUrl: TrimmedNonEmptyString,
  bearerToken: TrimmedNonEmptyString,
  /** How Git reaches the machine: the SSH address and the options before it. */
  ssh: Schema.Struct({
    address: TrimmedNonEmptyString,
    args: Schema.Array(Schema.String).check(Schema.isMaxLength(64)),
  }),
});
export type DeviceLink = typeof DeviceLink.Type;

/** The whole list: a machine left out is no longer linked. */
export const DeviceLinksSyncInput = Schema.Struct({
  links: Schema.Array(DeviceLink).check(Schema.isMaxLength(DEVICE_LINKS_MAX)),
});
export type DeviceLinksSyncInput = typeof DeviceLinksSyncInput.Type;

export const DeviceLinksSyncResult = Schema.Struct({ linked: NonNegativeInt });
export type DeviceLinksSyncResult = typeof DeviceLinksSyncResult.Type;

/** `unlinked`: this server was given no way to reach it. `outdated`: its Workmoor is too old. */
export const DeviceConnectionStatus = Schema.Literals([
  "connected",
  "connecting",
  "unlinked",
  "outdated",
]);
export type DeviceConnectionStatus = typeof DeviceConnectionStatus.Type;

export const ProjectDeviceProvider = Schema.Struct({
  instanceId: ProviderInstanceId,
  models: Schema.Array(Schema.String),
});
export type ProjectDeviceProvider = typeof ProjectDeviceProvider.Type;

export const ProjectDeviceStatus = Schema.Struct({
  ...ProjectDevice.fields,
  status: DeviceConnectionStatus,
  /** Null until the machine has answered since this server started. */
  workspaceRoot: Schema.NullOr(Schema.String),
  providers: Schema.Array(ProjectDeviceProvider),
});
export type ProjectDeviceStatus = typeof ProjectDeviceStatus.Type;

/** A worker thread that runs on another device for a coordinator here. */
export const ProjectDeviceWorker = Schema.Struct({
  threadId: ThreadId,
  environmentId: EnvironmentId,
  deviceLabel: Schema.String,
  projectId: ProjectId,
  coordinatorThreadId: ThreadId,
  title: Schema.String,
  role: Schema.NullOr(ProjectWorkerTaskRole),
  status: OrchestrationV2ShellThreadStatus,
  branch: Schema.NullOr(GitRefName),
  /** The ref in this computer's repository that holds the worker's last fetched commits. */
  fetchedRef: Schema.NullOr(Schema.String),
  /** Confirmed commit SHA resolved from `fetchedRef` when the last fetch succeeded. */
  fetchedCommitSha: Schema.optional(Schema.NullOr(Schema.String)),
  /** The remote run ID whose commits are currently stored at `fetchedRef` / `fetchedCommitSha`. */
  fetchedRunId: Schema.optional(Schema.NullOr(Schema.String)),
  /** Latest known remote run ID for freshness verification before assembly. */
  latestRunId: Schema.optional(Schema.NullOr(Schema.String)),
  /** Why the last fetch brought nothing, for the user and the coordinator. */
  fetchError: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type ProjectDeviceWorker = typeof ProjectDeviceWorker.Type;

export const ProjectDevicesReadInput = Schema.Struct({ projectId: ProjectId });
export type ProjectDevicesReadInput = typeof ProjectDevicesReadInput.Type;

export const ProjectDevicesSnapshot = Schema.Struct({
  projectId: ProjectId,
  /** The device this project's coordinator is on, when that is another one. */
  home: Schema.NullOr(ProjectDeviceHome),
  devices: Schema.Array(ProjectDeviceStatus),
  /** Machines this server can reach and the project does not use yet. */
  available: Schema.Array(Schema.Struct({ environmentId: EnvironmentId, label: Schema.String })),
  workers: Schema.Array(ProjectDeviceWorker),
});
export type ProjectDevicesSnapshot = typeof ProjectDevicesSnapshot.Type;

export const ProjectDeviceAddInput = Schema.Struct({
  projectId: ProjectId,
  environmentId: EnvironmentId,
  /** The project on that device which holds the same code. */
  deviceProjectId: ProjectId,
});
export type ProjectDeviceAddInput = typeof ProjectDeviceAddInput.Type;

export const ProjectDeviceRemoveInput = Schema.Struct({
  projectId: ProjectId,
  environmentId: EnvironmentId,
});
export type ProjectDeviceRemoveInput = typeof ProjectDeviceRemoveInput.Type;

/** Sent to the device being added or removed. `expected` guards a leave against a newer home. */
export const ProjectDeviceSetHomeInput = Schema.Struct({
  projectId: ProjectId,
  home: Schema.NullOr(ProjectDeviceHome),
  expected: Schema.optional(EnvironmentId),
});
export type ProjectDeviceSetHomeInput = typeof ProjectDeviceSetHomeInput.Type;

export const ProjectDeviceSetHomeResult = Schema.Struct({
  projectId: ProjectId,
  title: Schema.String,
  workspaceRoot: Schema.String,
});
export type ProjectDeviceSetHomeResult = typeof ProjectDeviceSetHomeResult.Type;

/** The thread on the home device a worker belongs to. */
export const DeviceCoordinatorReference = Schema.Struct({
  environmentId: EnvironmentId,
  environmentLabel: TrimmedNonEmptyString,
  threadId: ThreadId,
  title: Schema.String,
});
export type DeviceCoordinatorReference = typeof DeviceCoordinatorReference.Type;

/** Sent by the home device's server to the device that runs the worker. */
export const DeviceWorkerLaunchInput = Schema.Struct({
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  projectId: ProjectId,
  coordinator: DeviceCoordinatorReference,
  title: TrimmedNonEmptyString,
  task: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(DEVICE_TASK_MAX_LENGTH)),
  modelSelection: Schema.optional(ModelSelection),
  runtimeMode: RuntimeMode,
  role: Schema.optional(ProjectWorkerTaskRole),
  /** When true, remote host refuses to launch unless the resolved provider enforces Layer-2 tool gating. */
  requireEnforcedToolGating: Schema.optional(Schema.Boolean),
  /** A commit the home device pushed here for a new worktree. Null works in the project folder. */
  baseCommit: Schema.NullOr(GitRefName),
});
export type DeviceWorkerLaunchInput = typeof DeviceWorkerLaunchInput.Type;

export const DeviceWorkerLaunchResult = Schema.Struct({
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  modelSelection: ModelSelection,
});
export type DeviceWorkerLaunchResult = typeof DeviceWorkerLaunchResult.Type;

/** A message for a worker, sent to the device it runs on. */
export const DeviceWorkerMessageInput = Schema.Struct({
  commandId: CommandId,
  messageId: MessageId,
  threadId: ThreadId,
  from: DeviceCoordinatorReference,
  text: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(DEVICE_MESSAGE_MAX_LENGTH)),
});
export type DeviceWorkerMessageInput = typeof DeviceWorkerMessageInput.Type;

export const DeviceWorkerStopInput = Schema.Struct({
  commandId: CommandId,
  threadId: ThreadId,
  /** Only the home a worker belongs to can stop it this way. */
  homeEnvironmentId: EnvironmentId,
});
export type DeviceWorkerStopInput = typeof DeviceWorkerStopInput.Type;

/** What a worker sent, waiting on its device until the home device has taken it. */
export const DeviceOutboxMessage = Schema.Struct({
  id: MessageId,
  fromThreadId: ThreadId,
  fromProjectId: ProjectId,
  fromTitle: Schema.String,
  text: Schema.String,
  createdAt: IsoDateTime,
});
export type DeviceOutboxMessage = typeof DeviceOutboxMessage.Type;

export const DeviceOutboxSubscribeInput = Schema.Struct({ homeEnvironmentId: EnvironmentId });
export type DeviceOutboxSubscribeInput = typeof DeviceOutboxSubscribeInput.Type;

export const DeviceOutboxAckInput = Schema.Struct({
  homeEnvironmentId: EnvironmentId,
  ids: Schema.Array(MessageId).check(Schema.isMaxLength(200)),
});
export type DeviceOutboxAckInput = typeof DeviceOutboxAckInput.Type;

export class ProjectDeviceError extends Schema.TaggedError<ProjectDeviceError>()(
  "ProjectDeviceError",
  {
    code: Schema.Literals([
      "project_not_found",
      "thread_not_found",
      "device_not_found",
      "device_unreachable",
      "device_outdated",
      "invalid_request",
      "code_transfer_failed",
      "operation_failed",
    ]),
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
