import { AuthOrchestrationOperateScope } from "@t6tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@t6tools/contracts/baseSchemas";
import { scopeThreadRef } from "@t6tools/client-runtime/environment";
import { squashAtomCommandFailure } from "@t6tools/client-runtime/state/runtime";
import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useEffect, useState } from "react";

import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import {
  useAllEnvironmentShellsBootstrapped,
  useProjects,
  useQuietThreadShell,
} from "../state/entities";
import { projectEnvironment } from "../state/projects";
import { useEnvironmentScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { buildThreadRouteParams } from "../threadRoutes";
import { Button } from "../components/ui/button";
import { Spinner } from "../components/ui/spinner";

function ProjectCoordinatorWorkspaceRoute() {
  const { environmentId: rawEnvironmentId, projectId: rawProjectId } = Route.useParams();
  const search = Route.useSearch();
  const environmentId = EnvironmentId.make(rawEnvironmentId);
  const projectId = ProjectId.make(rawProjectId);
  const gt = useGT();
  const navigate = useNavigate();
  const projects = useProjects();
  const bootstrapped = useAllEnvironmentShellsBootstrapped();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const ensureCoordinator = useAtomCommand(projectEnvironment.ensureCoordinator, {
    reportFailure: false,
  });
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const matchedProject =
    projects.find(
      (project) => project.environmentId === environmentId && project.id === projectId,
    ) ?? null;
  const existingCoordinatorRef =
    matchedProject?.coordinatorThreadId != null
      ? scopeThreadRef(matchedProject.environmentId, matchedProject.coordinatorThreadId)
      : null;
  const existingCoordinatorShell = useQuietThreadShell(existingCoordinatorRef);

  // oxlint-disable-next-line t6code/no-unreasoned-state-sync -- opens existing active coordinator directly (including for read-only viewers) or ensures one after bootstrap when permitted
  useEffect(() => {
    if (!matchedProject) return;
    const openCoordinator = (coordinatorThreadId: ThreadId) => {
      const coordinatorRef = scopeThreadRef(matchedProject.environmentId, coordinatorThreadId);
      const panelState = useRightPanelStore.getState();
      if (search.workerThreadId) {
        panelState.openThread(
          coordinatorRef,
          ThreadId.make(search.workerThreadId),
          matchedProject.environmentId,
        );
      } else {
        const existing = selectThreadRightPanelState(panelState.byThreadKey, coordinatorRef);
        if (existing.surfaces.length === 0) {
          panelState.open(coordinatorRef, "project-threads");
        }
      }
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(coordinatorRef),
        replace: true,
      });
    };

    if (
      existingCoordinatorRef !== null &&
      existingCoordinatorShell !== null &&
      existingCoordinatorShell.deletedAt === null &&
      existingCoordinatorShell.archivedAt === null
    ) {
      openCoordinator(existingCoordinatorRef.threadId);
      return;
    }

    // Wait for initial shell bootstrap before deciding whether a new coordinator must be created.
    if (!bootstrapped) return;
    if (!canOperate) return;

    let cancelled = false;
    void (async () => {
      const result = await ensureCoordinator({
        environmentId: matchedProject.environmentId,
        input: { projectId: matchedProject.id },
      });
      if (cancelled) return;
      if (result._tag === "Success") {
        openCoordinator(result.value.coordinatorThreadId);
      } else {
        const error = squashAtomCommandFailure(result);
        setErrorMessage(
          error instanceof Error ? error.message : gt`Could not open project workspace.`,
        );
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    bootstrapped,
    canOperate,
    ensureCoordinator,
    existingCoordinatorRef,
    existingCoordinatorShell,
    gt,
    matchedProject,
    navigate,
    search.workerThreadId,
  ]);

  if (matchedProject === null && bootstrapped) {
    return (
      <div className="flex h-dvh flex-col items-center justify-center gap-3 p-6 text-center">
        <p className="text-sm font-medium text-foreground">
          <T>Project not found</T>
        </p>
        <p className="max-w-md text-xs text-muted-foreground">
          <T>This project is no longer available in this environment.</T>
        </p>
        <Button
          size="sm"
          variant="outline"
          onClick={() => void navigate({ to: "/", replace: true })}
        >
          <T>Back to home</T>
        </Button>
      </div>
    );
  }

  if (
    matchedProject !== null &&
    bootstrapped &&
    !canOperate &&
    (existingCoordinatorShell === null ||
      existingCoordinatorShell.deletedAt !== null ||
      existingCoordinatorShell.archivedAt !== null)
  ) {
    return (
      <div className="flex h-dvh flex-col items-center justify-center gap-3 p-6 text-center">
        <p className="text-sm font-medium text-foreground">
          <T>Read-only access</T>
        </p>
        <p className="max-w-md text-xs text-muted-foreground">
          <T>
            This project does not have an active coordinator session yet, and your account has
            read-only access.
          </T>
        </p>
        <Button
          size="sm"
          variant="outline"
          onClick={() => void navigate({ to: "/", replace: true })}
        >
          <T>Back to home</T>
        </Button>
      </div>
    );
  }

  if (errorMessage !== null) {
    return (
      <div className="flex h-dvh flex-col items-center justify-center gap-3 p-6 text-center">
        <p className="text-sm font-medium text-foreground">
          <T>Could not open project workspace</T>
        </p>
        <p className="max-w-md text-xs text-muted-foreground">{errorMessage}</p>
        <Button
          size="sm"
          variant="outline"
          onClick={() =>
            void navigate({
              to: "/settings/projects",
              search: { project: projectId, machine: undefined },
              replace: true,
            })
          }
        >
          <T>Open project settings</T>
        </Button>
      </div>
    );
  }

  return (
    <div className="flex h-dvh items-center justify-center gap-2 text-xs text-muted-foreground">
      <Spinner size="sm" />
      <T>Opening project workspace...</T>
    </div>
  );
}

export const Route = createFileRoute("/project/$environmentId/$projectId")({
  validateSearch: (search: Record<string, unknown>): { readonly workerThreadId?: string } =>
    typeof search.workerThreadId === "string" && search.workerThreadId.trim().length > 0
      ? { workerThreadId: search.workerThreadId }
      : {},
  beforeLoad: async ({ context }) => {
    if (context.authGateState.status !== "authenticated") {
      throw redirect({ to: "/pair", replace: true });
    }
  },
  component: ProjectCoordinatorWorkspaceRoute,
});
