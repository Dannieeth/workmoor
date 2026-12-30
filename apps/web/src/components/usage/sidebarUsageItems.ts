import { ProviderDriverKind } from "@t6tools/contracts/providerInstance";
import type {
  ServerProviderUsageWindow,
  Sub2ApiUsageSummary,
} from "@t6tools/contracts/providerUsageLimits";
import {
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectSub2ApiSources,
  remainingPercent,
  type LimitAccount,
  type LimitPresentations,
} from "@t6tools/shared/usageLimits";
import { providerClients } from "../settings/providerDriverMeta";
import { barColor } from "./UsageLimits";

export type SidebarUsageItem =
  | {
      readonly key: string;
      readonly kind: "accountWindow";
      readonly accountKey: string;
      readonly accountLabel: string;
      readonly driver: ProviderDriverKind;
      readonly providerLabel: string;
      readonly shortLabel: string;
      readonly color: string;
      readonly remainingPercent: number;
      readonly window: ServerProviderUsageWindow;
    }
  | {
      readonly key: string;
      readonly kind: "sub2api";
      readonly driver: ProviderDriverKind;
      readonly providerLabel: string;
      readonly color: string;
      readonly summary: Sub2ApiUsageSummary;
    }
  | {
      readonly key: string;
      readonly kind: "quotaWindow";
      readonly sourceLabel: string;
      readonly accountLabel: string;
      readonly shortLabel: string;
      readonly remainingPercent: number;
      readonly window: Pick<
        ServerProviderUsageWindow,
        "id" | "kind" | "label" | "usedPercent" | "resetsAt"
      >;
    };

export const accountWindowPinKey = (accountKey: string, windowId: string) =>
  `account:${accountKey}:${windowId}`;

export const sub2apiPinKey = (sourceKey: string) => `sub2api:${sourceKey}`;

export const quotaWindowPinKey = (sourceKey: string, accountId: string, windowId: string) =>
  `quota:${sourceKey}:${accountId}:${windowId}`;

function compactWindowLabel(window: {
  readonly id: string;
  readonly kind: ServerProviderUsageWindow["kind"];
  readonly label: string;
}): string {
  if (window.id === "five_hour" || window.id === "rl_5h") return "5h";
  if (window.id === "seven_day" || window.id === "rl_7d") return "7d";
  if (window.kind === "session") return "5h";
  if (window.kind === "weekly") return "7d";
  if (window.kind === "monthly") return "30d";
  return window.label;
}

export function formatAccountLabel(account: LimitAccount): string {
  return (
    account.displayName ??
    account.email ??
    providerClients.get(account.driver)?.label ??
    String(account.driver)
  );
}

/**
 * Filter an account's windows for display. When `weeklyOnly` is enabled, keep only weekly
 * windows (falling back to all windows only if the account exposes no weekly window at all).
 */
export function filterAccountWindows(
  windows: readonly ServerProviderUsageWindow[],
  weeklyOnly: boolean,
): readonly ServerProviderUsageWindow[] {
  if (!weeklyOnly) return windows;
  const weekly = windows.filter((window) => window.kind === "weekly");
  return weekly.length > 0 ? weekly : windows;
}

/** Picks the primary summary window for one account in the compact sidebar footer. */
function pickDefaultSidebarWindow(
  windows: readonly ServerProviderUsageWindow[],
  weeklyOnly: boolean,
): ServerProviderUsageWindow | undefined {
  const candidates = filterAccountWindows(windows, weeklyOnly);
  if (candidates.length === 0) return undefined;
  if (weeklyOnly) {
    return (
      candidates.find((window) => window.id === "seven_day" || window.id === "rl_7d") ??
      candidates.find((window) => window.kind === "weekly" && !window.id.includes("fable")) ??
      candidates[0]
    );
  }
  return (
    candidates.find((window) => window.id === "seven_day" || window.id === "rl_7d") ??
    candidates.find((window) => window.kind === "weekly") ??
    candidates[0]
  );
}

export interface SidebarUsageCatalog {
  readonly accounts: readonly LimitAccount[];
  readonly sub2apiSources: ReturnType<typeof collectSub2ApiSources>;
  readonly quotaSources: ReturnType<typeof collectHttpQuotaSources>;
  readonly allItems: readonly SidebarUsageItem[];
}

export function buildSidebarUsageCatalog(
  presentations: LimitPresentations,
  _now: number,
  options?: { readonly weeklyOnly?: boolean },
): SidebarUsageCatalog {
  const weeklyOnly = options?.weeklyOnly ?? false;
  const accounts = collectLimitAccounts(presentations).filter(
    (account) => !account.limits.unavailable && account.limits.windows.length > 0,
  );
  const sub2apiSources = collectSub2ApiSources(presentations);
  const quotaSources = collectHttpQuotaSources(presentations);
  const allItems: SidebarUsageItem[] = [];

  for (const account of accounts) {
    const providerLabel = providerClients.get(account.driver)?.label ?? String(account.driver);
    const accountLabel = formatAccountLabel(account);
    const color = barColor(account.driver);
    const windows = filterAccountWindows(account.limits.windows, weeklyOnly);
    for (const window of windows) {
      allItems.push({
        key: accountWindowPinKey(account.key, window.id),
        kind: "accountWindow",
        accountKey: account.key,
        accountLabel,
        driver: account.driver,
        providerLabel,
        shortLabel: compactWindowLabel(window),
        color,
        remainingPercent: remainingPercent(window),
        window,
      });
    }
  }

  for (const source of sub2apiSources) {
    if (!source.sub2apiSummary) continue;
    allItems.push({
      key: sub2apiPinKey(source.key),
      kind: "sub2api",
      driver: ProviderDriverKind.make("claudeAgent"),
      providerLabel: source.label,
      color: "#d97757",
      summary: source.sub2apiSummary,
    });
  }

  for (const source of quotaSources) {
    for (const account of source.quotaAccounts ?? []) {
      for (const window of account.windows) {
        allItems.push({
          key: quotaWindowPinKey(source.key, account.id, window.id),
          kind: "quotaWindow",
          sourceLabel: source.label,
          accountLabel: account.label,
          shortLabel: compactWindowLabel(window),
          remainingPercent: remainingPercent(window),
          window,
        });
      }
    }
  }

  return { accounts, sub2apiSources, quotaSources, allItems };
}

const DEFAULT_MAX_SIDEBAR_ROWS = 6;

/**
 * Show explicitly pinned rows when any match live data; otherwise pick one primary window
 * (preferring weekly 7d) per individual connected account — never pooling distinct accounts
 * together — plus sub2api spend summary when present.
 */
export function selectSidebarUsageItems(
  catalog: SidebarUsageCatalog,
  pinnedKeys: readonly string[],
  options?: { readonly weeklyOnly?: boolean },
): readonly SidebarUsageItem[] {
  const weeklyOnly = options?.weeklyOnly ?? false;
  if (pinnedKeys.length > 0) {
    const byKey = new Map(catalog.allItems.map((item) => [item.key, item] as const));
    const pinned = pinnedKeys
      .map((key) => byKey.get(key))
      .filter((item): item is SidebarUsageItem => item !== undefined);
    if (pinned.length > 0) return pinned;
  }

  const picked: SidebarUsageItem[] = [];
  const byKey = new Map(catalog.allItems.map((item) => [item.key, item] as const));

  for (const account of catalog.accounts) {
    const chosen = pickDefaultSidebarWindow(account.limits.windows, weeklyOnly);
    if (!chosen) continue;
    const item = byKey.get(accountWindowPinKey(account.key, chosen.id));
    if (item) {
      picked.push(item);
      if (picked.length >= DEFAULT_MAX_SIDEBAR_ROWS) return picked;
    }
  }

  for (const item of catalog.allItems) {
    if (item.kind === "accountWindow") continue;
    picked.push(item);
    if (picked.length >= DEFAULT_MAX_SIDEBAR_ROWS) break;
  }

  return picked;
}
