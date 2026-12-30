import { resolveHomeProject } from "@t6tools/client-runtime/state/project-devices";
import { formatDeviceGroupKey } from "@t6tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t6tools/client-runtime/state/models";
import { squashAtomCommandFailure } from "@t6tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t6tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t6tools/contracts/baseSchemas";
import type { DeviceConnectionStatus } from "@t6tools/contracts/projectDevice";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import { useProjects } from "../../state/entities";
import { useEnvironmentLabel } from "../../state/environments";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { textDirection } from "../../textDirection";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";

const STATUS_LABELS: Record<DeviceConnectionStatus, string> = {
  connected: msg("Connected"),
  connecting: msg("Connecting"),
  unlinked: msg("Not connected"),
  outdated: msg("Needs a Workmoor update"),
};

const STATUS_VARIANTS = {
  connected: "success",
  connecting: "warning",
  unlinked: "outline",
  outdated: "error",
} as const;

/** The machines one project works on. The coordinator stays on the first one. */
export function ProjectDevicesSettings({ project }: { readonly project: EnvironmentProject }) {
  const projects = useProjects();
  const home = resolveHomeProject(project, projects);
  const gt = useGT();
  return (
    <SettingsSection
      id="project-devices"
      title={gt`Devices`}
      description={gt`Machines this project works on. The coordinator can start workers on each one, exchange messages with them, and bring their commits back.`}
    >
      {home.deviceHome == null ? (
        <HomeDevices key={`${home.environmentId}:${home.id}`} home={home} projects={projects} />
      ) : (
        <LinkedCopy project={home} homeLabel={home.deviceHome.label} />
      )}
    </SettingsSection>
  );
}

/** Changing devices changes the group's key. This one keeps finding the project throughout. */
function useStayOnProject(project: EnvironmentProject) {
  const { selectScope } = useSettingsScope();
  return () =>
    selectScope({
      project: formatDeviceGroupKey({
        environmentId: project.environmentId,
        projectId: project.id,
      }),
      machine: undefined,
      checkout: undefined,
    });
}

function reportFailure(title: string, result: Parameters<typeof squashAtomCommandFailure>[0]) {
  const error = squashAtomCommandFailure(result);
  toastManager.add({
    type: "error",
    title,
    description: error instanceof Error ? error.message : String(error),
  });
}

function LinkedCopy(props: { readonly project: EnvironmentProject; readonly homeLabel: string }) {
  const { homeLabel, project } = props;
  const gt = useGT();
  const canEdit = useEnvironmentScope(project.environmentId, AuthOrchestrationOperateScope);
  const setHome = useAtomCommand(projectEnvironment.devicesSetHome, { reportFailure: false });
  const stayOnProject = useStayOnProject(project);
  const [leaving, setLeaving] = useState(false);

  const leave = async () => {
    stayOnProject();
    setLeaving(true);
    const result = await setHome({
      environmentId: project.environmentId,
      input: { projectId: project.id, home: null },
    });
    setLeaving(false);
    if (result._tag === "Failure") reportFailure(gt`Could not leave the project`, result);
  };

  return (
    <SettingsRow
      title={gt`Part of a project on ${{ homeLabel }}`}
      description={gt`Its coordinator is on that machine, which is not open here. Manage the devices there.`}
      control={
        <Button
          size="sm"
          variant="outline"
          disabled={!canEdit || leaving}
          onClick={() => void leave()}
        >
          <T context="verb, takes this project out of a shared one">Leave</T>
        </Button>
      }
    />
  );
}

function HomeDevices(props: {
  readonly home: EnvironmentProject;
  readonly projects: ReadonlyArray<EnvironmentProject>;
}) {
  const { home, projects } = props;
  const gt = useGT();
  const m = useMessages();
  const homeLabel = useEnvironmentLabel(home.environmentId);
  const canEdit = useEnvironmentScope(home.environmentId, AuthOrchestrationOperateScope);
  const query = useEnvironmentQuery(
    projectEnvironment.devicesRead({
      environmentId: home.environmentId,
      input: { projectId: home.id },
    }),
  );
  const addDevice = useAtomCommand(projectEnvironment.devicesAdd, { reportFailure: false });
  const removeDevice = useAtomCommand(projectEnvironment.devicesRemove, { reportFailure: false });
  const stayOnProject = useStayOnProject(home);
  const [busy, setBusy] = useState(false);
  const [deviceDraft, setDeviceDraft] = useState<EnvironmentId | null>(null);
  const [projectDraft, setProjectDraft] = useState<ProjectId | null>(null);

  const available = query.data?.available ?? [];
  const device = available.find((entry) => entry.environmentId === deviceDraft) ?? null;
  const candidates =
    device === null
      ? []
      : projects.filter(
          (project) =>
            project.environmentId === device.environmentId &&
            project.isScratch !== true &&
            project.archivedAt == null &&
            project.deviceHome == null &&
            !project.devices?.length,
        );
  const sameRepository = candidates.find(
    (project) =>
      home.repositoryIdentity != null &&
      project.repositoryIdentity?.canonicalKey === home.repositoryIdentity.canonicalKey,
  );
  const chosen =
    candidates.find((project) => project.id === projectDraft) ?? sameRepository ?? null;

  const add = async () => {
    if (device === null || chosen === null) return;
    stayOnProject();
    setBusy(true);
    const result = await addDevice({
      environmentId: home.environmentId,
      input: {
        projectId: home.id,
        environmentId: device.environmentId,
        deviceProjectId: chosen.id,
      },
    });
    setBusy(false);
    query.refresh();
    if (result._tag === "Failure") {
      reportFailure(gt`Could not add the device`, result);
      return;
    }
    setDeviceDraft(null);
    setProjectDraft(null);
  };

  const remove = async (environmentId: EnvironmentId) => {
    stayOnProject();
    setBusy(true);
    const result = await removeDevice({
      environmentId: home.environmentId,
      input: { projectId: home.id, environmentId },
    });
    setBusy(false);
    query.refresh();
    if (result._tag === "Failure") reportFailure(gt`Could not remove the device`, result);
  };

  const devices = query.data?.devices ?? [];

  return (
    <>
      <SettingsRow
        title={<span dir={textDirection(homeLabel ?? "")}>{homeLabel ?? home.environmentId}</span>}
        description={
          <span dir="ltr" className="break-all">
            {home.workspaceRoot}
          </span>
        }
        control={
          <Badge size="sm" variant="info">
            <T>Coordinator</T>
          </Badge>
        }
      />
      {devices.map((entry) => (
        <SettingsRow
          key={entry.environmentId}
          title={<span dir={textDirection(entry.label)}>{entry.label}</span>}
          description={
            entry.workspaceRoot === null ? null : (
              <span dir="ltr" className="break-all">
                {entry.workspaceRoot}
              </span>
            )
          }
          control={
            <div className="flex items-center gap-2">
              <Badge size="sm" variant={STATUS_VARIANTS[entry.status]}>
                {m(STATUS_LABELS[entry.status])}
              </Badge>
              <Button
                size="sm"
                variant="outline"
                disabled={!canEdit || busy}
                onClick={() => void remove(entry.environmentId)}
              >
                <T>Remove</T>
              </Button>
            </div>
          }
        />
      ))}
      {query.error === null ? null : (
        <SettingsRow title={gt`Devices could not be read`} description={query.error} />
      )}
      <SettingsRow
        title={gt`Add device`}
        description={
          query.data === null ? null : available.length === 0 ? (
            <T>
              No other machine is connected. Add one over SSH in Settings → Environments, in the
              desktop app.
            </T>
          ) : device !== null && candidates.length === 0 ? (
            <T>
              <Var>{device.label}</Var> has no project to use. Add this project's folder there
              first, with Add project.
            </T>
          ) : (
            <T>Choose a machine and the project on it that holds the same code.</T>
          )
        }
        control={
          available.length === 0 ? null : (
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Select
                disabled={!canEdit || busy}
                value={device?.environmentId ?? ""}
                items={available.map((entry) => ({
                  value: entry.environmentId,
                  label: entry.label,
                }))}
                onValueChange={(value) => {
                  setDeviceDraft(
                    available.find((entry) => entry.environmentId === value)?.environmentId ?? null,
                  );
                  setProjectDraft(null);
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`Machine`}>
                  <SelectValue placeholder={gt`Machine`} />
                </SelectTrigger>
                <SelectPopup>
                  {available.map((entry) => (
                    <SelectItem key={entry.environmentId} value={entry.environmentId}>
                      {entry.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              {candidates.length === 0 ? null : (
                <Select
                  disabled={!canEdit || busy}
                  value={chosen?.id ?? ""}
                  items={candidates.map((project) => ({ value: project.id, label: project.title }))}
                  onValueChange={(value) =>
                    setProjectDraft(candidates.find((project) => project.id === value)?.id ?? null)
                  }
                >
                  <SelectTrigger size="sm" aria-label={gt`Project on that machine`}>
                    <SelectValue placeholder={gt`Project`} />
                  </SelectTrigger>
                  <SelectPopup>
                    {candidates.map((project) => (
                      <SelectItem key={project.id} value={project.id}>
                        {project.title}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              )}
              <Button
                size="sm"
                disabled={!canEdit || busy || chosen === null}
                onClick={() => void add()}
              >
                <T>Add</T>
              </Button>
            </div>
          )
        }
      />
    </>
  );
}
