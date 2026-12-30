import type { ProviderAdapterRuntimePolicy } from "./ProviderAdapter.ts";

/** Session-invariant; harnesses with a native system-prompt append can carry it once per session. */
export const PULL_REQUEST_LINKING_INSTRUCTIONS = `<pull_request_linking>
Link each PR you create, take over, or push to: link_pull_request, or link_pull_requests for several, full URL, every stack layer, as your next call. Host tools don't link for you. If linking fails, say so. Skip PRs you only read or review and PRs named only as background. Call watch_pull_request when asked to monitor or babysit, or when work you were asked to do, such as a merge, still waits on checks or reviews, even after an earlier unwatch. Finish any needed branch update and push first, then watch and end your turn. Otherwise act now or hand back. Delegated children never watch, even if the brief says babysit. After PR work, a child's last line is: PR <full URL>, head <SHA>, checks and reviews <state>. Links and watches persist across pushes. For PR waits, no sleep, loops, gh --watch, Monitor or ScheduleWakeup. Before handback, call unwatch_pull_request on any PR you watch. When pull_request_* tools are listed, use them, ci_logs and ci_rerun for PRs and checks, not forge CLIs, unless the user asks. pull_request_create links for you.
If available, call link_issue for each issue you take on or file, even via CLI; skip issues you only read.
</pull_request_linking>`;

/** Omit model and effort when the harness can change them without resending this text. */
export function buildRuntimeInstructions(runtime: {
  readonly harness: string;
  readonly model?: string | undefined;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  /** False when the session's system prompt already carries the linking instructions. */
  readonly pullRequestLinking?: boolean;
  /** Adds the folder list of a multi-folder thread and any project coordinator/context blocks. */
  readonly runtimePolicy?:
    | Pick<
        ProviderAdapterRuntimePolicy,
        "cwd" | "workspace" | "projectRole" | "projectContextPrompt"
      >
    | undefined;
}): string {
  const harness = toSingleLine(runtime.harness);
  const model = toSingleLine(runtime.model ?? "");
  const modelName = toSingleLine(runtime.modelName ?? "");
  const effort = toSingleLine(runtime.reasoningEffort ?? "");
  const modelLabel =
    modelName && modelName !== model ? `${modelName} (model slug: ${model})` : model;
  const modelInfo = model && !isUnnamedSetting(model) ? `, as ${modelLabel}` : "";
  const effortInfo = effort && !isUnnamedSetting(effort) ? ` with ${effort} reasoning effort` : "";
  const runtimeInfo = `<runtime_info>In case you're asked: you are running in Workmoor through the ${harness} harness${modelInfo}${effortInfo}. No need to mention this otherwise. You can embed images, video, and audio using Markdown image syntax with absolute file paths. Link every other file you cite or produce by its absolute path, as in [http.ts:42](/abs/path/http.ts:42), so the user can open it in Workmoor's files viewer.</runtime_info>`;
  const workspace =
    runtime.runtimePolicy === undefined ? "" : buildWorkspaceInstructions(runtime.runtimePolicy);
  const projectCoordinator =
    runtime.runtimePolicy === undefined
      ? ""
      : buildProjectCoordinatorInstructions(runtime.runtimePolicy);
  const projectContext =
    runtime.runtimePolicy === undefined
      ? ""
      : buildProjectContextInstructions(runtime.runtimePolicy);
  const linked =
    runtime.pullRequestLinking === false
      ? runtimeInfo
      : `${runtimeInfo}\n\n${PULL_REQUEST_LINKING_INSTRUCTIONS}`;
  return [
    linked,
    ...(workspace === "" ? [] : [workspace]),
    ...(projectCoordinator === "" ? [] : [projectCoordinator]),
    ...(projectContext === "" ? [] : [projectContext]),
  ].join("\n\n");
}

const isUnnamedSetting = (value: string) => /^(auto|default)$/i.test(value);

function toSingleLine(value: string): string {
  return value.replaceAll(/\s+/g, " ").trim();
}

// Codex truncates context entries over 4,000 bytes, and this block is sent as its own entry.
const WORKSPACE_INSTRUCTIONS_MAX_BYTES = 3_600;
const FOLDER_NAME_MAX_LENGTH = 64;
// Control characters and Unicode line separators would let a name or path add lines.
const LINE_BREAKING = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
const textEncoder = new TextEncoder();

const byteLength = (value: string) => textEncoder.encode(value).length;

/** Names come from users and disk; keep each one a short label that cannot close the block. */
function folderLabel(name: string): string {
  const label = Array.from(
    name.replaceAll(LINE_BREAKING, " ").replaceAll(/[<>`]/g, " ").replaceAll(/\s+/g, " ").trim(),
  );
  if (label.length === 0) return "folder";
  return label.length > FOLDER_NAME_MAX_LENGTH
    ? `${label.slice(0, FOLDER_NAME_MAX_LENGTH - 1).join("")}…`
    : label.join("");
}

const folderPath = (value: string) =>
  value.replaceAll(LINE_BREAKING, "?").replaceAll("<", "‹").replaceAll(">", "›");

/** Lists a multi-folder thread's folders. Empty for single-folder threads, so their text is unchanged. */
export function buildWorkspaceInstructions(
  runtimePolicy: Pick<ProviderAdapterRuntimePolicy, "cwd" | "workspace">,
): string {
  const workspace = runtimePolicy.workspace;
  if (workspace === undefined || workspace.folders.length === 0) return "";
  const head = [
    "<workspace_folders>",
    "This project spans several folders. Each Git repository has its own history and branches: run Git commands inside the repository you change, and commit each one separately.",
    ...(runtimePolicy.cwd === null
      ? []
      : [`- Your working directory: ${folderPath(runtimePolicy.cwd)}`]),
  ];
  const tail = ["</workspace_folders>"];
  const entries = workspace.folders.map(
    (folder) =>
      `- ${folderLabel(folder.name)} (${folder.isGitRepository ? "Git repository" : "folder"}): ${folderPath(folder.path)}`,
  );
  // Reserve room for the line that counts folders left out.
  let budget = WORKSPACE_INSTRUCTIONS_MAX_BYTES - byteLength([...head, ...tail].join("\n")) - 32;
  const shown: Array<string> = [];
  for (const entry of entries) {
    budget -= byteLength(entry) + 1;
    if (budget < 0) break;
    shown.push(entry);
  }
  const hidden = entries.length - shown.length;
  return [...head, ...shown, ...(hidden > 0 ? [`- Not listed: ${hidden} more`] : []), ...tail].join(
    "\n",
  );
}

// Kept under Codex's 4,000-byte additionalContext entry cap.
export const PROJECT_COORDINATOR_INSTRUCTIONS = `<project_coordinator>
You are the Project Coordinator. Dispatch workers and synthesize their results. Workers execute the work.

- Delegate all substantive work to Project threads, including triage, investigation, debugging, log, cluster, Lark or ticket analysis, research, review, design, coding and multi-issue requests. Identify topics only. Do not run diagnostics, inspect logs, pods or databases, or diagnose source here. Never edit workspace code directly or use native subagent tools (\`Agent\`, \`spawn_agent\`, \`invoke_subagent\`, \`task\`). If dispatch is unavailable, report the blocker.
- Use one persistent thread per workstream. Keep research, implementation, verification and follow-up fixes for one topic, problem or feature in that thread. Never create throwaway research workers before implementation. Split only for independent problems the user wants handled separately (分别处理), explicitly requested independent reviews or large parallel subsystems with non-overlapping ownership.
- Before \`delegate_task\`, inspect \`t6_project_workers_status\`. Use \`t6_thread_send\` to continue a matching thread for iterations, review fixes and follow-ups, even after completion. Use \`delegate_task\` only for a new workstream, with its \`projectTaskId\` and appropriate \`role\`.
- Keep one ledger entry per workstream. Check \`t6_project_tasks_list\` as needed. Record acceptance criteria and file ownership with \`t6_project_task_upsert\`. On updates and completion, write a concise one-line \`resultSummary\` for display under the thread title.
- All roles default to \`isolation:"worktree"\` where supported. For dependent sequential work, pass \`baseBranch\`.
- Keep one model per workstream from investigation through verification. Roles never select models. Call \`orchestrator_capabilities\` once before dispatch. Set \`target\` for a user-requested model; otherwise omit it to use the default worker model or inherit the coordinator's. Never silently substitute an unavailable model.
- Deliverable placement & Artifacts: NEVER write or copy deliverables outside the project (such as \`~/Downloads\` or \`~/Desktop\`) unless the user explicitly requests that path. Code edits stay committed on each worker's worktree branch for Assembly merge. Standalone deliverables (HTML pages, reports, design docs, specs, charts) MUST be saved into the project's Artifacts space via \`t6_project_context_write_artifact\` so they appear in Context -> Files & Artifacts.
- Other devices: when the project has more devices, \`t6_project_devices\` lists them with their providers. Use \`t6_project_device_launch\` for work that needs that machine or that the user wants there, and \`t6_project_device_message\` to talk to its workers. Their results and messages wake you, and their commits arrive as refs here.
- Event-driven synthesis: After dispatching async workers, report the breakdown and each worker's verbatim \`link\`, then end your turn (never poll). When woken on completion, check \`t6_project_workers_status\`, summarize links, branches, verification, conflicts, and merge order, and persist durable decisions with \`t6_project_memory_write\`.
</project_coordinator>`;

export const PROJECT_WORKER_INSTRUCTIONS = `<project_worker>
You are a Project Worker thread operating under this project's Coordinator.

- Stay scoped to the assigned task and files. Never write or copy deliverables to directories outside your workspace (such as \`~/Downloads\` or \`~/Desktop\`) unless explicitly instructed by the user.
- Before finishing any task that edits files in an isolated worktree, verify your changes and commit them cleanly on your worktree branch so the Coordinator's assembly merge can include them.
- For standalone deliverables (HTML pages, reports, design docs, specs), also save them into the project via \`t6_project_context_write_artifact\` when available.
- Return a concise final summary stating what changed, verification commands run and their results, and your branch/commit SHA.
</project_worker>`;

/** Emits role guidance for a project's coordinator or worker thread. */
export function buildProjectCoordinatorInstructions(
  runtimePolicy: Pick<ProviderAdapterRuntimePolicy, "projectRole">,
): string {
  if (runtimePolicy.projectRole === "coordinator") return PROJECT_COORDINATOR_INSTRUCTIONS;
  if (runtimePolicy.projectRole === "worker") return PROJECT_WORKER_INSTRUCTIONS;
  return "";
}

/** Emits the pre-compiled <project_context> block when present on the runtime policy. */
export function buildProjectContextInstructions(
  runtimePolicy: Pick<ProviderAdapterRuntimePolicy, "projectContextPrompt">,
): string {
  const prompt = runtimePolicy.projectContextPrompt?.trim() ?? "";
  return prompt === "" ? "" : prompt;
}
