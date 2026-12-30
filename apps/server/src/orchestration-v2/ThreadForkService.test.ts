import { assert, it } from "@effect/vitest";
import {
  CommandId,
  ContextTransferId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t6tools/contracts/baseSchemas";
import type { ModelSelection } from "@t6tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t6tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t6tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as ThreadForkService from "./ThreadForkService.ts";

const sourceThreadId = ThreadId.make("thread:fork-snoozed-source");
const targetThreadId = ThreadId.make("thread:fork-awake-target");
const sourceRunId = RunId.make("run:fork-snoozed-source");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = {
  instanceId: providerInstanceId,
  model: "gpt-5.4",
} satisfies ModelSelection;
const sourceCreatedAt = DateTime.makeUnsafe("2026-07-24T09:00:00.000Z");
const snoozedAt = DateTime.makeUnsafe("2026-07-24T09:05:00.000Z");
const snoozedUntil = DateTime.makeUnsafe("2026-07-25T09:00:00.000Z");
const forkCreatedAt = DateTime.makeUnsafe("2026-07-24T09:10:00.000Z");

function makeSourceThread(): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id: sourceThreadId,
    projectId: ProjectId.make("project:fork-snooze"),
    title: "Snoozed source",
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "plan",
    branch: "feature/source",
    worktreePath: "/tmp/source-worktree",
    activeProviderThreadId: ProviderThreadId.make("provider-thread:fork-snoozed-source"),
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: sourceThreadId,
    },
    forkedFrom: null,
    createdAt: sourceCreatedAt,
    updatedAt: snoozedAt,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    snoozedUntil,
    snoozedAt,
    deletedAt: null,
  };
}

function makeSourceRun(status: OrchestrationV2Run["status"]): OrchestrationV2Run {
  return {
    id: sourceRunId,
    threadId: sourceThreadId,
    ordinal: 1,
    providerInstanceId,
    modelSelection,
    providerThreadId: ProviderThreadId.make("provider-thread:fork-snoozed-source"),
    userMessageId: MessageId.make("message:fork-snoozed-source"),
    rootNodeId: null,
    activeAttemptId: null,
    status,
    queuePosition: null,
    requestedAt: sourceCreatedAt,
    startedAt: sourceCreatedAt,
    completedAt: snoozedAt,
    checkpointId: null,
    contextHandoffId: null,
  };
}

function makeSourceProjection(sourceRun: OrchestrationV2Run): OrchestrationV2ThreadProjection {
  return {
    thread: makeSourceThread(),
    runs: [sourceRun],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: snoozedAt,
  };
}

const planFork = (
  sourceRun: OrchestrationV2Run,
  sourceProjection = makeSourceProjection(sourceRun),
  options: { readonly sideChat?: boolean } = {},
) =>
  Effect.gen(function* () {
    const service = yield* ThreadForkService.ThreadForkServiceV2;
    return yield* service.plan({
      sourceProjection,
      sourceRun,
      sourceProviderThread: undefined,
      canonicalSourcePoint: {
        threadId: sourceThreadId,
        runId: sourceRunId,
      },
      transferId: ContextTransferId.make("context-transfer:fork-snoozed-source"),
      targetThreadId,
      title: "Awake fork",
      ...options,
      createdBy: "user",
      creationSource: "web",
      createdAt: forkCreatedAt,
    });
  }).pipe(Effect.provide(ThreadForkService.layer));

it.effect("does not carry the source's rollback, limit recovery, move or title job state", () =>
  Effect.gen(function* () {
    const sourceRun = makeSourceRun("completed");
    const sourceThread: OrchestrationV2AppThread = {
      ...makeSourceThread(),
      rollbackRequestId: CommandId.make("command:source-rollback"),
      rollbackFailure: {
        requestId: CommandId.make("command:source-rollback-failed"),
        message: "Rollback failed",
      },
      rollbackUnrestored: {
        requestId: CommandId.make("command:source-rollback-unrestored"),
        repositories: ["repo-a"],
      },
      limitRecovery: {
        runId: sourceRunId,
        resetAt: "2026-07-25T09:00:00.000Z",
        autoResume: true,
      },
      unsettledAt: sourceCreatedAt,
      lastTitleRegeneration: {
        requestId: CommandId.make("command:source-title"),
        completedAt: snoozedAt,
        status: "renamed",
      },
    };
    const result = yield* planFork(sourceRun, {
      ...makeSourceProjection(sourceRun),
      thread: sourceThread,
    });

    const sourceOnlyFields = [
      "rollbackRequestId",
      "rollbackFailure",
      "rollbackUnrestored",
      "limitRecovery",
      "unsettledAt",
      "lastTitleRegeneration",
    ] as const;
    assert.deepEqual(
      sourceOnlyFields.filter((field) => result.targetThread[field] != null),
      [],
    );
  }),
);

it.effect("rejects in-progress and rolled-back fork sources", () =>
  Effect.gen(function* () {
    for (const status of ["running", "rolled_back"] as const) {
      const sourceRun = makeSourceRun(status);
      const error = yield* planFork(sourceRun).pipe(Effect.flip);
      assert.equal(error._tag, "ThreadForkPlanError");
      assert.equal(error.sourceThreadId, sourceThreadId);
      assert.equal(error.targetThreadId, targetThreadId);
      assert.equal(error.cause, ThreadForkService.forkableSourceRunStatusError(sourceRun));
    }
  }),
);

it.effect("marks only requested forks as side chats and inherits parent permissions", () =>
  Effect.gen(function* () {
    const sourceRun = makeSourceRun("completed");
    const sideChat = yield* planFork(sourceRun, makeSourceProjection(sourceRun), {
      sideChat: true,
    });
    assert.isTrue(sideChat.targetThread.lineage.sideChat);
    assert.equal(sideChat.targetThread.runtimeMode, "full-access");
    for (const runtimeMode of [
      "approval-required",
      "auto-accept-edits",
      "auto",
      "full-access",
    ] as const) {
      const source = makeSourceProjection(sourceRun);
      const inherited = yield* planFork(
        sourceRun,
        {
          ...source,
          thread: { ...source.thread, runtimeMode },
        },
        { sideChat: true },
      );
      assert.equal(inherited.targetThread.runtimeMode, runtimeMode);
    }

    const sideChatSource = makeSourceProjection(sourceRun);
    const contextThreadId = ThreadId.make("thread:context-source");
    const sideChatProjection = {
      ...sideChatSource,
      thread: {
        ...sideChatSource.thread,
        lineage: {
          rootThreadId: ThreadId.make("thread:family-root"),
          parentThreadId: contextThreadId,
          relationshipToParent: "fork" as const,
          sideChat: true,
        },
      },
    };
    const forkOfSideChat = yield* planFork(sourceRun, sideChatProjection);
    assert.isUndefined(forkOfSideChat.targetThread.lineage.sideChat);
    assert.equal(forkOfSideChat.targetThread.lineage.sideChatContextThreadId, contextThreadId);
    assert.equal(forkOfSideChat.targetThread.lineage.parentThreadId, sourceThreadId);
    assert.equal(forkOfSideChat.targetThread.runtimeMode, "full-access");

    const nested = yield* planFork(sourceRun, sideChatProjection, { sideChat: true }).pipe(
      Effect.flip,
    );
    assert.equal(nested.cause, "A side chat cannot start another side chat.");

    const subagentSource = makeSourceProjection(sourceRun);
    const fromSubagent = yield* planFork(
      sourceRun,
      {
        ...subagentSource,
        thread: {
          ...subagentSource.thread,
          lineage: { ...subagentSource.thread.lineage, relationshipToParent: "subagent" },
        },
      },
      { sideChat: true },
    ).pipe(Effect.flip);
    assert.equal(fromSubagent.cause, "A subagent cannot start a side chat.");
  }),
);

it.effect("inherits worker membership only on regular worker forks", () =>
  Effect.gen(function* () {
    const run = makeSourceRun("completed");
    for (const projectRole of ["coordinator", "worker"] as const) {
      const source = {
        ...makeSourceProjection(run),
        thread: { ...makeSourceThread(), projectRole },
      };
      const regular = yield* planFork(run, source);
      const side = yield* planFork(run, source, { sideChat: true });
      assert.equal(
        regular.targetThread.projectRole,
        projectRole === "worker" ? "worker" : undefined,
      );
      assert.isUndefined(side.targetThread.projectRole);
    }
  }),
);
