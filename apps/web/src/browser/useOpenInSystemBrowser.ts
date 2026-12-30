import type { EnvironmentId } from "@t6tools/contracts/baseSchemas";
import { isWildcardHost } from "@t6tools/shared/hostClassification";
import { isLoopbackHost } from "@t6tools/shared/preview";
import { msg, useMessages } from "gt-react";

import { readLocalApi } from "~/localApi";

import { resolveDiscoveredServerUrl } from "./browserTargetResolver";

/** The port of an http(s) URL on a loopback or wildcard host; null for any other URL. */
export function loopbackWebPort(url: string): number | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!isLoopbackHost(parsed.hostname) && !isWildcardHost(parsed.hostname)) return null;
    return Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
  } catch {
    return null;
  }
}

/** Opens a URL from an environment's output in the system browser. */
export function useOpenInSystemBrowser(
  environmentId: EnvironmentId | null,
): (url: string) => Promise<void> {
  const m = useMessages();
  return async (url) => {
    const api = readLocalApi();
    if (!api) throw new Error(m(msg("Link opening is unavailable.")));
    await api.shell.openExternal(
      environmentId === null ? url : resolveDiscoveredServerUrl(environmentId, url),
    );
  };
}
