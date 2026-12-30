import type { EnvironmentId } from "@t6tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t6tools/contracts/environment";
import { isAtomCommandInterrupted, squashAtomCommandFailure } from "./state/runtime.ts";
import type { AtomCommandResult } from "./state/runtime.ts";
import { errorDisplayMessage } from "./errors/index.ts";
import { msg, type M, type Msg } from "gt-i18n";

/**
 * Settings that list one thing per row (an MCP server, a provider account) and its state on every
 * environment. Nothing here knows what the rows are.
 */
export interface MatrixEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machine: EnvironmentMachineKind;
  readonly online: boolean;
}

export type MatrixState =
  /** `text` replaces the usual word for it. */
  | { readonly kind: "on" | "off" | "none"; readonly text?: string | Msg }
  | { readonly kind: "offline" | "sign-in" }
  /** When a client last connected; `now` while it is. */
  | { readonly kind: "time"; readonly text: string | Msg; readonly now: boolean }
  /** Asks for access there. */
  | { readonly kind: "waiting" }
  /** Not read yet, or the read failed. Never shown as "Not added". */
  | { readonly kind: "unknown"; readonly failed: boolean }
  /** `text` says what failed, when more is known than that it failed to start. */
  | { readonly kind: "failed"; readonly text?: string | Msg }
  /** Only in these agents' own configs. */
  | {
      readonly kind: "found";
      readonly agents: ReadonlyArray<{ readonly driver: string; readonly label: string }>;
    };

export interface MatrixRow {
  readonly key: string;
  readonly name: string;
  /** A second line that tells it from a row with the same name, such as its project. */
  readonly detail?: string | undefined;
  readonly detailTone?: "warning";
  /** Replaces a plain row's trailing text; null for none. */
  readonly count?: string | Msg | null;
  /** The name and second line for the grid, whose first column is narrow, when they differ. */
  readonly grid?: { readonly name: string; readonly detail: string } | undefined;
  readonly states: ReadonlyMap<EnvironmentId, MatrixState>;
  /** The environments that have it, on or off. */
  readonly added: ReadonlySet<EnvironmentId>;
}

export const needsAttention = (state: MatrixState) =>
  state.kind === "failed" || state.kind === "sign-in" || state.kind === "waiting";

/** What a write to several environments left behind. */
export interface EnvironmentWriteOutcome<Environment extends MatrixEnvironment> {
  readonly saved: ReadonlyArray<Environment>;
  readonly failed: ReadonlyArray<{
    readonly environment: Environment;
    /** Absent for a write that was refused or interrupted. */
    readonly error?: unknown;
    readonly reason: (resolve: M) => string;
    /** Nothing was sent. */
    readonly refused?: true;
  }>;
}

/** A write that a check stopped before anything was sent. */
export interface RefusedWrite {
  readonly refused: string | Msg;
}

/** One write per environment, all at once; one that fails doesn't stop the others. */
export async function writeToEnvironments<Environment extends MatrixEnvironment>(
  environments: ReadonlyArray<Environment>,
  write: (environment: Environment) => Promise<AtomCommandResult<unknown, unknown> | RefusedWrite>,
): Promise<EnvironmentWriteOutcome<Environment>> {
  const results = await Promise.all(
    environments.map(async (environment) => ({ environment, result: await write(environment) })),
  );
  const saved: Environment[] = [];
  const failed: Array<EnvironmentWriteOutcome<Environment>["failed"][number]> = [];
  for (const { environment, result } of results) {
    if ("refused" in result) {
      failed.push({
        environment,
        reason: (resolve) => resolve(result.refused),
        refused: true,
      });
    } else if (result._tag === "Success") {
      saved.push(environment);
    } else {
      // An interrupted write may not have landed, so it isn't reported as saved.
      const interrupted = isAtomCommandInterrupted(result);
      const error = interrupted ? null : squashAtomCommandFailure(result);
      failed.push({
        environment,
        ...(interrupted ? {} : { error }),
        reason: (resolve) =>
          interrupted
            ? resolve(msg("The connection dropped before this finished."))
            : (errorDisplayMessage(error, resolve) ??
              resolve(msg("The environment request failed."))),
      });
    }
  }
  return { saved, failed };
}
