import { graphemeSegmenter } from "@t6tools/shared/graphemes";

import {
  type CommandId,
  type EventId,
  ProjectId,
  type ThreadId,
} from "@t6tools/contracts/baseSchemas";
import type { ThreadEnvMode } from "@t6tools/contracts/environment";
import { MAX_SCRIPT_ID_LENGTH, SCRIPT_RUN_COMMAND_PATTERN } from "@t6tools/contracts/keybindings";
import type { ModelSelection } from "@t6tools/contracts/modelSelection";
import type {
  ProjectDevice,
  ProjectDeviceHome,
  ProjectIconOverride,
  ProjectScript,
  ProjectTrackedFolder,
  ProjectWorktreePolicy,
} from "@t6tools/contracts/project";
import { countProjectMonogramGraphemes } from "@t6tools/shared/projectMonogram";
import * as DateTime from "effect/DateTime";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { UnsequencedProjectEvent } from "../persistence/OrchestrationEventStore.ts";
import type { ProjectRow } from "./ProjectStore.ts";

export interface ProjectCreateCommand {
  readonly type: "project.create";
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly defaultModelSelection?: ModelSelection | null;
  readonly coordinatorThreadId?: ThreadId | null;
  readonly coordinatorModelSelection?: ModelSelection | null;
  readonly workerDefaultModelSelection?: ModelSelection | null;
  readonly worktreePolicy?: ProjectWorktreePolicy | null;
  readonly useGlobalContext?: boolean;
  readonly scripts?: ReadonlyArray<ProjectScript>;
  readonly trackedFolders?: ReadonlyArray<ProjectTrackedFolder>;
}

export interface ProjectMetaUpdateCommand {
  readonly type: "project.meta.update";
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
  readonly title?: string;
  readonly workspaceRoot?: string;
  readonly defaultModelSelection?: ModelSelection | null;
  readonly coordinatorThreadId?: ThreadId | null;
  readonly coordinatorModelSelection?: ModelSelection | null;
  readonly workerDefaultModelSelection?: ModelSelection | null;
  readonly worktreePolicy?: ProjectWorktreePolicy | null;
  readonly useGlobalContext?: boolean;
  readonly devices?: ReadonlyArray<ProjectDevice>;
  readonly deviceHome?: ProjectDeviceHome | null;
  readonly defaultThreadEnvMode?: ThreadEnvMode | null;
  readonly autoPull?: boolean;
  readonly faviconPath?: string | null;
  readonly projectIcon?: ProjectIconOverride | null;
  readonly scripts?: ReadonlyArray<ProjectScript>;
  readonly trackedFolders?: ReadonlyArray<ProjectTrackedFolder>;
  readonly pinned?: boolean;
  readonly archived?: boolean;
}

export interface ProjectDeleteCommand {
  readonly type: "project.delete";
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
}

export type ProjectCommand = ProjectCreateCommand | ProjectMetaUpdateCommand | ProjectDeleteCommand;

export class ProjectCommandInvariantError extends Schema.TaggedError<ProjectCommandInvariantError>()(
  "ProjectCommandInvariantError",
  {
    commandType: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `Project command invariant failed (${this.commandType}): ${this.detail}`;
  }
}

export class ProjectCommandMissingProjectError extends Schema.TaggedError<ProjectCommandMissingProjectError>()(
  "ProjectCommandMissingProjectError",
  {
    commandType: Schema.String,
    projectId: ProjectId,
  },
) {
  override get message(): string {
    return `Project '${this.projectId}' does not exist for command '${this.commandType}'.`;
  }
}

export class ProjectWorkspaceConflictError extends Schema.TaggedError<ProjectWorkspaceConflictError>()(
  "ProjectWorkspaceConflictError",
  {
    workspaceRoot: Schema.String,
    conflictingProjectId: ProjectId,
  },
) {
  override get message(): string {
    return `Active project '${this.conflictingProjectId}' already exists for workspace root '${this.workspaceRoot}'.`;
  }
}

export const ProjectCommandRejection = Schema.Union([
  ProjectCommandInvariantError,
  ProjectCommandMissingProjectError,
  ProjectWorkspaceConflictError,
]);
export type ProjectCommandRejection = typeof ProjectCommandRejection.Type;

const ProjectCommandRejectionJson = Schema.fromJsonString(ProjectCommandRejection);
export const encodeProjectCommandRejection = Schema.encodeSync(ProjectCommandRejectionJson);
export const decodeProjectCommandRejection = Schema.decodeUnknownOption(
  ProjectCommandRejectionJson,
);

export interface ProjectCommandState {
  readonly project: ProjectRow | undefined;
  readonly workspaceOwner: ProjectRow | undefined;
}

const isScriptRunCommand = Schema.is(SCRIPT_RUN_COMMAND_PATTERN);

/** Read state and commit the planned event under the project lock. */
export function planProjectCommand(input: {
  readonly command: ProjectCommand;
  readonly state: ProjectCommandState;
  readonly eventId: EventId;
  readonly now: DateTime.Utc;
}): Result.Result<UnsequencedProjectEvent, ProjectCommandRejection> {
  const { command, state } = input;
  const invariant = (detail: string) =>
    Result.fail(new ProjectCommandInvariantError({ commandType: command.type, detail }));
  const missingProject = () =>
    Result.fail(
      new ProjectCommandMissingProjectError({
        commandType: command.type,
        projectId: command.projectId,
      }),
    );
  const activeProject = state.project?.deletedAt === null ? state.project : undefined;
  const requireWorkspaceAvailable = (workspaceRoot: string) =>
    state.workspaceOwner === undefined || state.workspaceOwner.projectId === command.projectId
      ? undefined
      : new ProjectWorkspaceConflictError({
          workspaceRoot,
          conflictingProjectId: state.workspaceOwner.projectId,
        });
  const invalidScriptId = (
    scripts: ReadonlyArray<ProjectScript> | undefined,
    existingIds?: ReadonlySet<string>,
  ) => {
    if (scripts === undefined) return undefined;
    for (const script of scripts) {
      if (!existingIds?.has(script.id) && !isScriptRunCommand(`script.${script.id}.run`)) {
        return invariant(
          `Script IDs must be 1-${MAX_SCRIPT_ID_LENGTH} lowercase letters, digits or hyphens, starting with a letter or digit (got ${script.id.length} characters).`,
        );
      }
    }
    return undefined;
  };
  const occurredAt = DateTime.formatIso(input.now);
  const base = {
    eventId: input.eventId,
    aggregateKind: "project" as const,
    aggregateId: command.projectId,
    occurredAt,
    commandId: command.commandId,
    causationEventId: null,
    correlationId: command.commandId,
    metadata: {},
  };

  switch (command.type) {
    case "project.create": {
      if (state.project !== undefined) {
        return invariant(
          `Project '${command.projectId}' already exists and cannot be created twice.`,
        );
      }
      const scriptError = invalidScriptId(command.scripts);
      if (scriptError !== undefined) return scriptError;
      const conflict = requireWorkspaceAvailable(command.workspaceRoot);
      if (conflict !== undefined) return Result.fail(conflict);
      return Result.succeed({
        ...base,
        type: "project.created",
        payload: {
          projectId: command.projectId,
          title: command.title,
          workspaceRoot: command.workspaceRoot,
          defaultModelSelection: command.defaultModelSelection ?? null,
          ...(command.coordinatorThreadId === undefined
            ? {}
            : { coordinatorThreadId: command.coordinatorThreadId }),
          ...(command.coordinatorModelSelection === undefined
            ? {}
            : { coordinatorModelSelection: command.coordinatorModelSelection }),
          ...(command.workerDefaultModelSelection === undefined
            ? {}
            : { workerDefaultModelSelection: command.workerDefaultModelSelection }),
          ...(command.worktreePolicy === undefined
            ? {}
            : { worktreePolicy: command.worktreePolicy }),
          ...(command.useGlobalContext === undefined
            ? {}
            : { useGlobalContext: command.useGlobalContext }),
          faviconPath: null,
          projectIcon: null,
          scripts: command.scripts ?? [],
          ...(command.trackedFolders === undefined || command.trackedFolders.length === 0
            ? {}
            : { trackedFolders: command.trackedFolders }),
          createdAt: occurredAt,
          updatedAt: occurredAt,
        },
      });
    }

    case "project.meta.update": {
      const project = activeProject;
      if (project === undefined) return missingProject();
      if (
        command.projectIcon?.kind === "monogram" &&
        countProjectMonogramGraphemes(command.projectIcon.text, graphemeSegmenter()) > 2
      ) {
        return invariant("Project monograms must contain at most two characters.");
      }
      if (command.scripts !== undefined) {
        // Allow editing or removing persisted invalid script ids, while rejecting new invalid ids.
        const scriptError = invalidScriptId(
          command.scripts,
          new Set(project.scripts.map((script) => script.id)),
        );
        if (scriptError !== undefined) return scriptError;
      }
      if (command.workspaceRoot !== undefined) {
        const conflict = requireWorkspaceAvailable(command.workspaceRoot);
        if (conflict !== undefined) return Result.fail(conflict);
      }
      return Result.succeed({
        ...base,
        type: "project.meta-updated",
        payload: {
          projectId: command.projectId,
          ...(command.title === undefined ? {} : { title: command.title }),
          ...(command.workspaceRoot === undefined ? {} : { workspaceRoot: command.workspaceRoot }),
          ...(command.defaultModelSelection === undefined
            ? {}
            : { defaultModelSelection: command.defaultModelSelection }),
          ...(command.coordinatorThreadId === undefined
            ? {}
            : { coordinatorThreadId: command.coordinatorThreadId }),
          ...(command.coordinatorModelSelection === undefined
            ? {}
            : { coordinatorModelSelection: command.coordinatorModelSelection }),
          ...(command.workerDefaultModelSelection === undefined
            ? {}
            : { workerDefaultModelSelection: command.workerDefaultModelSelection }),
          ...(command.worktreePolicy === undefined
            ? {}
            : { worktreePolicy: command.worktreePolicy }),
          ...(command.useGlobalContext === undefined
            ? {}
            : { useGlobalContext: command.useGlobalContext }),
          ...(command.devices === undefined ? {} : { devices: command.devices }),
          ...(command.deviceHome === undefined ? {} : { deviceHome: command.deviceHome }),
          ...(command.defaultThreadEnvMode === undefined
            ? {}
            : { defaultThreadEnvMode: command.defaultThreadEnvMode }),
          ...(command.autoPull === undefined ? {} : { autoPull: command.autoPull }),
          ...(command.faviconPath === undefined ? {} : { faviconPath: command.faviconPath }),
          ...(command.projectIcon === undefined ? {} : { projectIcon: command.projectIcon }),
          ...(command.scripts === undefined ? {} : { scripts: command.scripts }),
          ...(command.trackedFolders === undefined
            ? {}
            : { trackedFolders: command.trackedFolders }),
          // Repeating a pin or archive keeps the original time.
          ...(command.pinned === undefined
            ? {}
            : { pinnedAt: command.pinned ? (project.pinnedAt ?? occurredAt) : null }),
          ...(command.archived === undefined
            ? {}
            : { archivedAt: command.archived ? (project.archivedAt ?? occurredAt) : null }),
          updatedAt: occurredAt,
        },
      });
    }

    case "project.delete": {
      if (activeProject === undefined) return missingProject();
      // Thread children are deleted by ProjectService before this event commits.
      return Result.succeed({
        ...base,
        type: "project.deleted",
        payload: { projectId: command.projectId, deletedAt: occurredAt },
      });
    }
  }
}
