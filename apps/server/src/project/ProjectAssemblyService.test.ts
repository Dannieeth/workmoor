import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  GitRefName,
  ProjectId,
  ThreadId,
} from "@t6tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as DeviceConnector from "./DeviceConnector.ts";
import * as ProjectAssemblySessionStore from "./ProjectAssemblySessionStore.ts";
import {
  ProjectAssemblyService,
  layer as ProjectAssemblyServiceLayer,
  parseGitNullSeparatedPaths,
  parseGitStatusPorcelainV2Z,
} from "./ProjectAssemblyService.ts";
import * as ProjectContextService from "./ProjectContextService.ts";
import * as ProjectDeviceService from "./ProjectDeviceService.ts";
import * as ProjectService from "./ProjectService.ts";

const makeAssemblyTestLayer = () =>
  ProjectAssemblyServiceLayer.pipe(
    Layer.provideMerge(ProjectAssemblySessionStore.layer),
    Layer.provideMerge(ProjectDeviceService.layer),
    Layer.provideMerge(ProjectContextService.layer),
    Layer.provideMerge(
      Layer.succeed(DeviceConnector.DeviceConnector, {
        connect: () => Effect.never,
      }),
    ),
    Layer.provideMerge(ProcessRunner.layer),
    Layer.provideMerge(McpToolkitSupport.makeMcpTestBaseLayer({ prefix: "t6-asm-test-" })),
  );

describe("ProjectAssemblyService git parsers", () => {
  it("parses porcelain v2 -z entries without truncating paths or breaking renames/UTF-8", () => {
    const sample = [
      "1 .M N... 100644 100644 100644 abcdef1 abcdef2 AGENTS.md",
      "1 M. N... 100644 100644 100644 abcdef1 abcdef2 docs/中文 规范.md",
      "2 R. N... 100644 100644 100644 abcdef1 abcdef2 R100 src/new name.ts",
      "src/old name.ts",
      "u UU N... 100644 100644 100644 100644 abcdef1 abcdef2 abcdef3 conflict.ts",
      "? untracked/file.txt",
      "",
    ].join("\0");

    expect(parseGitStatusPorcelainV2Z(sample)).toEqual([
      "AGENTS.md",
      "docs/中文 规范.md",
      "src/new name.ts",
      "src/old name.ts",
      "conflict.ts",
      "untracked/file.txt",
    ]);
  });

  it("parses NUL-separated git diff path lists", () => {
    expect(parseGitNullSeparatedPaths("AGENTS.md\0src/a b.ts\0文档/设计.md\0")).toEqual([
      "AGENTS.md",
      "src/a b.ts",
      "文档/设计.md",
    ]);
    expect(parseGitNullSeparatedPaths("")).toEqual([]);
  });
});

describe("ProjectAssemblyService real Git recovery and safety (P0-1 / P0-2 / P1-1 / P1-2)", () => {
  const git = (cwd: string, args: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const runner = yield* ProcessRunner.ProcessRunner;
      const out = yield* runner.run({ command: "git", args, cwd, timeout: "15 seconds" });
      if (out.code !== 0) {
        return yield* Effect.die(
          new Error(`git ${args.join(" ")} failed (${out.code}): ${out.stderr || out.stdout}`),
        );
      }
      return out.stdout.trim();
    });

  it.live(
    "preserves conflicted worktree on unforced abort and resumes multi-commit cherry-pick without dropping commits",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const p = yield* Path.Path;
        const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t6-asm-real-" });
        const repoDir = p.join(tempRoot, "repo");
        yield* fs.makeDirectory(repoDir, { recursive: true });

        yield* Effect.gen(function* () {
          yield* git(repoDir, ["init", "-b", "main"]);
          yield* git(repoDir, ["config", "user.email", "test@example.com"]);
          yield* git(repoDir, ["config", "user.name", "Tester"]);
          yield* fs.writeFileString(p.join(repoDir, "shared.txt"), "base\n");
          yield* git(repoDir, ["add", "."]);
          yield* git(repoDir, ["commit", "-m", "initial"]);

          // Worker branch has TWO commits: commit 1 conflicts with main, commit 2 adds extra.txt.
          yield* git(repoDir, ["checkout", "-b", "worker-1"]);
          yield* fs.writeFileString(p.join(repoDir, "shared.txt"), "from-worker\n");
          yield* git(repoDir, ["add", "shared.txt"]);
          yield* git(repoDir, ["commit", "-m", "worker commit 1 (conflicting)"]);
          yield* fs.writeFileString(p.join(repoDir, "extra.txt"), "second-commit-payload\n");
          yield* git(repoDir, ["add", "extra.txt"]);
          yield* git(repoDir, ["commit", "-m", "worker commit 2 (must not be dropped)"]);

          // Advance main so commit 1 conflicts.
          yield* git(repoDir, ["checkout", "main"]);
          yield* fs.writeFileString(p.join(repoDir, "shared.txt"), "from-main\n");
          yield* git(repoDir, ["add", "shared.txt"]);
          yield* git(repoDir, ["commit", "-m", "main divergence"]);

          // Create worker worktree checked out cleanly on worker-1.
          const workerWt = p.join(tempRoot, "worker-1-wt");
          yield* git(repoDir, ["worktree", "add", workerWt, "worker-1"]);

          const projectId = ProjectId.make("proj-asm-real");
          const workerId = ThreadId.make("thread-worker-1");
          const projects = yield* ProjectService.ProjectService;
          const sink = yield* EventSink.EventSinkV2;
          const assembly = yield* ProjectAssemblyService;

          yield* projects.create({
            commandId: CommandId.make("cmd-proj-asm"),
            projectId,
            title: "Real Assembly Repo",
            workspaceRoot: repoDir,
          });
          const now = yield* DateTime.now;
          yield* sink.write({
            events: [
              threadCreatedEvent(
                EventId.make("evt-worker-1"),
                makeThread(workerId, now, {
                  projectId,
                  projectRole: "worker",
                  branch: GitRefName.make("worker-1"),
                  worktreePath: workerWt,
                }),
                now,
              ),
              threadCreatedEvent(
                "evt-settled",
                makeThread(ThreadId.make("settled"), now, {
                  projectId,
                  projectRole: "worker",
                  settledOverride: "settled",
                  settledAt: now,
                }),
              ),
            ],
          });
          const status = yield* assembly.getStatus({ projectId });
          expect(status.workers.map((worker) => worker.threadId)).toEqual([workerId]);

          const mergeRes = yield* assembly.mergeWorkers({
            projectId,
            targetBranch: GitRefName.make("main"),
            strategy: "cherry-pick",
            orderedWorkerThreadIds: [workerId],
          });
          expect(mergeRes.conflictedWorkerThreadId).toBe(workerId);
          expect(mergeRes.conflictFiles).toContain("shared.txt");

          const sessions = yield* assembly.listSessions({ projectId, includeClosed: true });
          const session = sessions.sessions[0]!;
          expect(session.status).toBe("conflicted");
          expect(session.steps[0]?.pendingCommitShas?.length).toBe(2);

          // P0-1: Unforced abort on conflicted/dirty worktree MUST fail and preserve worktree.
          const unforcedAbort = yield* assembly
            .abortSession({ projectId, sessionId: session.id })
            .pipe(Effect.flip);
          expect(unforcedAbort.message).toContain("confirm force abort");
          expect(yield* fs.exists(session.integrationWorktreePath)).toBe(true);

          // Resolve commit 1 conflict and stage it.
          yield* fs.writeFileString(
            p.join(session.integrationWorktreePath, "shared.txt"),
            "resolved-both\n",
          );
          yield* git(session.integrationWorktreePath, ["add", "shared.txt"]);

          // P0-2: Resume MUST run cherry-pick --continue and also apply commit 2 (extra.txt)!
          const resumed = yield* assembly.resumeSession({ projectId, sessionId: session.id });
          expect(resumed.status).toBe("completed");
          expect(resumed.steps[0]?.status).toBe("merged");
          const extraContent = yield* fs.readFileString(
            p.join(session.integrationWorktreePath, "extra.txt"),
          );
          expect(extraContent).toBe("second-commit-payload\n");

          // P0-1: Completed session CANNOT be aborted even with force=true.
          const abortCompleted = yield* assembly
            .abortSession({ projectId, sessionId: session.id, force: true })
            .pipe(Effect.flip);
          expect(abortCompleted.message).toContain("already completed");
        }).pipe(Effect.provide(makeAssemblyTestLayer()));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("refuses to mark merge step merged when user ran git merge --abort (P0-2)", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const p = yield* Path.Path;
      const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t6-asm-merge-abort-" });
      const repoDir = p.join(tempRoot, "repo");
      yield* fs.makeDirectory(repoDir, { recursive: true });

      yield* Effect.gen(function* () {
        yield* git(repoDir, ["init", "-b", "main"]);
        yield* git(repoDir, ["config", "user.email", "test@example.com"]);
        yield* git(repoDir, ["config", "user.name", "Tester"]);
        yield* fs.writeFileString(p.join(repoDir, "conflict.txt"), "base\n");
        yield* git(repoDir, ["add", "."]);
        yield* git(repoDir, ["commit", "-m", "initial"]);

        yield* git(repoDir, ["checkout", "-b", "worker-merge"]);
        yield* fs.writeFileString(p.join(repoDir, "conflict.txt"), "worker\n");
        yield* git(repoDir, ["add", "."]);
        yield* git(repoDir, ["commit", "-m", "worker edit"]);

        yield* git(repoDir, ["checkout", "main"]);
        yield* fs.writeFileString(p.join(repoDir, "conflict.txt"), "main\n");
        yield* git(repoDir, ["add", "."]);
        yield* git(repoDir, ["commit", "-m", "main edit"]);

        const workerWt = p.join(tempRoot, "worker-merge-wt");
        yield* git(repoDir, ["worktree", "add", workerWt, "worker-merge"]);

        const projectId = ProjectId.make("proj-asm-merge-abort");
        const workerId = ThreadId.make("thread-worker-merge");
        const projects = yield* ProjectService.ProjectService;
        const sink = yield* EventSink.EventSinkV2;
        const assembly = yield* ProjectAssemblyService;

        yield* projects.create({
          commandId: CommandId.make("cmd-proj-asm-m"),
          projectId,
          title: "Merge Abort Repo",
          workspaceRoot: repoDir,
        });
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            threadCreatedEvent(
              EventId.make("evt-worker-m"),
              makeThread(workerId, now, {
                projectId,
                projectRole: "worker",
                branch: GitRefName.make("worker-merge"),
                worktreePath: workerWt,
              }),
              now,
            ),
          ],
        });

        const mergeRes = yield* assembly.mergeWorkers({
          projectId,
          targetBranch: GitRefName.make("main"),
          strategy: "merge",
          orderedWorkerThreadIds: [workerId],
        });
        expect(mergeRes.conflictedWorkerThreadId).toBe(workerId);

        const session = (yield* assembly.listSessions({ projectId })).sessions[0]!;
        // User manually runs `git merge --abort`.
        yield* git(session.integrationWorktreePath, ["merge", "--abort"]);

        // P0-2: Resume MUST detect that worker commit is NOT an ancestor of HEAD and refuse!
        const resumeErr = yield* assembly
          .resumeSession({ projectId, sessionId: session.id })
          .pipe(Effect.flip);
        expect(resumeErr.message).toContain("is not merged into HEAD");

        // Forced abort cleans up cleanly after user confirmation.
        const aborted = yield* assembly.abortSession({
          projectId,
          sessionId: session.id,
          force: true,
        });
        expect(aborted.status).toBe("aborted");
        expect(yield* fs.exists(session.integrationWorktreePath)).toBe(false);
      }).pipe(Effect.provide(makeAssemblyTestLayer()));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "supports verified remote workers in dryRun and rejects stale/failed fetches (P1-1 / P1-2)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const p = yield* Path.Path;
        const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t6-asm-remote-" });
        const repoDir = p.join(tempRoot, "repo");
        yield* fs.makeDirectory(repoDir, { recursive: true });

        const projectId = ProjectId.make("proj-asm-remote");
        const okWorkerId = ThreadId.make("device-worker:ok");
        const staleWorkerId = ThreadId.make("device-worker:stale");
        const ts = "2026-12-29T00:00:00.000Z";

        yield* Effect.gen(function* () {
          yield* git(repoDir, ["init", "-b", "main"]);
          yield* git(repoDir, ["config", "user.email", "test@example.com"]);
          yield* git(repoDir, ["config", "user.name", "Tester"]);
          yield* fs.writeFileString(p.join(repoDir, "a.txt"), "base\n");
          yield* git(repoDir, ["add", "."]);
          yield* git(repoDir, ["commit", "-m", "initial"]);

          yield* git(repoDir, ["checkout", "-b", "remote-work"]);
          yield* fs.writeFileString(p.join(repoDir, "remote.txt"), "from mac mini\n");
          yield* git(repoDir, ["add", "."]);
          yield* git(repoDir, ["commit", "-m", "remote commit"]);
          const remoteSha = yield* git(repoDir, ["rev-parse", "HEAD"]);
          yield* git(repoDir, ["update-ref", "refs/t6/devices/mini/remote-work", remoteSha]);
          yield* git(repoDir, ["checkout", "main"]);
          yield* git(repoDir, ["branch", "-D", "remote-work"]);

          const projects = yield* ProjectService.ProjectService;
          const assembly = yield* ProjectAssemblyService;
          const sql = yield* SqlClient.SqlClient;
          yield* projects.create({
            commandId: CommandId.make("cmd-proj-remote"),
            projectId,
            title: "Remote Assembly Repo",
            workspaceRoot: repoDir,
          });
          const miniId = EnvironmentId.make("mini");
          yield* sql`
            INSERT INTO project_device_workers (
              environment_id, thread_id, project_id, device_project_id, coordinator_thread_id,
              title, role, status, base_commit, branch, fetched_ref, fetched_commit_sha,
              fetched_run_id, latest_run_id, fetch_error, reported_run_id, reported_request_id,
              created_at, updated_at
            ) VALUES
              (${miniId}, ${okWorkerId}, ${projectId}, ${projectId}, 'coord-1',
               'Remote OK', 'implementation', 'completed', NULL, 'remote-work',
               'refs/t6/devices/mini/remote-work', ${remoteSha}, 'run-2', 'run-2',
               NULL, 'run-2', NULL, ${ts}, ${ts}),
              (${miniId}, ${staleWorkerId}, ${projectId}, ${projectId}, 'coord-1',
               'Remote Stale', 'implementation', 'completed', NULL, 'remote-work',
               'refs/t6/devices/mini/remote-work', ${remoteSha}, 'run-1', 'run-2',
               NULL, 'run-1', NULL, ${ts}, ${ts})
          `;

          // Verified remote worker succeeds in dryRun (P1-2).
          const dry = yield* assembly.dryRun({
            projectId,
            targetBranch: GitRefName.make("main"),
            orderedWorkerThreadIds: [okWorkerId],
          });
          expect(dry.clean).toBe(true);
          expect(dry.results[0]?.commitSha).toBe(remoteSha);

          // Stale remote worker (fetchedRunId !== latestRunId) is refused in dryRun (P1-1).
          const staleErr = yield* assembly
            .dryRun({
              projectId,
              targetBranch: GitRefName.make("main"),
              orderedWorkerThreadIds: [staleWorkerId],
            })
            .pipe(Effect.flip);
          expect(staleErr.message).toContain("stale");
        }).pipe(Effect.provide(makeAssemblyTestLayer()));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
