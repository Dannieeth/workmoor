import { EnvironmentId, RunId, RuntimeRequestId, ThreadId } from "@t6tools/contracts/baseSchemas";
import type { ProjectTask } from "@t6tools/contracts/projectTask";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { partitionProjectWorkers, type ProjectWorker } from "./projectDevices.ts";

function worker(id: string, overrides: Partial<ProjectWorker["thread"]> = {}): ProjectWorker {
  const thread: Partial<ProjectWorker["thread"]> = {
    id: ThreadId.make(id),
    title: id,
    activeRunId: null,
    status: "idle",
    branch: "feature",
    pendingRuntimeRequest: null,
    settledOverride: null,
    ...overrides,
  };
  return {
    environmentId: EnvironmentId.make("home"),
    deviceLabel: null,
    thread: thread as ProjectWorker["thread"],
  };
}

it("partitions live work, attention, idle and history without double-counting tasks", () => {
  const resumed = worker("resumed", { settledOverride: "settled", activeRunId: RunId.make("run") });
  const waiting = worker("waiting", { status: "waiting" });
  const request = worker("request", {
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make("request"),
      kind: "user_input",
      createdAt: DateTime.makeUnsafe(0),
    },
  });
  const failed = worker("failed", { status: "failed" });
  const steered = worker("steered");
  const idle = worker("idle");
  const history = worker("history", { settledOverride: "settled", status: "failed" });
  const groups = partitionProjectWorkers(
    [
      resumed,
      history,
      idle,
      waiting,
      request,
      failed,
      steered,
      worker("archived", { archivedAt: DateTime.makeUnsafe(0) }),
    ],
    [
      {
        workerThreadId: steered.thread.id,
        humanSteered: true,
        objective: "Check results. Then report.",
      } as ProjectTask,
    ],
  );
  expect(groups.running.map((row) => row.thread)).toEqual([resumed.thread, waiting.thread]);
  expect(groups.needsYou.map((row) => row.thread)).toEqual([
    request.thread,
    failed.thread,
    steered.thread,
  ]);
  expect(groups.needsYou[2]?.summary).toBe("Check results.");
  expect(groups.idle.map((row) => row.thread)).toEqual([idle.thread]);
  expect(groups.resolved.map((row) => row.thread)).toEqual([history.thread]);
  expect(groups.openCount).toBe(6);
});
