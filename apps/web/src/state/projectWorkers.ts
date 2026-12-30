import { useAtomValue } from "@effect/atom-react";
import { scopedProjectKey } from "@t6tools/client-runtime/environment";
import { selectProjectWorkers } from "@t6tools/client-runtime/state/project-devices";
import type { EnvironmentId, ProjectId } from "@t6tools/contracts/baseSchemas";
import * as Equal from "effect/Equal";
import * as Atom from "effect/reactivity/Atom";

import { environmentProjects } from "./projects";
import { environmentThreadShells } from "./threads";

const projectWorkersAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    const project = get(environmentProjects.projectsAtom).find(
      (candidate) =>
        scopedProjectKey({ environmentId: candidate.environmentId, projectId: candidate.id }) ===
        key,
    );
    return project === undefined
      ? []
      : selectProjectWorkers(project, (environmentId) =>
          get(environmentThreadShells.environmentThreadsAtom(environmentId)),
        );
  }).pipe(Atom.withEquality(Equal.equals), Atom.withLabel(`web-project-workers:${key}`)),
);

/** A project's workers on every device this client is connected to, newest first. */
export function useProjectWorkers(environmentId: EnvironmentId, projectId: ProjectId) {
  return useAtomValue(projectWorkersAtom(scopedProjectKey({ environmentId, projectId })));
}
