import { cleanThreadTitle, threadProgress } from "@t6tools/shared/threadPreview";
import type { EnvironmentId } from "@t6tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t6tools/contracts/environment";
import {
  isLiveSubagentShell,
  type OrchestrationV2ThreadShell,
} from "@t6tools/contracts/orchestrationV2";
import type { ProjectTask } from "@t6tools/contracts/projectTask";
import * as DateTime from "effect/DateTime";

import { scopeProjectRef } from "../environment/scoped.ts";
import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";

type LinkedProject = Pick<
  EnvironmentProject,
  "environmentId" | "id" | "devices" | "deviceHome" | "coordinatorThreadId"
>;

/** The project with the coordinator: `project` itself, unless its home device is loaded here. */
export function resolveHomeProject<TProject extends LinkedProject>(
  project: TProject,
  projects: ReadonlyArray<TProject>,
): TProject {
  const home = project.deviceHome;
  if (home == null) return project;
  return (
    projects.find(
      (candidate) =>
        candidate.environmentId === home.environmentId && candidate.id === home.projectId,
    ) ?? project
  );
}

/** Every copy of a home project, itself first. */
export function projectDeviceRefs(project: LinkedProject): ReadonlyArray<ScopedProjectRef> {
  return [
    scopeProjectRef(project.environmentId, project.id),
    ...(project.devices ?? []).map((device) =>
      scopeProjectRef(device.environmentId, device.projectId),
    ),
  ];
}

/** The project whose coordinator a worker is shown beside. Null while its device is not loaded. */
export function resolveWorkerHomeProject<TProject extends LinkedProject>(
  worker: Pick<EnvironmentThreadShell, "environmentId" | "projectId">,
  projects: ReadonlyArray<TProject>,
): TProject | null {
  const project = projects.find(
    (candidate) =>
      candidate.environmentId === worker.environmentId && candidate.id === worker.projectId,
  );
  if (project === undefined) return null;
  const home = resolveHomeProject(project, projects);
  return home.deviceHome == null ? home : null;
}

export interface ProjectWorker {
  readonly environmentId: EnvironmentId;
  /** Null on the coordinator's own device. */
  readonly deviceLabel: string | null;
  readonly thread: OrchestrationV2ThreadShell;
}

/** The project's workers on its own and its other devices, newest first. */
export function selectProjectWorkers(
  project: LinkedProject,
  threadsOf: (environmentId: EnvironmentId) => ReadonlyArray<OrchestrationV2ThreadShell>,
): ReadonlyArray<ProjectWorker> {
  const labels = new Map(
    (project.devices ?? []).map((device) => [device.environmentId, device.label]),
  );
  const workers = projectDeviceRefs(project).flatMap(({ environmentId, projectId }) =>
    threadsOf(environmentId)
      .filter(
        (thread) =>
          thread.deletedAt === null &&
          thread.archivedAt === null &&
          thread.projectId === projectId &&
          thread.projectRole === "worker",
      )
      .map((thread) => ({
        environmentId,
        deviceLabel: labels.get(environmentId) ?? null,
        thread,
      })),
  );
  return workers.sort(
    (a, b) =>
      DateTime.toEpochMillis(b.thread.updatedAt) - DateTime.toEpochMillis(a.thread.updatedAt),
  );
}

export function isThreadWorking(thread: OrchestrationV2ThreadShell) {
  return thread.activeRunId !== null || isLiveSubagentShell(thread);
}

export type ProjectWorkerRow = ProjectWorker & {
  task: ProjectTask | undefined;
  title: string;
  summary: string;
};

export function partitionProjectWorkers(
  workers: readonly ProjectWorker[],
  tasks: readonly ProjectTask[],
) {
  const byThread = new Map<ProjectWorker["thread"]["id"], ProjectTask>();
  for (const task of tasks) {
    if (task.workerThreadId === null) continue;
    const prior = byThread.get(task.workerThreadId);
    if (
      !prior ||
      (prior.humanSteered !== task.humanSteered
        ? task.humanSteered
        : task.updatedAt > prior.updatedAt)
    ) {
      byThread.set(task.workerThreadId, task);
    }
  }
  const running: ProjectWorkerRow[] = [];
  const needsYou: ProjectWorkerRow[] = [];
  const idle: ProjectWorkerRow[] = [];
  const resolved: ProjectWorkerRow[] = [];
  for (const worker of workers) {
    const { thread } = worker;
    if (thread.archivedAt != null || thread.deletedAt != null) continue;
    const task = byThread.get(thread.id);
    const reply = thread.latestVisibleMessage;
    const progress =
      threadProgress(task?.resultSummary ?? "") ||
      (reply?.role === "assistant" ? threadProgress(reply.text) : "");
    const prompt = task?.objective.trim() ?? "";
    const objective = /^(?:#|<|\[Image:)|\n\s*(?:#|[-*] |\d+[.)] )/m.test(prompt)
      ? ""
      : threadProgress(prompt.split(/\r?\n/, 1)[0] ?? "");
    const title =
      cleanThreadTitle(thread.title) ||
      cleanThreadTitle(task?.title ?? "") ||
      cleanThreadTitle(objective || progress);
    const summary = progress || objective;
    const row = { ...worker, task, title, summary: summary === title ? "" : summary };
    // A pending request alone also makes isLiveSubagentShell true.
    if (
      thread.activeRunId !== null ||
      (thread.pendingRuntimeRequest === null && isThreadWorking(thread))
    )
      running.push(row);
    else if (thread.settledOverride === "settled") resolved.push(row);
    else if (thread.pendingRuntimeRequest || thread.status === "failed" || task?.humanSteered)
      needsYou.push(row);
    else idle.push(row);
  }
  return {
    running,
    needsYou,
    idle,
    resolved,
    openCount: running.length + needsYou.length + idle.length,
  };
}

export function filterProjectWorkers(rows: readonly ProjectWorkerRow[], query: string) {
  const needle = query.trim().toLowerCase();
  return needle
    ? rows.filter(
        ({ title, summary }) =>
          title.toLowerCase().includes(needle) || summary.toLowerCase().includes(needle),
      )
    : rows;
}
