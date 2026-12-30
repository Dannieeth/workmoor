import {
  GitRefName,
  IsoDateTime,
  type ProjectId,
  type ThreadId,
} from "@t6tools/contracts/baseSchemas";
import {
  type ProjectAssemblyDryRunInput,
  type ProjectAssemblyDryRunPair,
  type ProjectAssemblyDryRunResult,
  type ProjectAssemblySession,
  type ProjectAssemblySessionActionInput,
  type ProjectAssemblySessionListInput,
  type ProjectAssemblySessionListResult,
  type ProjectAssemblyStep,
} from "@t6tools/contracts/projectAssembly";
import {
  ProjectAssemblyError,
  type ProjectAssemblyMergeInput,
  type ProjectAssemblyMergeResult,
  type ProjectAssemblyStatus,
  type ProjectAssemblyStatusInput,
  type ProjectWorkerFileConflict,
  type ProjectWorkerStatusRow,
} from "@t6tools/contracts/projectContext";
import * as KeyedLock from "@t6tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ProjectAssemblySessionStore from "./ProjectAssemblySessionStore.ts";
import * as ProjectDeviceService from "./ProjectDeviceService.ts";
import * as ProjectLifecycleHookService from "./ProjectLifecycleHookService.ts";
import * as ProjectService from "./ProjectService.ts";

export function parseGitNullSeparatedPaths(output: string): Array<string> {
  if (output.length === 0) return [];
  return output.split("\0").filter((entry) => entry.length > 0);
}

function nthSpaceFieldRest(line: string, spaceCount: number): string | null {
  let cursor = 0;
  for (let i = 0; i < spaceCount; i += 1) {
    const next = line.indexOf(" ", cursor);
    if (next === -1) return null;
    cursor = next + 1;
  }
  return line.slice(cursor);
}

/** Parses `git status --porcelain=v2 -z` without trimming or slicing fixed widths. */
export function parseGitStatusPorcelainV2Z(output: string): Array<string> {
  if (output.length === 0) return [];
  const tokens = output.split("\0");
  const files: Array<string> = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (entry === undefined || entry.length === 0) continue;
    if (entry.startsWith("1 ")) {
      const filePath = nthSpaceFieldRest(entry, 8);
      if (filePath !== null && filePath.length > 0) files.push(filePath);
    } else if (entry.startsWith("2 ")) {
      const filePath = nthSpaceFieldRest(entry, 9);
      if (filePath !== null && filePath.length > 0) files.push(filePath);
      const origPath = tokens[i + 1];
      if (origPath !== undefined && origPath.length > 0) {
        files.push(origPath);
      }
      i += 1;
    } else if (entry.startsWith("u ")) {
      const filePath = nthSpaceFieldRest(entry, 10);
      if (filePath !== null && filePath.length > 0) files.push(filePath);
    } else if (entry.startsWith("? ")) {
      const filePath = entry.slice(2);
      if (filePath.length > 0) files.push(filePath);
    }
  }
  return files;
}

export class ProjectAssemblyService extends Context.Service<
  ProjectAssemblyService,
  {
    readonly getStatus: (
      input: ProjectAssemblyStatusInput,
    ) => Effect.Effect<ProjectAssemblyStatus, ProjectAssemblyError>;
    readonly mergeWorkers: (
      input: ProjectAssemblyMergeInput,
    ) => Effect.Effect<ProjectAssemblyMergeResult, ProjectAssemblyError>;
    readonly dryRun: (
      input: ProjectAssemblyDryRunInput,
    ) => Effect.Effect<ProjectAssemblyDryRunResult, ProjectAssemblyError>;
    readonly listSessions: (
      input: ProjectAssemblySessionListInput,
    ) => Effect.Effect<ProjectAssemblySessionListResult, ProjectAssemblyError>;
    readonly resumeSession: (
      input: ProjectAssemblySessionActionInput,
    ) => Effect.Effect<ProjectAssemblySession, ProjectAssemblyError>;
    readonly abortSession: (
      input: ProjectAssemblySessionActionInput,
    ) => Effect.Effect<ProjectAssemblySession, ProjectAssemblyError>;
  }
>()("t6/project/ProjectAssemblyService") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const projects = yield* ProjectService.ProjectService;
  const projectDevices = yield* ProjectDeviceService.ProjectDeviceService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const random = yield* SecureRandom.SecureRandom;
  const sessionLocks = yield* KeyedLock.make<ProjectId>();
  const randomUuid = random.uuidV4();

  const applyWorkerStep = Effect.fn("ProjectAssemblyService.applyWorkerStep")(function* (
    worktreePath: string,
    strategy: ProjectAssemblyMergeInput["strategy"],
    worker: {
      readonly threadId: ThreadId;
      readonly branch: typeof GitRefName.Type;
      readonly commitSha: string;
      readonly title: string;
    },
  ) {
    const baseHeadOut = yield* runGit(worktreePath, ["rev-parse", "--verify", "HEAD"]);
    const stepBaseHeadSha =
      baseHeadOut !== null && baseHeadOut.code === 0 && baseHeadOut.stdout.trim() !== ""
        ? baseHeadOut.stdout.trim()
        : null;
    if (strategy === "cherry-pick") {
      const cherryOut = yield* runGit(worktreePath, ["cherry", "HEAD", worker.commitSha]);
      if (cherryOut === null || cherryOut.code !== 0) {
        return {
          ok: false as const,
          stepBaseHeadSha,
          pendingCommitShas: [] as ReadonlyArray<string>,
          conflictFiles: [] as ReadonlyArray<string>,
          detail:
            cherryOut === null
              ? "git cherry timed out or failed to execute."
              : cherryOut.stderr.trim() || `git cherry exited with code ${cherryOut.code}.`,
        };
      }
      const commitShas = cherryOut.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.startsWith("+ "))
        .map((line) => line.slice(2).trim())
        .filter((sha) => sha.length > 0);
      if (commitShas.length === 0) {
        return {
          ok: true as const,
          stepBaseHeadSha,
          pendingCommitShas: [] as ReadonlyArray<string>,
        };
      }
      const cpOut = yield* runGit(worktreePath, ["cherry-pick", ...commitShas]);
      if (cpOut === null || cpOut.code !== 0) {
        const conflictedOut = yield* runGit(worktreePath, [
          "diff",
          "--name-only",
          "--diff-filter=U",
          "-z",
        ]);
        const conflictFiles =
          conflictedOut !== null && conflictedOut.code === 0
            ? parseGitNullSeparatedPaths(conflictedOut.stdout)
            : [];
        return {
          ok: false as const,
          stepBaseHeadSha,
          pendingCommitShas: commitShas,
          conflictFiles,
          detail:
            cpOut === null
              ? "git cherry-pick timed out or failed to execute."
              : cpOut.stderr.trim() || cpOut.stdout.trim() || `git exited with code ${cpOut.code}.`,
        };
      }
      return { ok: true as const, stepBaseHeadSha, pendingCommitShas: commitShas };
    }

    const result =
      strategy === "merge"
        ? yield* runGit(worktreePath, ["merge", "--no-edit", worker.commitSha])
        : yield* runGit(worktreePath, ["merge", "--squash", worker.commitSha]);

    if (result === null || result.code !== 0) {
      const conflictedOut = yield* runGit(worktreePath, [
        "diff",
        "--name-only",
        "--diff-filter=U",
        "-z",
      ]);
      const conflictFiles =
        conflictedOut !== null && conflictedOut.code === 0
          ? parseGitNullSeparatedPaths(conflictedOut.stdout)
          : [];
      return {
        ok: false as const,
        stepBaseHeadSha,
        pendingCommitShas: [] as ReadonlyArray<string>,
        conflictFiles,
        detail:
          result === null
            ? "git timed out or failed to execute."
            : result.stderr.trim() ||
              result.stdout.trim() ||
              `git exited with code ${result.code}.`,
      };
    }

    if (strategy === "squash") {
      const stagedCheck = yield* runGit(worktreePath, ["diff", "--cached", "--quiet"]);
      if (stagedCheck === null || (stagedCheck.code !== 0 && stagedCheck.code !== 1)) {
        return {
          ok: false as const,
          stepBaseHeadSha,
          pendingCommitShas: [] as ReadonlyArray<string>,
          conflictFiles: [] as ReadonlyArray<string>,
          detail: `Failed to inspect staged squash diff for worker "${worker.title}".`,
        };
      }
      if (stagedCheck.code === 1) {
        const commitResult = yield* runGit(worktreePath, [
          "commit",
          "-m",
          `Squash merge ${worker.branch}: ${worker.title}`,
        ]);
        if (commitResult === null || commitResult.code !== 0) {
          return {
            ok: false as const,
            stepBaseHeadSha,
            pendingCommitShas: [] as ReadonlyArray<string>,
            conflictFiles: [] as ReadonlyArray<string>,
            detail:
              commitResult === null
                ? "git commit timed out or failed to execute."
                : commitResult.stderr.trim() ||
                  commitResult.stdout.trim() ||
                  `git commit exited with code ${commitResult.code}.`,
          };
        }
      }
    }
    return { ok: true as const, stepBaseHeadSha, pendingCommitShas: [] as ReadonlyArray<string> };
  });

  const gitPathExists = Effect.fn("ProjectAssemblyService.gitPathExists")(function* (
    cwd: string,
    relGitPath: string,
  ) {
    const out = yield* runGit(cwd, ["rev-parse", "--git-path", relGitPath]);
    if (out === null || out.code !== 0 || out.stdout.trim() === "") return false;
    const rawPath = out.stdout.trim();
    const resolved = path.isAbsolute(rawPath) ? rawPath : path.resolve(cwd, rawPath);
    return yield* fileSystem.exists(resolved).pipe(Effect.orElseSucceed(() => false));
  });

  const readSequencerTodoShas = Effect.fn("ProjectAssemblyService.readSequencerTodoShas")(
    function* (cwd: string) {
      const out = yield* runGit(cwd, ["rev-parse", "--git-path", "sequencer/todo"]);
      if (out === null || out.code !== 0 || out.stdout.trim() === "") {
        return [] as ReadonlyArray<string>;
      }
      const rawPath = out.stdout.trim();
      const resolved = path.isAbsolute(rawPath) ? rawPath : path.resolve(cwd, rawPath);
      const text = yield* fileSystem.readFileString(resolved).pipe(Effect.orElseSucceed(() => ""));
      const shas: Array<string> = [];
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (line.length === 0 || line.startsWith("#")) continue;
        const match = /^pick\s+([0-9a-f]{7,64})\b/i.exec(line);
        if (match?.[1]) shas.push(match[1]);
      }
      return shas;
    },
  );

  const verifyManagedWorktreeRegistration = Effect.fn(
    "ProjectAssemblyService.verifyManagedWorktreeRegistration",
  )(function* (
    projectId: ProjectId,
    workspaceRoot: string,
    resolvedIntegration: string,
    expectedBranch: typeof GitRefName.Type,
  ) {
    const listOut = yield* runGit(workspaceRoot, ["worktree", "list", "--porcelain"]);
    if (listOut === null || listOut.code !== 0) {
      return yield* new ProjectAssemblyError({
        projectId,
        code: "operation_failed",
        message:
          "Failed to verify registered Git worktrees before operating on integration checkout.",
      });
    }
    const targetReal = yield* fileSystem
      .realPath(resolvedIntegration)
      .pipe(Effect.orElseSucceed(() => resolvedIntegration));
    const blocks = listOut.stdout.split(/\r?\n\r?\n/);
    let matchedBlock: string | null = null;
    for (const block of blocks) {
      const wtLine = block.split(/\r?\n/).find((line) => line.startsWith("worktree "));
      if (wtLine === undefined) continue;
      const rawWtPath = wtLine.slice("worktree ".length).trim();
      const resolvedWtPath = path.resolve(rawWtPath);
      const wtReal = yield* fileSystem
        .realPath(resolvedWtPath)
        .pipe(Effect.orElseSucceed(() => resolvedWtPath));
      if (resolvedWtPath === resolvedIntegration || wtReal === targetReal) {
        matchedBlock = block;
        break;
      }
    }
    if (matchedBlock === null) {
      return yield* new ProjectAssemblyError({
        projectId,
        code: "operation_failed",
        message: `Path '${resolvedIntegration}' is not a registered Git worktree of this project.`,
      });
    }
    const branchLine = matchedBlock.split(/\r?\n/).find((line) => line.startsWith("branch "));
    const expectedRef = `refs/heads/${expectedBranch}`;
    if (branchLine === undefined || branchLine.slice("branch ".length).trim() !== expectedRef) {
      return yield* new ProjectAssemblyError({
        projectId,
        code: "operation_failed",
        message: `Integration worktree '${resolvedIntegration}' is no longer checked out on '${expectedBranch}'. Reconcile its branch manually before continuing or aborting.`,
      });
    }
  });

  const runAfterAssemblyHooks = Effect.fn("ProjectAssemblyService.runAfterAssemblyHooks")(
    function* (projectId: ProjectId, cwd: string) {
      const hooksOpt = yield* Effect.serviceOption(
        ProjectLifecycleHookService.ProjectLifecycleHookService,
      );
      if (Option.isNone(hooksOpt)) return;
      yield* hooksOpt.value
        .runForEvent({
          projectId,
          event: "afterAssembly",
          cwd,
        })
        .pipe(Effect.ignore);
    },
  );

  const runBeforeAssemblyHooks = Effect.fn("ProjectAssemblyService.runBeforeAssemblyHooks")(
    function* (projectId: ProjectId, cwd: string) {
      const hooksOpt = yield* Effect.serviceOption(
        ProjectLifecycleHookService.ProjectLifecycleHookService,
      );
      if (Option.isNone(hooksOpt)) return;
      const results = yield* hooksOpt.value
        .runForEvent({
          projectId,
          event: "beforeAssemblyCommit",
          cwd,
        })
        .pipe(Effect.orElseSucceed(() => []));
      const failed = results.find((r) => r.executed && r.exitCode !== 0);
      if (failed !== undefined) {
        return yield* new ProjectAssemblyError({
          projectId,
          code: "operation_failed",
          message: `Lifecycle hook '${failed.hookId}' (beforeAssemblyCommit) failed with exit code ${failed.exitCode ?? "timeout"}: ${failed.stderr.trim() || failed.stdout.trim() || "no output"}`,
        });
      }
    },
  );

  const runGit = Effect.fn("ProjectAssemblyService.runGit")(function* (
    cwd: string,
    args: ReadonlyArray<string>,
  ) {
    return yield* processRunner
      .run({
        command: "git",
        args,
        cwd,
        timeout: "30 seconds",
      })
      .pipe(Effect.orElseSucceed(() => null));
  });

  const detectDefaultBranch = Effect.fn("ProjectAssemblyService.detectDefaultBranch")(function* (
    workspaceRoot: string,
  ) {
    const symref = yield* runGit(workspaceRoot, [
      "symbolic-ref",
      "--short",
      "refs/remotes/origin/HEAD",
    ]);
    if (symref !== null && symref.code === 0 && symref.stdout.trim() !== "") {
      const stripped = symref.stdout.trim().replace(/^origin\//, "");
      if (stripped !== "") return GitRefName.make(stripped);
    }
    const current = yield* runGit(workspaceRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (current !== null && current.code === 0) {
      const branch = current.stdout.trim();
      if (branch !== "" && branch !== "HEAD") return GitRefName.make(branch);
    }
    return null;
  });

  const requireProject = Effect.fn("ProjectAssemblyService.requireProject")(function* (
    projectId: ProjectId,
  ) {
    const project = yield* projects.getById(projectId).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectAssemblyError({
            projectId,
            code: "operation_failed",
            message: "Failed to load the project.",
            cause,
          }),
      ),
    );
    if (Option.isNone(project) || project.value.deletedAt !== null) {
      return yield* new ProjectAssemblyError({
        projectId,
        code: "project_not_found",
        message: `Project ${projectId} was not found.`,
      });
    }
    return project.value;
  });

  const readDeviceWorkers = (projectId: ProjectId) =>
    projectDevices.workers(projectId).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectAssemblyError({
            projectId,
            code: "operation_failed",
            message: cause.message,
            cause,
          }),
      ),
    );

  const readBranch = Effect.fn("ProjectAssemblyService.readBranch")(function* (
    workspaceRoot: string,
    base: string,
    ref: string,
  ) {
    const aheadOut = yield* runGit(workspaceRoot, ["rev-list", "--count", `${base}..${ref}`]);
    const parsed = aheadOut?.code === 0 ? Number.parseInt(aheadOut.stdout.trim(), 10) : 0;
    const diffOut = yield* runGit(workspaceRoot, ["diff", "--name-only", "-z", `${base}...${ref}`]);
    return {
      aheadCount: Number.isFinite(parsed) && parsed >= 0 ? parsed : 0,
      changedFiles: diffOut?.code === 0 ? parseGitNullSeparatedPaths(diffOut.stdout) : [],
    };
  });

  const getStatus: ProjectAssemblyService["Service"]["getStatus"] = Effect.fn(
    "ProjectAssemblyService.getStatus",
  )(function* (input) {
    const project = yield* requireProject(input.projectId);
    const snapshot = yield* Effect.flatten(
      projections.readShellSnapshot({ projectId: input.projectId }),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectAssemblyError({
            projectId: input.projectId,
            code: "operation_failed",
            message: "Failed to load project worker threads.",
            cause,
          }),
      ),
    );
    const defaultBranch = yield* detectDefaultBranch(project.workspaceRoot);
    const workerThreads = snapshot.threads.filter(
      (thread) =>
        thread.deletedAt === null &&
        thread.archivedAt === null &&
        thread.settledOverride !== "settled" &&
        thread.projectRole === "worker",
    );

    const workers: Array<ProjectWorkerStatusRow> = [];
    const fileToWorkers = new Map<string, Set<ThreadId>>();

    for (const thread of workerThreads) {
      let aheadCount = 0;
      let dirtyFileCount = 0;
      const changedSet = new Set<string>();
      const gitCwd = thread.worktreePath ?? project.workspaceRoot;

      if (thread.worktreePath !== null) {
        const statusOut = yield* runGit(gitCwd, ["status", "--porcelain=v2", "-z"]);
        if (statusOut !== null && statusOut.code === 0) {
          const dirtyFiles = parseGitStatusPorcelainV2Z(statusOut.stdout);
          dirtyFileCount = dirtyFiles.length;
          for (const file of dirtyFiles) {
            changedSet.add(file);
          }
        }
      }

      if (thread.branch !== null && defaultBranch !== null && thread.branch !== defaultBranch) {
        const branch = yield* readBranch(project.workspaceRoot, defaultBranch, thread.branch);
        aheadCount = branch.aheadCount;
        for (const file of branch.changedFiles) changedSet.add(file);
      }

      const changedFiles = [...changedSet].sort();
      for (const file of changedFiles) {
        const owners = fileToWorkers.get(file) ?? new Set<ThreadId>();
        owners.add(thread.id);
        fileToWorkers.set(file, owners);
      }

      const linkedPullRequestUrl =
        thread.linkedPullRequest?.url ??
        thread.branchPullRequest?.url ??
        thread.pullRequests?.[0]?.url ??
        null;

      workers.push({
        threadId: thread.id,
        title: thread.title,
        status: thread.status,
        modelSelection: thread.modelSelection,
        branch: thread.branch,
        worktreePath: thread.worktreePath,
        aheadCount,
        dirtyFileCount,
        changedFiles,
        linkedPullRequestUrl,
        updatedAt: IsoDateTime.make(DateTime.formatIso(thread.updatedAt)),
      });
    }

    for (const worker of yield* readDeviceWorkers(input.projectId)) {
      const branch =
        worker.fetchedRef === null || defaultBranch === null
          ? null
          : yield* readBranch(project.workspaceRoot, defaultBranch, worker.fetchedRef);
      const changedFiles = (branch?.changedFiles ?? []).toSorted();
      for (const file of changedFiles) {
        const owners = fileToWorkers.get(file) ?? new Set<ThreadId>();
        owners.add(worker.threadId);
        fileToWorkers.set(file, owners);
      }
      workers.push({
        threadId: worker.threadId,
        title: worker.title,
        status: worker.status,
        modelSelection: null,
        deviceLabel: worker.deviceLabel,
        branch: worker.fetchedRef === null ? null : worker.branch,
        worktreePath: null,
        aheadCount: branch?.aheadCount ?? 0,
        dirtyFileCount: 0,
        changedFiles,
        linkedPullRequestUrl: null,
        updatedAt: worker.updatedAt,
      });
    }

    const conflicts: Array<ProjectWorkerFileConflict> = [...fileToWorkers.entries()]
      .filter(([, ids]) => ids.size > 1)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([filePath, ids]) => ({
        filePath,
        workerThreadIds: [...ids],
      }));

    return {
      projectId: input.projectId,
      defaultBranch,
      workers,
      conflicts,
      checkedAt: IsoDateTime.make(DateTime.formatIso(yield* DateTime.now)),
    } satisfies ProjectAssemblyStatus;
  });

  const ACTIVE_REMOTE_STATUSES: ReadonlySet<string> = new Set([
    "preparing",
    "queued",
    "starting",
    "running",
    "waiting",
  ]);

  const resolveAssemblyWorkers = Effect.fn("ProjectAssemblyService.resolveAssemblyWorkers")(
    function* (input: {
      readonly projectId: ProjectId;
      readonly repoCwd: string;
      readonly targetBranch: typeof GitRefName.Type;
      readonly orderedWorkerThreadIds: ReadonlyArray<ThreadId>;
      readonly requireCleanWorktree: boolean;
    }) {
      const snapshot = yield* Effect.flatten(
        projections.readShellSnapshot({ projectId: input.projectId }),
      ).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectAssemblyError({
              projectId: input.projectId,
              code: "operation_failed",
              message: "Failed to load worker threads for assembly.",
              cause,
            }),
        ),
      );
      const byId = new Map(snapshot.threads.map((thread) => [thread.id, thread]));
      const deviceWorkers = new Map(
        (yield* readDeviceWorkers(input.projectId)).map((worker) => [worker.threadId, worker]),
      );
      const orderedWorkers: Array<{
        readonly threadId: ThreadId;
        readonly branch: typeof GitRefName.Type;
        readonly commitSha: string;
        readonly baseCommitSha: string | null;
        readonly title: string;
        readonly worktreePath: string | null;
      }> = [];

      for (const threadId of input.orderedWorkerThreadIds) {
        const deviceWorker = deviceWorkers.get(threadId);
        if (deviceWorker !== undefined) {
          if (ACTIVE_REMOTE_STATUSES.has(deviceWorker.status)) {
            return yield* new ProjectAssemblyError({
              projectId: input.projectId,
              code: "operation_failed",
              message: `Remote worker "${deviceWorker.title}" on ${deviceWorker.deviceLabel} is still running (${deviceWorker.status}). Wait for it to finish before assembling.`,
            });
          }
          if (deviceWorker.fetchError !== null) {
            return yield* new ProjectAssemblyError({
              projectId: input.projectId,
              code: "operation_failed",
              message: `Remote worker "${deviceWorker.title}" failed to fetch commits from ${deviceWorker.deviceLabel}: ${deviceWorker.fetchError}`,
            });
          }
          if (deviceWorker.fetchedRef === null) {
            return yield* new ProjectAssemblyError({
              projectId: input.projectId,
              code: "worker_without_branch",
              message: `No commits of "${deviceWorker.title}" have arrived from ${deviceWorker.deviceLabel}.`,
            });
          }
          if (
            deviceWorker.latestRunId != null &&
            deviceWorker.fetchedRunId !== deviceWorker.latestRunId
          ) {
            return yield* new ProjectAssemblyError({
              projectId: input.projectId,
              code: "operation_failed",
              message: `Fetched commits for remote worker "${deviceWorker.title}" are stale (not from latest run). Wait for fetch to complete before assembling.`,
            });
          }
          const shaOut = yield* runGit(input.repoCwd, [
            "rev-parse",
            "--verify",
            deviceWorker.fetchedRef,
          ]);
          if (shaOut === null || shaOut.code !== 0 || shaOut.stdout.trim() === "") {
            return yield* new ProjectAssemblyError({
              projectId: input.projectId,
              code: "operation_failed",
              message: `Could not resolve commit SHA for "${deviceWorker.title}" (${deviceWorker.fetchedRef}).`,
            });
          }
          const resolvedSha = shaOut.stdout.trim();
          if (
            deviceWorker.fetchedCommitSha != null &&
            deviceWorker.fetchedCommitSha !== resolvedSha
          ) {
            return yield* new ProjectAssemblyError({
              projectId: input.projectId,
              code: "operation_failed",
              message: `Fetched ref '${deviceWorker.fetchedRef}' for "${deviceWorker.title}" does not match confirmed commit SHA ${deviceWorker.fetchedCommitSha.slice(0, 8)}.`,
            });
          }
          const mergeBaseOut = yield* runGit(input.repoCwd, [
            "merge-base",
            input.targetBranch,
            resolvedSha,
          ]);
          const baseCommitSha =
            mergeBaseOut !== null && mergeBaseOut.code === 0 && mergeBaseOut.stdout.trim() !== ""
              ? mergeBaseOut.stdout.trim()
              : null;
          orderedWorkers.push({
            threadId,
            branch: GitRefName.make(deviceWorker.fetchedRef),
            commitSha: resolvedSha,
            baseCommitSha,
            title: deviceWorker.title,
            worktreePath: null,
          });
          continue;
        }

        const thread = byId.get(threadId);
        if (
          thread === undefined ||
          thread.deletedAt !== null ||
          thread.archivedAt !== null ||
          thread.projectId !== input.projectId ||
          thread.projectRole !== "worker"
        ) {
          return yield* new ProjectAssemblyError({
            projectId: input.projectId,
            code: "worker_not_found",
            message: `Active project worker thread ${threadId} was not found.`,
          });
        }
        if (thread.activeRunId !== null) {
          return yield* new ProjectAssemblyError({
            projectId: input.projectId,
            code: "operation_failed",
            message: `Worker "${thread.title}" is still running. Wait for it to finish or stop it before assembling.`,
          });
        }
        if (thread.branch === null) {
          return yield* new ProjectAssemblyError({
            projectId: input.projectId,
            code: "worker_without_branch",
            message: `Worker "${thread.title}" has no Git branch to merge.`,
          });
        }
        const inspectCwd = thread.worktreePath ?? input.repoCwd;
        if (input.requireCleanWorktree) {
          const statusOut = yield* runGit(inspectCwd, ["status", "--porcelain=v2", "-z"]);
          if (statusOut === null || statusOut.code !== 0) {
            return yield* new ProjectAssemblyError({
              projectId: input.projectId,
              code: "operation_failed",
              message: `Failed to inspect worktree cleanliness for worker "${thread.title}".`,
            });
          }
          const dirtyFiles = parseGitStatusPorcelainV2Z(statusOut.stdout);
          if (dirtyFiles.length > 0) {
            const preview = dirtyFiles.slice(0, 3).join(", ");
            const suffix = dirtyFiles.length > 3 ? `, and ${dirtyFiles.length - 3} more` : "";
            return yield* new ProjectAssemblyError({
              projectId: input.projectId,
              code: "worker_dirty_worktree",
              message: `Worker "${thread.title}" has uncommitted changes (${preview}${suffix}). Commit them in the worker worktree before merging so work is not silently omitted.`,
            });
          }
        }
        const shaOut = yield* runGit(input.repoCwd, [
          "rev-parse",
          "--verify",
          `refs/heads/${thread.branch}`,
        ]);
        if (shaOut === null || shaOut.code !== 0 || shaOut.stdout.trim() === "") {
          return yield* new ProjectAssemblyError({
            projectId: input.projectId,
            code: "operation_failed",
            message: `Could not resolve commit SHA for worker "${thread.title}" (${thread.branch}).`,
          });
        }
        const branchCommitSha = shaOut.stdout.trim();
        if (input.requireCleanWorktree) {
          const headOut = yield* runGit(inspectCwd, ["rev-parse", "--verify", "HEAD"]);
          if (headOut === null || headOut.code !== 0 || headOut.stdout.trim() !== branchCommitSha) {
            return yield* new ProjectAssemblyError({
              projectId: input.projectId,
              code: "operation_failed",
              message: `Worker "${thread.title}" checkout HEAD does not match branch '${thread.branch}'. Reconcile the checkout branch before merging.`,
            });
          }
        }
        const mergeBaseOut = yield* runGit(input.repoCwd, [
          "merge-base",
          input.targetBranch,
          branchCommitSha,
        ]);
        const baseCommitSha =
          mergeBaseOut !== null && mergeBaseOut.code === 0 && mergeBaseOut.stdout.trim() !== ""
            ? mergeBaseOut.stdout.trim()
            : null;
        orderedWorkers.push({
          threadId,
          branch: thread.branch,
          commitSha: branchCommitSha,
          baseCommitSha,
          title: thread.title,
          worktreePath: thread.worktreePath,
        });
      }

      return orderedWorkers;
    },
  );

  const mergeWorkers: ProjectAssemblyService["Service"]["mergeWorkers"] = Effect.fn(
    "ProjectAssemblyService.mergeWorkers",
  )(function* (input) {
    return yield* sessionLocks.withLock(
      input.projectId,
      Effect.gen(function* () {
        const project = yield* requireProject(input.projectId);
        const gitCheck = yield* runGit(project.workspaceRoot, [
          "rev-parse",
          "--is-inside-work-tree",
        ]);
        if (gitCheck === null || gitCheck.code !== 0) {
          return yield* new ProjectAssemblyError({
            projectId: input.projectId,
            code: "not_git_repository",
            message: "Project root is not a Git repository; cannot merge worker branches.",
          });
        }
        const orderedWorkers = yield* resolveAssemblyWorkers({
          projectId: input.projectId,
          repoCwd: project.workspaceRoot,
          targetBranch: input.targetBranch,
          orderedWorkerThreadIds: input.orderedWorkerThreadIds,
          requireCleanWorktree: true,
        });

        const shortId = (yield* randomUuid).slice(0, 8);
        const integrationBranch = GitRefName.make(`t6/integrate-${shortId}`);
        const integrationWorktreePath = path.join(config.worktreesDir, `integrate-${shortId}`);
        yield* fileSystem.makeDirectory(config.worktreesDir, { recursive: true }).pipe(
          Effect.mapError(
            (cause) =>
              new ProjectAssemblyError({
                projectId: input.projectId,
                code: "operation_failed",
                message: "Failed to prepare worktrees directory for integration.",
                cause,
              }),
          ),
        );
        const addWorktree = yield* runGit(project.workspaceRoot, [
          "worktree",
          "add",
          "-b",
          integrationBranch,
          integrationWorktreePath,
          input.targetBranch,
        ]);
        if (addWorktree === null || addWorktree.code !== 0) {
          return yield* new ProjectAssemblyError({
            projectId: input.projectId,
            code: "operation_failed",
            message: `Failed to create integration worktree from '${input.targetBranch}'.`,
          });
        }

        yield* runBeforeAssemblyHooks(input.projectId, integrationWorktreePath);

        const sessionStoreOpt = yield* Effect.serviceOption(
          ProjectAssemblySessionStore.ProjectAssemblySessionStore,
        );
        const sessionId = `asm-${shortId}`;
        const sessionNow = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
        const steps: Array<ProjectAssemblyStep> = orderedWorkers.map((worker) => ({
          workerThreadId: worker.threadId,
          branch: worker.branch,
          commitSha: worker.commitSha,
          baseCommitSha: worker.baseCommitSha,
          stepBaseHeadSha: null,
          pendingCommitShas: [],
          repoRelativePath: "",
          status: "pending",
          conflictFiles: [],
          errorMessage: null,
        }));
        if (Option.isSome(sessionStoreOpt)) {
          yield* sessionStoreOpt.value.create({
            id: sessionId,
            projectId: input.projectId,
            repoRelativePath: "",
            targetBranch: input.targetBranch,
            strategy: input.strategy,
            integrationBranch,
            integrationWorktreePath,
            status: "running",
            steps,
            currentStepIndex: 0,
            conflictFiles: [],
            resolverThreadId: null,
            errorMessage: null,
            createdAt: sessionNow,
            updatedAt: sessionNow,
          });
        }

        const persistSession = (
          status: ProjectAssemblySession["status"],
          stepIdx: number,
          conflictFiles: ReadonlyArray<string>,
          errorMessage: string | null,
        ) =>
          Option.isSome(sessionStoreOpt)
            ? sessionStoreOpt.value.update({
                projectId: input.projectId,
                sessionId,
                status,
                steps,
                currentStepIndex: stepIdx,
                conflictFiles,
                errorMessage,
              })
            : Effect.void;

        const mergedWorkerThreadIds: Array<ThreadId> = [];
        for (let idx = 0; idx < orderedWorkers.length; idx++) {
          const worker = orderedWorkers[idx]!;
          const stepResult = yield* applyWorkerStep(
            integrationWorktreePath,
            input.strategy,
            worker,
          );
          if (!stepResult.ok) {
            if (stepResult.conflictFiles.length > 0) {
              steps[idx] = {
                ...steps[idx]!,
                stepBaseHeadSha: stepResult.stepBaseHeadSha,
                pendingCommitShas: [...stepResult.pendingCommitShas],
                status: "conflicted",
                conflictFiles: [...stepResult.conflictFiles],
                errorMessage: stepResult.detail,
              };
              yield* persistSession("conflicted", idx, stepResult.conflictFiles, stepResult.detail);
              return {
                projectId: input.projectId,
                integrationBranch,
                integrationWorktreePath,
                mergedWorkerThreadIds,
                conflictedWorkerThreadId: worker.threadId,
                conflictFiles: [...stepResult.conflictFiles],
              } satisfies ProjectAssemblyMergeResult;
            }
            const recoveryContext = `Session '${sessionId}' preserved at '${integrationWorktreePath}' (branch '${integrationBranch}', merged [${mergedWorkerThreadIds.join(", ")}]).`;
            const fullMessage = `Failed to ${input.strategy} worker "${worker.title}" (${worker.branch}): ${stepResult.detail} ${recoveryContext}`;
            steps[idx] = {
              ...steps[idx]!,
              stepBaseHeadSha: stepResult.stepBaseHeadSha,
              pendingCommitShas: [...stepResult.pendingCommitShas],
              status: "failed",
              errorMessage: fullMessage,
            };
            yield* persistSession("failed", idx, [], fullMessage);
            return yield* new ProjectAssemblyError({
              projectId: input.projectId,
              code: "operation_failed",
              message: fullMessage,
            });
          }
          steps[idx] = {
            ...steps[idx]!,
            stepBaseHeadSha: stepResult.stepBaseHeadSha,
            pendingCommitShas: [...stepResult.pendingCommitShas],
            status: "merged",
            conflictFiles: [],
            errorMessage: null,
          };
          mergedWorkerThreadIds.push(worker.threadId);
          yield* persistSession("running", idx + 1, [], null);
        }

        yield* persistSession("completed", orderedWorkers.length, [], null);
        yield* runAfterAssemblyHooks(input.projectId, integrationWorktreePath);
        return {
          projectId: input.projectId,
          integrationBranch,
          integrationWorktreePath,
          mergedWorkerThreadIds,
          conflictedWorkerThreadId: null,
          conflictFiles: [],
        } satisfies ProjectAssemblyMergeResult;
      }),
    );
  });

  const dryRun: ProjectAssemblyService["Service"]["dryRun"] = Effect.fn(
    "ProjectAssemblyService.dryRun",
  )(function* (input) {
    const project = yield* requireProject(input.projectId);
    const resolvedRoot = path.resolve(project.workspaceRoot);
    const repoCwd =
      input.repoRelativePath && input.repoRelativePath.trim() !== ""
        ? path.resolve(resolvedRoot, input.repoRelativePath.trim())
        : resolvedRoot;
    if (repoCwd !== resolvedRoot && !repoCwd.startsWith(`${resolvedRoot}${path.sep}`)) {
      return yield* new ProjectAssemblyError({
        projectId: input.projectId,
        code: "operation_failed",
        message: `Repository path '${input.repoRelativePath}' escapes project workspace root.`,
      });
    }
    const isRepo = yield* runGit(repoCwd, ["rev-parse", "--is-inside-work-tree"]);
    if (isRepo === null || isRepo.code !== 0 || isRepo.stdout.trim() !== "true") {
      return yield* new ProjectAssemblyError({
        projectId: input.projectId,
        code: "not_git_repository",
        message: "Target repository is not a Git repository.",
      });
    }
    const orderedWorkers = yield* resolveAssemblyWorkers({
      projectId: input.projectId,
      repoCwd,
      targetBranch: input.targetBranch,
      orderedWorkerThreadIds: input.orderedWorkerThreadIds,
      requireCleanWorktree: false,
    });
    const vcsProcessOpt = yield* Effect.serviceOption(VcsProcess.VcsProcess);
    const results: Array<ProjectAssemblyDryRunPair> = [];
    const seenTouchedFiles = new Map<string, ThreadId>();
    for (const worker of orderedWorkers) {
      const outcome = Option.isSome(vcsProcessOpt)
        ? yield* ProjectAssemblySessionStore.runMergeTreeDryRun({
            cwd: repoCwd,
            baseRef: input.targetBranch,
            headCommitSha: worker.commitSha,
            vcsProcess: vcsProcessOpt.value,
          })
        : { hasConflicts: false, conflictFiles: [], treeOid: null, fallbackUsed: true };
      const diffOut = yield* runGit(repoCwd, [
        "diff",
        "--name-only",
        "-z",
        `${input.targetBranch}...${worker.commitSha}`,
      ]);
      const touchedFiles =
        diffOut !== null && diffOut.code === 0 ? parseGitNullSeparatedPaths(diffOut.stdout) : [];
      const overlapFiles: Array<string> = [];
      for (const file of touchedFiles) {
        const priorWorker = seenTouchedFiles.get(file);
        if (priorWorker !== undefined && priorWorker !== worker.threadId) {
          overlapFiles.push(file);
        } else {
          seenTouchedFiles.set(file, worker.threadId);
        }
      }
      const conflictFiles = [...new Set([...outcome.conflictFiles, ...overlapFiles])];
      results.push({
        workerThreadId: worker.threadId,
        branch: worker.branch,
        commitSha: worker.commitSha,
        hasConflicts: outcome.hasConflicts || overlapFiles.length > 0,
        conflictFiles,
        fallbackUsed: outcome.fallbackUsed,
      });
    }
    return {
      projectId: input.projectId,
      targetBranch: input.targetBranch,
      repoRelativePath: input.repoRelativePath ?? "",
      clean: results.every((pair) => !pair.hasConflicts && !pair.fallbackUsed),
      results,
      checkedAt: IsoDateTime.make(DateTime.formatIso(yield* DateTime.now)),
    } satisfies ProjectAssemblyDryRunResult;
  });

  const listSessions: ProjectAssemblyService["Service"]["listSessions"] = Effect.fn(
    "ProjectAssemblyService.listSessions",
  )(function* (input) {
    yield* requireProject(input.projectId);
    const storeOpt = yield* Effect.serviceOption(
      ProjectAssemblySessionStore.ProjectAssemblySessionStore,
    );
    if (Option.isNone(storeOpt)) {
      return {
        projectId: input.projectId,
        sessions: [],
      } satisfies ProjectAssemblySessionListResult;
    }
    const sessions = yield* storeOpt.value.list({
      projectId: input.projectId,
      ...(input.includeClosed === undefined ? {} : { includeClosed: input.includeClosed }),
    });
    return { projectId: input.projectId, sessions } satisfies ProjectAssemblySessionListResult;
  });

  const resumeSession: ProjectAssemblyService["Service"]["resumeSession"] = Effect.fn(
    "ProjectAssemblyService.resumeSession",
  )(function* (input) {
    return yield* sessionLocks.withLock(
      input.projectId,
      Effect.gen(function* () {
        const project = yield* requireProject(input.projectId);
        const storeOpt = yield* Effect.serviceOption(
          ProjectAssemblySessionStore.ProjectAssemblySessionStore,
        );
        if (Option.isNone(storeOpt)) {
          return yield* new ProjectAssemblyError({
            projectId: input.projectId,
            code: "operation_failed",
            message: "Assembly session store is unavailable.",
          });
        }
        const sessionOpt = yield* storeOpt.value.get(input.projectId, input.sessionId);
        if (Option.isNone(sessionOpt)) {
          return yield* new ProjectAssemblyError({
            projectId: input.projectId,
            code: "operation_failed",
            message: `Assembly session '${input.sessionId}' was not found.`,
          });
        }
        const session = sessionOpt.value;
        if (session.status === "completed" || session.status === "aborted") {
          return session;
        }

        const resolvedIntegration = path.resolve(session.integrationWorktreePath);
        yield* verifyManagedWorktreeRegistration(
          input.projectId,
          project.workspaceRoot,
          resolvedIntegration,
          session.integrationBranch,
        );

        const unmergedOut = yield* runGit(resolvedIntegration, [
          "diff",
          "--name-only",
          "--diff-filter=U",
          "-z",
        ]);
        if (unmergedOut === null || unmergedOut.code !== 0) {
          return yield* new ProjectAssemblyError({
            projectId: input.projectId,
            code: "operation_failed",
            message: `Failed to verify conflict state in '${resolvedIntegration}'.`,
          });
        }
        const remainingConflicts = parseGitNullSeparatedPaths(unmergedOut.stdout);
        if (remainingConflicts.length > 0) {
          return yield* new ProjectAssemblyError({
            projectId: input.projectId,
            code: "operation_failed",
            message: `Resolve remaining conflicts in ${resolvedIntegration} before resuming (${remainingConflicts.slice(0, 3).join(", ")}).`,
          });
        }

        const updatedSteps = [...session.steps];
        const currentStep = updatedSteps[session.currentStepIndex];

        if (currentStep !== undefined && currentStep.status === "conflicted") {
          const mergeHeadActive = yield* gitPathExists(resolvedIntegration, "MERGE_HEAD");
          const cherryPickHeadActive = yield* gitPathExists(
            resolvedIntegration,
            "CHERRY_PICK_HEAD",
          );
          const sequencerActive = yield* gitPathExists(resolvedIntegration, "sequencer/todo");
          const squashMsgActive = yield* gitPathExists(resolvedIntegration, "SQUASH_MSG");

          const ensureNoUnstagedChanges = Effect.gen(function* () {
            const unstaged = yield* runGit(resolvedIntegration, ["diff", "--quiet"]);
            if (unstaged === null || unstaged.code !== 0) {
              return yield* new ProjectAssemblyError({
                projectId: input.projectId,
                code: "operation_failed",
                message: `Integration worktree '${resolvedIntegration}' has unstaged edits. Stage resolved files (git add) before resuming.`,
              });
            }
          });

          if (session.strategy === "cherry-pick") {
            if (cherryPickHeadActive) {
              yield* ensureNoUnstagedChanges;
              const contOut = yield* runGit(resolvedIntegration, [
                "-c",
                "core.editor=true",
                "cherry-pick",
                "--continue",
              ]);
              if (contOut === null || contOut.code !== 0) {
                const nextUnmerged = yield* runGit(resolvedIntegration, [
                  "diff",
                  "--name-only",
                  "--diff-filter=U",
                  "-z",
                ]);
                const nextConflicts =
                  nextUnmerged !== null && nextUnmerged.code === 0
                    ? parseGitNullSeparatedPaths(nextUnmerged.stdout)
                    : [];
                const detail =
                  contOut === null
                    ? "git cherry-pick --continue timed out or failed."
                    : contOut.stderr.trim() ||
                      contOut.stdout.trim() ||
                      `git cherry-pick --continue exited with code ${contOut.code}.`;
                if (nextConflicts.length > 0) {
                  updatedSteps[session.currentStepIndex] = {
                    ...currentStep,
                    status: "conflicted",
                    conflictFiles: nextConflicts,
                    errorMessage: detail,
                  };
                  return yield* storeOpt.value.update({
                    projectId: input.projectId,
                    sessionId: session.id,
                    status: "conflicted",
                    steps: updatedSteps,
                    currentStepIndex: session.currentStepIndex,
                    conflictFiles: nextConflicts,
                    errorMessage: detail,
                  });
                }
                return yield* new ProjectAssemblyError({
                  projectId: input.projectId,
                  code: "operation_failed",
                  message: `Failed to continue cherry-pick for '${currentStep.branch}': ${detail}`,
                });
              }
            } else if (sequencerActive) {
              // User manually ran `git commit` instead of `git cherry-pick --continue`, leaving sequencer/todo.
              const remainingShas = yield* readSequencerTodoShas(resolvedIntegration);
              yield* runGit(resolvedIntegration, ["cherry-pick", "--quit"]);
              if (remainingShas.length > 0) {
                const cpOut = yield* runGit(resolvedIntegration, ["cherry-pick", ...remainingShas]);
                if (cpOut === null || cpOut.code !== 0) {
                  const nextUnmerged = yield* runGit(resolvedIntegration, [
                    "diff",
                    "--name-only",
                    "--diff-filter=U",
                    "-z",
                  ]);
                  const nextConflicts =
                    nextUnmerged !== null && nextUnmerged.code === 0
                      ? parseGitNullSeparatedPaths(nextUnmerged.stdout)
                      : [];
                  const detail =
                    cpOut === null
                      ? "git cherry-pick of remaining commits timed out or failed."
                      : cpOut.stderr.trim() ||
                        cpOut.stdout.trim() ||
                        `git cherry-pick exited with code ${cpOut.code}.`;
                  if (nextConflicts.length > 0) {
                    updatedSteps[session.currentStepIndex] = {
                      ...currentStep,
                      status: "conflicted",
                      conflictFiles: nextConflicts,
                      errorMessage: detail,
                    };
                    return yield* storeOpt.value.update({
                      projectId: input.projectId,
                      sessionId: session.id,
                      status: "conflicted",
                      steps: updatedSteps,
                      currentStepIndex: session.currentStepIndex,
                      conflictFiles: nextConflicts,
                      errorMessage: detail,
                    });
                  }
                  return yield* new ProjectAssemblyError({
                    projectId: input.projectId,
                    code: "operation_failed",
                    message: `Failed to apply remaining cherry-pick commits for '${currentStep.branch}': ${detail}`,
                  });
                }
              }
            }

            // Prove cherry-pick sequencer is fully finished and HEAD actually advanced.
            if (
              (yield* gitPathExists(resolvedIntegration, "CHERRY_PICK_HEAD")) ||
              (yield* gitPathExists(resolvedIntegration, "sequencer/todo"))
            ) {
              return yield* new ProjectAssemblyError({
                projectId: input.projectId,
                code: "operation_failed",
                message: `Cherry-pick sequencer is still active in '${resolvedIntegration}'. Complete or abort it before resuming.`,
              });
            }
            const cleanOut = yield* runGit(resolvedIntegration, ["status", "--porcelain=v2", "-z"]);
            if (cleanOut === null || cleanOut.code !== 0) {
              return yield* new ProjectAssemblyError({
                projectId: input.projectId,
                code: "operation_failed",
                message: `Failed to verify clean worktree after cherry-pick in '${resolvedIntegration}'.`,
              });
            }
            const leftoverDirty = parseGitStatusPorcelainV2Z(cleanOut.stdout);
            if (leftoverDirty.length > 0) {
              return yield* new ProjectAssemblyError({
                projectId: input.projectId,
                code: "operation_failed",
                message: `Worktree '${resolvedIntegration}' still has uncommitted changes (${leftoverDirty.slice(0, 3).join(", ")}). Commit or clean them before resuming.`,
              });
            }
            const headNowOut = yield* runGit(resolvedIntegration, [
              "rev-parse",
              "--verify",
              "HEAD",
            ]);
            const headNow =
              headNowOut !== null && headNowOut.code === 0 ? headNowOut.stdout.trim() : null;
            const expectedCommits = currentStep.pendingCommitShas?.length ?? 1;
            if (
              expectedCommits > 0 &&
              currentStep.stepBaseHeadSha != null &&
              headNow === currentStep.stepBaseHeadSha
            ) {
              return yield* new ProjectAssemblyError({
                projectId: input.projectId,
                code: "operation_failed",
                message: `Cherry-pick for '${currentStep.branch}' did not advance HEAD (it appears to have been aborted). Cannot mark step merged.`,
              });
            }
          } else if (session.strategy === "merge") {
            if (mergeHeadActive) {
              yield* ensureNoUnstagedChanges;
              const contOut = yield* runGit(resolvedIntegration, [
                "-c",
                "core.editor=true",
                "merge",
                "--continue",
              ]);
              if (contOut === null || contOut.code !== 0) {
                return yield* new ProjectAssemblyError({
                  projectId: input.projectId,
                  code: "operation_failed",
                  message: `Failed to complete merge for '${currentStep.branch}': ${contOut?.stderr.trim() || "git merge --continue failed"}.`,
                });
              }
            }
            if (yield* gitPathExists(resolvedIntegration, "MERGE_HEAD")) {
              return yield* new ProjectAssemblyError({
                projectId: input.projectId,
                code: "operation_failed",
                message: `An unfinished Git merge is still active in '${resolvedIntegration}'.`,
              });
            }
            const cleanOut = yield* runGit(resolvedIntegration, ["status", "--porcelain=v2", "-z"]);
            if (
              cleanOut === null ||
              cleanOut.code !== 0 ||
              parseGitStatusPorcelainV2Z(cleanOut.stdout).length > 0
            ) {
              return yield* new ProjectAssemblyError({
                projectId: input.projectId,
                code: "operation_failed",
                message: `Worktree '${resolvedIntegration}' has uncommitted edits after merge resolution.`,
              });
            }
            const isAncestorOut = yield* runGit(resolvedIntegration, [
              "merge-base",
              "--is-ancestor",
              currentStep.commitSha,
              "HEAD",
            ]);
            if (isAncestorOut === null || isAncestorOut.code !== 0) {
              return yield* new ProjectAssemblyError({
                projectId: input.projectId,
                code: "operation_failed",
                message: `Commit ${currentStep.commitSha.slice(0, 8)} (${currentStep.branch}) is not merged into HEAD (the merge appears to have been aborted). Cannot mark step merged.`,
              });
            }
          } else {
            // strategy === "squash"
            yield* ensureNoUnstagedChanges;
            if (mergeHeadActive || cherryPickHeadActive) {
              return yield* new ProjectAssemblyError({
                projectId: input.projectId,
                code: "operation_failed",
                message: `Unexpected active MERGE_HEAD or CHERRY_PICK_HEAD during squash resume in '${resolvedIntegration}'.`,
              });
            }
            const stagedCheck = yield* runGit(resolvedIntegration, ["diff", "--cached", "--quiet"]);
            if (stagedCheck === null || (stagedCheck.code !== 0 && stagedCheck.code !== 1)) {
              return yield* new ProjectAssemblyError({
                projectId: input.projectId,
                code: "operation_failed",
                message: `Failed to inspect staged squash changes in '${resolvedIntegration}'.`,
              });
            }
            if (stagedCheck.code === 1) {
              const commitArgs = squashMsgActive
                ? ["commit", "--no-edit"]
                : ["commit", "-m", `Squash merge ${currentStep.branch}`];
              const commitOut = yield* runGit(resolvedIntegration, commitArgs);
              if (commitOut === null || commitOut.code !== 0) {
                return yield* new ProjectAssemblyError({
                  projectId: input.projectId,
                  code: "operation_failed",
                  message: `Failed to commit resolved squash for '${currentStep.branch}': ${commitOut?.stderr.trim() || "git commit failed"}.`,
                });
              }
            }
            const cleanOut = yield* runGit(resolvedIntegration, ["status", "--porcelain=v2", "-z"]);
            if (
              cleanOut === null ||
              cleanOut.code !== 0 ||
              parseGitStatusPorcelainV2Z(cleanOut.stdout).length > 0
            ) {
              return yield* new ProjectAssemblyError({
                projectId: input.projectId,
                code: "operation_failed",
                message: `Worktree '${resolvedIntegration}' still has uncommitted edits after squash resolution.`,
              });
            }
            const headNowOut = yield* runGit(resolvedIntegration, [
              "rev-parse",
              "--verify",
              "HEAD",
            ]);
            const headNow =
              headNowOut !== null && headNowOut.code === 0 ? headNowOut.stdout.trim() : null;
            const isAlreadyAncestor = yield* runGit(resolvedIntegration, [
              "merge-base",
              "--is-ancestor",
              currentStep.commitSha,
              "HEAD",
            ]);
            if (
              currentStep.stepBaseHeadSha != null &&
              headNow === currentStep.stepBaseHeadSha &&
              (isAlreadyAncestor === null || isAlreadyAncestor.code !== 0)
            ) {
              return yield* new ProjectAssemblyError({
                projectId: input.projectId,
                code: "operation_failed",
                message: `Squash for '${currentStep.branch}' did not advance HEAD (it appears to have been discarded). Cannot mark step merged.`,
              });
            }
          }

          updatedSteps[session.currentStepIndex] = {
            ...currentStep,
            status: "merged",
            conflictFiles: [],
            errorMessage: null,
          };
          yield* storeOpt.value.update({
            projectId: input.projectId,
            sessionId: session.id,
            status: "running",
            steps: updatedSteps,
            currentStepIndex: session.currentStepIndex + 1,
            conflictFiles: [],
            errorMessage: null,
          });
        }

        const startIdx =
          currentStep?.status === "conflicted"
            ? session.currentStepIndex + 1
            : session.currentStepIndex;

        for (let idx = startIdx; idx < updatedSteps.length; idx++) {
          const step = updatedSteps[idx]!;
          if (step.status === "merged" || step.status === "skipped") continue;
          const stepResult = yield* applyWorkerStep(resolvedIntegration, session.strategy, {
            threadId: step.workerThreadId,
            branch: step.branch,
            commitSha: step.commitSha,
            title: step.branch,
          });
          if (!stepResult.ok) {
            const nextStatus = stepResult.conflictFiles.length > 0 ? "conflicted" : "failed";
            updatedSteps[idx] = {
              ...step,
              stepBaseHeadSha: stepResult.stepBaseHeadSha,
              pendingCommitShas: [...stepResult.pendingCommitShas],
              status: nextStatus,
              conflictFiles: [...stepResult.conflictFiles],
              errorMessage: stepResult.detail,
            };
            return yield* storeOpt.value.update({
              projectId: input.projectId,
              sessionId: session.id,
              status: nextStatus,
              steps: updatedSteps,
              currentStepIndex: idx,
              conflictFiles: stepResult.conflictFiles,
              errorMessage: stepResult.detail,
            });
          }
          updatedSteps[idx] = {
            ...step,
            stepBaseHeadSha: stepResult.stepBaseHeadSha,
            pendingCommitShas: [...stepResult.pendingCommitShas],
            status: "merged",
            conflictFiles: [],
            errorMessage: null,
          };
          yield* storeOpt.value.update({
            projectId: input.projectId,
            sessionId: session.id,
            status: "running",
            steps: updatedSteps,
            currentStepIndex: idx + 1,
            conflictFiles: [],
            errorMessage: null,
          });
        }

        const completed = yield* storeOpt.value.update({
          projectId: input.projectId,
          sessionId: session.id,
          status: "completed",
          steps: updatedSteps,
          currentStepIndex: updatedSteps.length,
          conflictFiles: [],
          errorMessage: null,
        });
        yield* runAfterAssemblyHooks(input.projectId, resolvedIntegration);
        return completed;
      }),
    );
  });

  const abortSession: ProjectAssemblyService["Service"]["abortSession"] = Effect.fn(
    "ProjectAssemblyService.abortSession",
  )(function* (input) {
    return yield* sessionLocks.withLock(
      input.projectId,
      Effect.gen(function* () {
        const project = yield* requireProject(input.projectId);
        const storeOpt = yield* Effect.serviceOption(
          ProjectAssemblySessionStore.ProjectAssemblySessionStore,
        );
        if (Option.isNone(storeOpt)) {
          return yield* new ProjectAssemblyError({
            projectId: input.projectId,
            code: "operation_failed",
            message: "Assembly session store is unavailable.",
          });
        }
        const sessionOpt = yield* storeOpt.value.get(input.projectId, input.sessionId);
        if (Option.isNone(sessionOpt)) {
          return yield* new ProjectAssemblyError({
            projectId: input.projectId,
            code: "operation_failed",
            message: `Assembly session '${input.sessionId}' was not found.`,
          });
        }
        const session = sessionOpt.value;
        // Never destroy a completed integration worktree or re-abort an already aborted session (P0-1).
        if (session.status === "completed") {
          return yield* new ProjectAssemblyError({
            projectId: input.projectId,
            code: "operation_failed",
            message: `Assembly session '${session.id}' is already completed. Completed integration worktrees cannot be aborted.`,
          });
        }
        if (session.status === "aborted") {
          return session;
        }
        const resolvedWorktreesRoot = path.resolve(config.worktreesDir);
        const resolvedIntegration = path.resolve(session.integrationWorktreePath);
        if (
          !resolvedIntegration.startsWith(`${resolvedWorktreesRoot}${path.sep}`) ||
          !session.integrationBranch.startsWith("t6/integrate-")
        ) {
          return yield* new ProjectAssemblyError({
            projectId: input.projectId,
            code: "operation_failed",
            message: `Refusing to remove integration target outside managed worktrees (${session.integrationBranch}).`,
          });
        }
        const force = input.force === true;
        const worktreeExists = yield* fileSystem
          .exists(resolvedIntegration)
          .pipe(Effect.orElseSucceed(() => false));
        if (worktreeExists) {
          // Always verify registered Git worktree + exact branch match before removing (even with force).
          yield* verifyManagedWorktreeRegistration(
            input.projectId,
            project.workspaceRoot,
            resolvedIntegration,
            session.integrationBranch,
          );
          // Inspect cleanliness & in-progress state in ALL session statuses (including conflicted!).
          const dirtyOut = yield* runGit(resolvedIntegration, ["status", "--porcelain=v2", "-z"]);
          if (dirtyOut === null || dirtyOut.code !== 0) {
            return yield* new ProjectAssemblyError({
              projectId: input.projectId,
              code: "operation_failed",
              message: `Could not verify cleanliness of '${resolvedIntegration}' before aborting.`,
            });
          }
          const dirty = parseGitStatusPorcelainV2Z(dirtyOut.stdout);
          const hasInProgressGitOp =
            (yield* gitPathExists(resolvedIntegration, "MERGE_HEAD")) ||
            (yield* gitPathExists(resolvedIntegration, "CHERRY_PICK_HEAD")) ||
            (yield* gitPathExists(resolvedIntegration, "sequencer/todo")) ||
            (yield* gitPathExists(resolvedIntegration, "SQUASH_MSG"));
          if (!force && (dirty.length > 0 || hasInProgressGitOp)) {
            const detail =
              dirty.length > 0
                ? `uncommitted or conflicted edits (${dirty.slice(0, 3).join(", ")}${dirty.length > 3 ? `, and ${dirty.length - 3} more` : ""})`
                : "an in-progress merge or cherry-pick";
            return yield* new ProjectAssemblyError({
              projectId: input.projectId,
              code: "operation_failed",
              message: `Integration worktree '${resolvedIntegration}' has ${detail}. Commit or discard them, or explicitly confirm force abort to discard all edits.`,
            });
          }
          // Also check if user committed extra work directly onto the integration branch beyond recorded step base.
          const currentStep = session.steps[session.currentStepIndex];
          if (!force && currentStep?.stepBaseHeadSha != null) {
            const headOut = yield* runGit(resolvedIntegration, ["rev-parse", "--verify", "HEAD"]);
            if (headOut === null || headOut.code !== 0) {
              return yield* new ProjectAssemblyError({
                projectId: input.projectId,
                code: "operation_failed",
                message: `Could not verify HEAD of '${resolvedIntegration}' before aborting.`,
              });
            }
            if (headOut.stdout.trim() !== currentStep.stepBaseHeadSha) {
              return yield* new ProjectAssemblyError({
                projectId: input.projectId,
                code: "operation_failed",
                message: `Integration branch '${session.integrationBranch}' has new commits not recorded by the session. Inspect them or confirm force abort.`,
              });
            }
          }
          const removeArgs = force
            ? ["worktree", "remove", "--force", resolvedIntegration]
            : ["worktree", "remove", resolvedIntegration];
          const removeOut = yield* runGit(project.workspaceRoot, removeArgs);
          if (removeOut === null || removeOut.code !== 0) {
            return yield* new ProjectAssemblyError({
              projectId: input.projectId,
              code: "operation_failed",
              message: `Failed to remove integration worktree '${resolvedIntegration}': ${removeOut?.stderr.trim() || "git worktree remove failed"}.`,
            });
          }
        }
        const branchRefExists = yield* runGit(project.workspaceRoot, [
          "rev-parse",
          "--verify",
          `refs/heads/${session.integrationBranch}`,
        ]);
        if (branchRefExists !== null && branchRefExists.code === 0) {
          const deleteOut = yield* runGit(project.workspaceRoot, [
            "branch",
            "-D",
            session.integrationBranch,
          ]);
          if (deleteOut === null || deleteOut.code !== 0) {
            return yield* new ProjectAssemblyError({
              projectId: input.projectId,
              code: "operation_failed",
              message: `Failed to delete integration branch '${session.integrationBranch}': ${deleteOut?.stderr.trim() || "git branch -D failed"}.`,
            });
          }
        }
        return yield* storeOpt.value.update({
          projectId: input.projectId,
          sessionId: session.id,
          status: "aborted",
          steps: session.steps,
          currentStepIndex: session.currentStepIndex,
          conflictFiles: [],
          errorMessage: "Aborted and cleaned up by user.",
        });
      }),
    );
  });

  return ProjectAssemblyService.of({
    getStatus,
    mergeWorkers,
    dryRun,
    listSessions,
    resumeSession,
    abortSession,
  });
});

export const layer = Layer.effect(ProjectAssemblyService, make);
