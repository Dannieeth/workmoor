import { useAtomValue } from "@effect/atom-react";
import { formatUsd } from "@t6tools/shared/usageFormat";
import { usageLimitDisplayPercent } from "@t6tools/shared/usageLimits";
import { useLocation } from "@tanstack/react-router";
import { GaugeIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import { memo, useState } from "react";

import { useHiddenNavigationEntries } from "../../hooks/useHiddenNavigationEntries";
import { useClientSettings } from "../../hooks/useSettings";
import { environmentPresentations } from "../../state/presentation";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { QuickUsageDialog } from "../usage/QuickUsageDialog";
import {
  buildSidebarUsageCatalog,
  selectSidebarUsageItems,
  type SidebarUsageItem,
} from "../usage/sidebarUsageItems";
import { isSidebarUtilityPage } from "./mainAppLocation";

function SidebarUsageRow({
  item,
  showUsed,
}: {
  readonly item: SidebarUsageItem;
  readonly showUsed: boolean;
}) {
  if (item.kind === "accountWindow") {
    const displayed = usageLimitDisplayPercent(item.remainingPercent, showUsed);
    const fill = showUsed ? item.window.usedPercent : item.remainingPercent;
    return (
      <div className="flex items-center gap-1.5 text-xs">
        <ProviderInstanceIcon
          driverKind={item.driver}
          displayName={item.accountLabel}
          indicatorBackground="var(--sidebar)"
          className="size-3.5 shrink-0"
          iconClassName="size-3.5 text-sidebar-foreground/80"
        />
        <span className="w-16 shrink-0 truncate text-3xs font-medium text-sidebar-foreground/90">
          {item.accountLabel}
        </span>
        <span className="w-5 shrink-0 text-3xs text-muted-foreground">{item.shortLabel}</span>
        <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-muted">
          <div
            className="h-full rounded-full"
            style={{
              width: `${Math.max(0, Math.min(100, fill))}%`,
              backgroundColor: item.color,
            }}
          />
        </div>
        <span className="w-8 shrink-0 text-right text-3xs font-medium text-sidebar-foreground tabular-nums">
          {displayed}%
        </span>
      </div>
    );
  }

  if (item.kind === "sub2api") {
    const todayCost = item.summary.today?.actualCostUsd;
    return (
      <div className="flex items-center gap-2 text-xs">
        <ProviderInstanceIcon
          driverKind={item.driver}
          displayName={item.providerLabel}
          indicatorBackground="var(--sidebar)"
          className="size-3.5 shrink-0"
          iconClassName="size-3.5 text-sidebar-foreground/80"
        />
        <span className="min-w-0 flex-1 truncate text-3xs font-medium text-muted-foreground">
          {item.providerLabel}
        </span>
        <span className="shrink-0 text-right text-3xs font-medium text-sidebar-foreground tabular-nums">
          {todayCost !== undefined ? formatUsd(todayCost) : (item.summary.planName ?? "sub2api")}
        </span>
      </div>
    );
  }

  const displayed = usageLimitDisplayPercent(item.remainingPercent, showUsed);
  const fill = showUsed ? item.window.usedPercent : item.remainingPercent;
  return (
    <div className="flex items-center gap-2 text-xs">
      <GaugeIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <span className="w-16 shrink-0 truncate text-3xs font-medium text-muted-foreground">
        {item.accountLabel}
      </span>
      <span className="w-5 shrink-0 text-3xs text-muted-foreground">{item.shortLabel}</span>
      <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-muted">
        <div
          className="h-full rounded-full bg-foreground/70"
          style={{ width: `${Math.max(0, Math.min(100, fill))}%` }}
        />
      </div>
      <span className="w-8 shrink-0 text-right text-3xs font-medium text-sidebar-foreground tabular-nums">
        {displayed}%
      </span>
    </div>
  );
}

export const SidebarUsageFooter = memo(function SidebarUsageFooter() {
  const gt = useGT();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [mountedNow] = useState(() => Date.now());
  const [hiddenEntries] = useHiddenNavigationEntries();
  const isOnUtilityPage = useLocation({
    select: (location) => isSidebarUtilityPage(location.pathname),
  });
  const sidebarUsageEnabled = useClientSettings((settings) => settings.sidebarUsageEnabled);
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const weeklyOnly = useClientSettings((settings) => settings.usageLimitsWeeklyOnly);
  const pinnedKeys = useClientSettings((settings) => settings.sidebarUsagePinnedKeys);
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);

  if (!sidebarUsageEnabled || hiddenEntries.includes("usage") || isOnUtilityPage) {
    return null;
  }

  const catalog = buildSidebarUsageCatalog(presentations, mountedNow, { weeklyOnly });
  const rows = selectSidebarUsageItems(catalog, pinnedKeys, { weeklyOnly });

  return (
    <>
      <button
        type="button"
        aria-label={gt`Open usage summary`}
        onClick={() => setDialogOpen(true)}
        className="[-webkit-app-region:no-drag] flex w-full cursor-pointer flex-col gap-1.5 rounded-lg bg-sidebar-control-surface px-2.5 py-2 text-left transition-colors hover:bg-sidebar-row-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {rows.length > 0 ? (
          rows.map((item) => <SidebarUsageRow key={item.key} item={item} showUsed={showUsed} />)
        ) : (
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span className="flex items-center gap-1.5 font-medium text-sidebar-foreground">
              <GaugeIcon className="size-3.5 text-muted-foreground" aria-hidden />
              <T>Usage</T>
            </span>
            <span className="text-3xs">
              <T>Configure</T>
            </span>
          </div>
        )}
      </button>
      {dialogOpen ? <QuickUsageDialog open onOpenChange={setDialogOpen} /> : null}
    </>
  );
});
