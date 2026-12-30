import type { EnvironmentId } from "@t6tools/contracts/baseSchemas";
import {
  T6_PROJECT_FILE_NAME,
  type T6ProjectFile,
  type T6ProjectFileScript,
} from "@t6tools/contracts/t6ProjectFile";
import { parseT6ProjectFile } from "@t6tools/shared/t6ProjectFile";

import { useProjectFileQuery } from "~/components/files/projectFilesQueryState";

const NO_SCRIPTS: ReadonlyArray<T6ProjectFileScript> = [];

export interface T6ProjectFileState {
  status: "loading" | "missing" | "invalid" | "valid";
  file: T6ProjectFile | null;
  scripts: ReadonlyArray<T6ProjectFileScript>;
  refresh: () => void;
}

export function useT6ProjectFileState(
  environmentId: EnvironmentId,
  cwd: string | null,
): T6ProjectFileState {
  const query = useProjectFileQuery(environmentId, cwd ?? "", T6_PROJECT_FILE_NAME, cwd !== null);
  const contents = query.data && !query.data.truncated ? query.data.contents : null;
  const isPending = query.isPending;
  const refresh = query.refresh;
  if (contents === null) {
    return {
      status: isPending ? "loading" : "missing",
      file: null,
      scripts: NO_SCRIPTS,
      refresh,
    } as const;
  }
  const file = parseT6ProjectFile(contents);
  if (file === null) {
    return { status: "invalid", file: null, scripts: NO_SCRIPTS, refresh } as const;
  }
  return { status: "valid", file, scripts: file.scripts ?? NO_SCRIPTS, refresh } as const;
}
