import type { EnvironmentId } from "@t6tools/contracts/baseSchemas";
import type { ServerSettings, UsageLimitSourceConfig } from "@t6tools/contracts/settings";
import { UsageLimitSourceId } from "@t6tools/contracts/usageLimitSourceId";
import { parseUrl } from "@t6tools/shared/url";
import { type M, mSource, msg } from "gt-i18n";

import { type EnvironmentFormChoice } from "./environmentForm.ts";
import { type MatrixRow } from "./environmentMatrix.ts";
import { type ProvidersEnvironment } from "./providersMatrix.ts";
import { type SecretSettingDraft } from "./secretRequest.ts";

type UsageSources = ServerSettings["usageLimitSources"];
export type UsageSourceKind = UsageLimitSourceConfig["kind"];

export const usageSourceKindLabel = (kind: UsageSourceKind, resolve: M = mSource): string =>
  kind === "http"
    ? resolve(msg("HTTP quota source"))
    : kind === "sub2api"
      ? "sub2api"
      : "CLI Proxy";

/** The ID to save a source under: that of the same one, or one no other source uses. */
export function usageSourceId(
  url: string,
  sources: UsageSources,
  kind: UsageSourceKind = "cliproxy",
): UsageLimitSourceId {
  const saved = Object.entries(sources).find(
    ([, source]) => source.kind === kind && source.url === url,
  );
  if (saved) return UsageLimitSourceId.make(saved[0]);
  const slug = (parseUrl(url)?.host ?? url)
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  // Settings merge by ID, so adding a different hub must not replace an existing entry.
  const base = `${kind}-${slug || "source"}`;
  let id = base;
  for (let suffix = 2; id in sources; suffix += 1) {
    id = `${base}-${suffix}`;
  }
  return UsageLimitSourceId.make(id);
}

/** Whether a source can be saved with this address. A hub's is checked when it is first read. */
export function isUsageSourceUrl(kind: UsageSourceKind, url: string): boolean {
  if (kind === "cliproxy") return url !== "";
  if (kind === "sub2api" && url === "auto") return true;
  const endpoint = parseUrl(url);
  return (
    endpoint !== null &&
    /^https?:$/.test(endpoint.protocol) &&
    !endpoint.username &&
    !endpoint.password
  );
}

export interface UsageSourceCell {
  readonly environment: ProvidersEnvironment;
  readonly id: UsageLimitSourceId;
  readonly source: UsageLimitSourceConfig;
}

/** A place quotas are read from, once for every environment that reads it. */
export interface UsageSourceRow extends MatrixRow {
  readonly kind: UsageSourceKind;
  readonly url: string;
  readonly cells: ReadonlyArray<UsageSourceCell>;
}

interface SentUsageSource {
  readonly source: UsageLimitSourceConfig;
  /** Where it replaces one with the same address, so finding it there later proves nothing. */
  readonly replaces: ReadonlyArray<EnvironmentId>;
}

export interface UsageSourceForm {
  readonly kind: UsageSourceKind;
  readonly url: string;
  readonly label: string;
  readonly key: SecretSettingDraft;
  readonly attempted: boolean;
  readonly choice: EnvironmentFormChoice<ProvidersEnvironment, SentUsageSource>;
}

export type UsageSourceProblem = "url" | "key";
