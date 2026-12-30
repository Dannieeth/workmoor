import type { ModelSelection } from "@t6tools/contracts/modelSelection";
import {
  DEFAULT_PROJECT_MAX_CONCURRENT_WORKERS,
  type ProjectWorktreePolicy,
} from "@t6tools/contracts/project";
import type { EnvironmentProject } from "@t6tools/client-runtime/state/models";
import { squashAtomCommandFailure } from "@t6tools/client-runtime/state/runtime";
import { useGT } from "gt-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { ModelSelectionControl } from "./ModelSelectionControl";
import { useEnvironmentProvidersIgnoringCheckedAt } from "../../state/environments";
import { projectEnvironment } from "../../state/projects";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { ProjectProviderCapabilitiesCard } from "../project/ProjectProviderCapabilitiesCard";
import { SettingsRow, SettingsSection } from "./settingsLayout";

export function ProjectCoordinatorSettings(props: {
  readonly project: EnvironmentProject;
  readonly disabled: boolean;
}) {
  const { project, disabled } = props;
  const gt = useGT();
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const providers = providersByEnvironment.get(project.environmentId) ?? EMPTY_SERVER_PROVIDERS;
  const updateProject = useAtomCommand(projectEnvironment.update, { reportFailure: false });
  const [saving, setSaving] = useState(false);

  const policy: ProjectWorktreePolicy = project.worktreePolicy ?? {
    workerDefaultIsolation: "worktree",
    includePatterns: [],
    maxConcurrentWorkers: DEFAULT_PROJECT_MAX_CONCURRENT_WORKERS,
  };
  const [includeDraft, setIncludeDraft] = useState<string | null>(null);
  const [concurrencyDraft, setConcurrencyDraft] = useState<string | null>(null);

  const settings = useEnvironmentSettings(project.environmentId);
  const entries = providerInstanceEntriesFor(providers, settings, project.id);

  const modelControl = (
    title: string,
    placeholder: string,
    selection: ModelSelection | null | undefined,
    save: (value: ModelSelection | null) => void,
  ) => (
    <ModelSelectionControl
      environmentId={project.environmentId}
      settings={settings}
      providers={providers}
      instanceEntries={entries}
      disabled={disabled || saving}
      triggerAriaLabel={title}
      placeholder={placeholder}
      selection={selection ?? null}
      onChange={save}
      onClear={() => save(null)}
    />
  );

  const saveUpdate = async (
    patch: Parameters<typeof updateProject>[0]["input"],
    successTitle: string,
  ) => {
    setSaving(true);
    const result = await updateProject({
      environmentId: project.environmentId,
      input: patch,
    });
    setSaving(false);
    if (result._tag === "Success") {
      toastManager.add({ type: "success", title: successTitle });
    } else {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not update project coordinator settings`,
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleSaveWorktreePolicy = () => {
    const rawPatterns = includeDraft ?? policy.includePatterns.join(", ");
    const includePatterns = rawPatterns
      .split(/[\n,]+/)
      .map((item) => item.trim())
      .filter((item) => item !== "");
    const parsedMax = Number.parseInt(concurrencyDraft ?? String(policy.maxConcurrentWorkers), 10);
    const maxConcurrentWorkers = Number.isFinite(parsedMax)
      ? Math.min(10, Math.max(1, parsedMax))
      : policy.maxConcurrentWorkers;
    void saveUpdate(
      {
        projectId: project.id,
        worktreePolicy: {
          ...policy,
          includePatterns,
          maxConcurrentWorkers,
        },
      },
      gt`Worktree policy saved`,
    );
    setIncludeDraft(null);
    setConcurrencyDraft(null);
  };

  return (
    <SettingsSection title={gt`Project coordinator & workers`}>
      <SettingsRow
        title={gt`Coordinator model`}
        description={gt`Model used by this project's main coordinator thread.`}
        control={modelControl(
          gt`Coordinator model`,
          gt`Inherit project default`,
          project.coordinatorModelSelection,
          (value) =>
            void saveUpdate(
              { projectId: project.id, coordinatorModelSelection: value },
              gt`Coordinator model updated`,
            ),
        )}
      />

      <SettingsRow
        title={gt`Default worker model`}
        description={gt`New workers use the coordinator’s model unless you choose another model here or request one for a task.`}
        control={modelControl(
          gt`Default worker model`,
          gt`Same as coordinator`,
          project.workerDefaultModelSelection,
          (value) =>
            void saveUpdate(
              { projectId: project.id, workerDefaultModelSelection: value },
              gt`Default worker model updated`,
            ),
        )}
      />

      <SettingsRow
        title={gt`Default worker isolation`}
        description={gt`Default checkout mode for coordinator worker threads (all roles default to isolated worktrees unless explicitly shared).`}
        control={
          <Select
            disabled={disabled || saving}
            value={policy.workerDefaultIsolation}
            onValueChange={(value) => {
              if (value !== "worktree" && value !== "shared") return;
              void saveUpdate(
                {
                  projectId: project.id,
                  worktreePolicy: { ...policy, workerDefaultIsolation: value },
                },
                gt`Worktree isolation updated`,
              );
            }}
          >
            <SelectTrigger size="sm">
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="worktree">{gt`Isolated worktree (recommended)`}</SelectItem>
              <SelectItem value="shared">{gt`Shared checkout`}</SelectItem>
            </SelectPopup>
          </Select>
        }
      />

      <SettingsRow
        title={gt`Max concurrent workers`}
        description={gt`Upper bound on simultaneously running worker threads for this project (1 to 10).`}
        control={
          <div className="flex items-center gap-2">
            <Input
              size="sm"
              type="number"
              min={1}
              max={10}
              disabled={disabled || saving}
              value={concurrencyDraft ?? String(policy.maxConcurrentWorkers)}
              onChange={(event) => setConcurrencyDraft(event.target.value)}
            />
            {concurrencyDraft !== null ? (
              <Button size="xs" disabled={saving} onClick={handleSaveWorktreePolicy}>
                {gt`Save`}
              </Button>
            ) : null}
          </div>
        }
      />

      <SettingsRow
        title={gt`Worktree include files`}
        description={gt`Comma-separated repo-relative globs of gitignored files (such as .env.local) copied into every new worker worktree.`}
        control={
          <div className="flex items-center gap-2">
            <Input
              size="sm"
              disabled={disabled || saving}
              placeholder={gt`.env.local, .dev.vars`}
              value={includeDraft ?? policy.includePatterns.join(", ")}
              onChange={(event) => setIncludeDraft(event.target.value)}
            />
            {includeDraft !== null ? (
              <Button size="xs" disabled={saving} onClick={handleSaveWorktreePolicy}>
                {gt`Save`}
              </Button>
            ) : null}
          </div>
        }
      />
      <SettingsRow
        title={gt`Require enforced tool gating`}
        description={gt`When enabled, coordinator dispatch refuses providers without enforced Layer-2 tool gating (such as Antigravity or generic ACP) instead of silently downgrading.`}
        control={
          <Switch
            checked={policy.requireEnforcedToolGating === true}
            disabled={disabled || saving}
            onCheckedChange={(checked) =>
              void saveUpdate(
                {
                  projectId: project.id,
                  worktreePolicy: { ...policy, requireEnforcedToolGating: checked },
                },
                gt`Tool gating policy updated`,
              )
            }
          />
        }
      />

      <ProjectProviderCapabilitiesCard />
    </SettingsSection>
  );
}
