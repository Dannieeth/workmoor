import { useAtomValue } from "@effect/atom-react";
import { refreshUsageLimits } from "@t6tools/client-runtime/state/usage";
import { AuthSettingsWriteScope } from "@t6tools/contracts/auth";
import type { ServerProviderUsageWindow } from "@t6tools/contracts/providerUsageLimits";
import type { UsageLimitSourceConfig } from "@t6tools/contracts/settings";
import type { UsageLimitSourceId } from "@t6tools/contracts/usageLimitSourceId";
import {
  paceOf,
  paceRemainingPercent,
  remainingPercent,
  usageLimitDisplayPercent,
  type LimitAccount,
} from "@t6tools/shared/usageLimits";
import { collectLimitNotices, formatResetsIn } from "@t6tools/shared/usageLimitsCopy";
import { useNavigate } from "@tanstack/react-router";
import {
  AlertTriangleIcon,
  ArrowUpRightIcon,
  PinIcon,
  PinOffIcon,
  PlusIcon,
  SlidersHorizontalIcon,
} from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import {
  useClientSettings,
  usePrimarySettings,
  useUpdatePrimarySettings,
} from "../../hooks/useSettings";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { AddUsageLimitSourceDialog } from "../settings/AddUsageLimitSourceDialog";
import { providerClients } from "../settings/providerDriverMeta";
import { Alert, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { RefreshIcon } from "../ui/refresh-icon";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Sub2ApiUsageCard } from "./Sub2ApiUsageCard";
import { PaceIcon, barColor } from "./UsageLimits";
import {
  accountWindowPinKey,
  buildSidebarUsageCatalog,
  filterAccountWindows,
  formatAccountLabel,
  quotaWindowPinKey,
  sub2apiPinKey,
} from "./sidebarUsageItems";

function QuickAccountWindowRow({
  window,
  color,
  now,
  showUsed,
  pinned,
  onTogglePin,
}: {
  readonly window: ServerProviderUsageWindow;
  readonly color: string;
  readonly now: number;
  readonly showUsed: boolean;
  readonly pinned: boolean;
  readonly onTogglePin: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const remaining = remainingPercent(window);
  const displayed = usageLimitDisplayPercent(remaining, showUsed);
  const fillPercent = showUsed ? window.usedPercent : remaining;
  const resetText = formatResetsIn(window, now, m, "in");
  const pace = paceOf(window, now);
  const pacePosition = paceRemainingPercent(window, now);

  return (
    <div className="flex flex-col gap-1.5 rounded-lg bg-muted/35 px-3 py-2">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="truncate font-medium text-foreground">{window.label}</span>
        <div className="flex shrink-0 items-center gap-1.5 tabular-nums">
          {pace ? <PaceIcon pace={pace} /> : null}
          <span className="font-medium text-foreground">
            {showUsed ? gt`${{ used: displayed }}% used` : gt`${{ remaining: displayed }}% left`}
          </span>
          {resetText ? <span className="text-muted-foreground">{resetText}</span> : null}
          <SharedTooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant={pinned ? "secondary" : "ghost"}
                aria-label={pinned ? gt`Unpin from sidebar` : gt`Pin to sidebar`}
                onClick={onTogglePin}
              />
            }
            label={pinned ? gt`Unpin from sidebar` : gt`Pin to sidebar`}
          >
            {pinned ? <PinOffIcon className="size-3" /> : <PinIcon className="size-3" />}
          </SharedTooltipTrigger>
        </div>
      </div>

      <div className="relative h-2 w-full overflow-hidden rounded-full bg-muted">
        <div
          className="h-full rounded-full transition-[width] duration-200"
          style={{ width: `${Math.max(0, Math.min(100, fillPercent))}%`, backgroundColor: color }}
        />
        {pacePosition !== null ? (
          <div
            aria-hidden
            className="pointer-events-none absolute top-0 bottom-0 w-0.5 bg-foreground/65"
            style={{ left: `${showUsed ? 100 - pacePosition : pacePosition}%` }}
          />
        ) : null}
      </div>
    </div>
  );
}

function QuickAccountSection({
  account,
  now,
  showUsed,
  weeklyOnly,
  pinnedSet,
  onTogglePin,
}: {
  readonly account: LimitAccount;
  readonly now: number;
  readonly showUsed: boolean;
  readonly weeklyOnly: boolean;
  readonly pinnedSet: ReadonlySet<string>;
  readonly onTogglePin: (key: string) => void;
}) {
  const providerLabel = providerClients.get(account.driver)?.label ?? String(account.driver);
  const accountLabel = formatAccountLabel(account);
  const color = barColor(account.driver);
  const windows = filterAccountWindows(account.limits.windows, weeklyOnly);
  if (windows.length === 0) return null;

  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex min-w-0 items-center gap-2 text-sm font-medium text-foreground">
          <ProviderInstanceIcon
            driverKind={account.driver}
            displayName={accountLabel}
            indicatorBackground="var(--popover)"
            className="size-5 shrink-0"
            iconClassName="size-4 text-foreground/80"
          />
          <span className="truncate">{accountLabel}</span>
          {account.email && account.email !== accountLabel ? (
            <span className="truncate text-xs font-normal text-muted-foreground">
              {account.email}
            </span>
          ) : null}
        </h3>
        <div className="flex shrink-0 items-center gap-1">
          {accountLabel !== providerLabel ? (
            <Badge size="sm" variant="secondary">
              {providerLabel}
            </Badge>
          ) : null}
          {account.sourceLabel ? (
            <Badge size="sm" variant="outline">
              {account.sourceLabel}
            </Badge>
          ) : null}
        </div>
      </div>
      <div className="flex flex-col gap-2">
        {windows.map((window) => {
          const pinKey = accountWindowPinKey(account.key, window.id);
          return (
            <QuickAccountWindowRow
              key={`${window.kind}:${window.id}`}
              window={window}
              color={color}
              now={now}
              showUsed={showUsed}
              pinned={pinnedSet.has(pinKey)}
              onTogglePin={() => onTogglePin(pinKey)}
            />
          );
        })}
      </div>
    </section>
  );
}

export function QuickUsageDialog({
  open,
  onOpenChange,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const { presentationById } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const canWriteSettings = useEnvironmentScope(primaryEnvironmentId, AuthSettingsWriteScope);
  const primarySettings = usePrimarySettings();
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const weeklyOnly = useClientSettings((settings) => settings.usageLimitsWeeklyOnly);
  const pinnedKeys = useClientSettings((settings) => settings.sidebarUsagePinnedKeys);
  const updateClientSettings = useUpdatePrimarySettings();
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });

  // Refresh timestamp advances on explicit refresh, avoiding timer repaints.
  const [now, setNow] = useState(() => Date.now());
  const [refreshing, setRefreshing] = useState(false);
  const [sub2apiDialog, setSub2ApiDialog] = useState<
    | { readonly mode: "add" }
    | {
        readonly mode: "edit";
        readonly id: UsageLimitSourceId;
        readonly source: UsageLimitSourceConfig;
      }
    | null
  >(null);

  const catalog = buildSidebarUsageCatalog(presentations, now, { weeklyOnly });
  const notices = collectLimitNotices(presentations, m);
  const pinnedSet = new Set(pinnedKeys);

  const primaryEnvironment = primaryEnvironmentId
    ? presentationById.get(primaryEnvironmentId)
    : undefined;

  const existingSub2ApiEntry = (
    Object.entries(primarySettings.usageLimitSources) as Array<
      [UsageLimitSourceId, UsageLimitSourceConfig]
    >
  ).find(([, source]) => source.kind === "sub2api");

  const togglePin = (key: string) => {
    const next = pinnedSet.has(key)
      ? pinnedKeys.filter((entry) => entry !== key)
      : [...pinnedKeys, key];
    updateClientSettings({ sidebarUsagePinnedKeys: next });
  };

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    const connectedIds = [...presentations.entries()]
      .filter(([, entry]) => entry.connection.phase === "connected")
      .map(([id]) => id);
    await Promise.all(
      connectedIds.map((environmentId) =>
        refreshUsageLimits(environmentId, () => refreshProviders({ environmentId, input: {} })),
      ),
    );
    setNow(Date.now());
    setRefreshing(false);
  };

  const openFullUsage = () => {
    onOpenChange(false);
    void navigate({ to: "/usage" });
  };

  const hasContent =
    catalog.accounts.length > 0 ||
    catalog.sub2apiSources.length > 0 ||
    catalog.quotaSources.length > 0;

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogPopup className="max-w-xl">
          <DialogHeader>
            <div className="flex items-center justify-between gap-2 pe-6">
              <div>
                <DialogTitle>
                  <T>Usage</T>
                </DialogTitle>
                <DialogDescription>
                  <T>
                    Per-account quotas and sub2api spend. Pin any row to keep it in the sidebar.
                  </T>
                </DialogDescription>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <SharedTooltipTrigger
                  render={
                    <Button
                      size="icon-sm"
                      variant="outline"
                      aria-label={gt`Refresh usage`}
                      disabled={refreshing}
                      onClick={() => void handleRefresh()}
                    />
                  }
                  label={gt`Refresh usage`}
                >
                  <RefreshIcon className="size-3.5" refreshing={refreshing} />
                </SharedTooltipTrigger>
                <Button size="xs" variant="outline" onClick={openFullUsage}>
                  <T>Full Usage</T>
                  <ArrowUpRightIcon className="size-3.5" aria-hidden />
                </Button>
              </div>
            </div>
          </DialogHeader>

          <DialogPanel>
            <div className="flex flex-col gap-5">
              {!hasContent && notices.length === 0 ? (
                <div className="flex flex-col items-start gap-3 rounded-xl border border-dashed border-border p-4 text-sm text-muted-foreground">
                  <p>
                    <T>
                      No live usage limits reported yet. Connect your sub2api service or sign in to
                      a provider to track quotas here.
                    </T>
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {primaryEnvironmentId && canWriteSettings ? (
                      <Button
                        size="xs"
                        variant="default"
                        onClick={() => setSub2ApiDialog({ mode: "add" })}
                      >
                        <PlusIcon className="size-3" aria-hidden />
                        <T>Add sub2api</T>
                      </Button>
                    ) : null}
                    <Button size="xs" variant="outline" onClick={openFullUsage}>
                      <T>Open full Usage</T>
                    </Button>
                  </div>
                </div>
              ) : null}

              {catalog.accounts.map((account) => (
                <QuickAccountSection
                  key={account.key}
                  account={account}
                  now={now}
                  showUsed={showUsed}
                  weeklyOnly={weeklyOnly}
                  pinnedSet={pinnedSet}
                  onTogglePin={togglePin}
                />
              ))}

              {catalog.sub2apiSources.map((source) =>
                source.sub2apiSummary ? (
                  <Sub2ApiUsageCard
                    key={source.key}
                    label={source.label}
                    summary={source.sub2apiSummary}
                    compact
                    pinned={pinnedSet.has(sub2apiPinKey(source.key))}
                    onTogglePin={() => togglePin(sub2apiPinKey(source.key))}
                  />
                ) : null,
              )}

              {catalog.quotaSources.map((source) => (
                <section
                  key={source.key}
                  className="flex flex-col gap-2.5 rounded-xl border border-border/60 p-4"
                >
                  <h3 className="text-sm font-medium text-foreground">{source.label}</h3>
                  {source.quotaAccounts?.map((account) => (
                    <div key={account.id} className="flex flex-col gap-2">
                      <span className="text-xs font-medium text-muted-foreground">
                        {account.label}
                      </span>
                      {account.windows.map((window) => {
                        const rem = remainingPercent(window);
                        const displayed = usageLimitDisplayPercent(rem, showUsed);
                        const fillPercent = showUsed ? window.usedPercent : rem;
                        const reset = formatResetsIn(window, now, m, "in");
                        const pinKey = quotaWindowPinKey(source.key, account.id, window.id);
                        const isPinned = pinnedSet.has(pinKey);
                        return (
                          <div
                            key={window.id}
                            className="flex flex-col gap-1 rounded-lg bg-muted/35 px-3 py-2"
                          >
                            <div className="flex items-center justify-between gap-2 text-xs">
                              <span className="truncate text-foreground">{window.label}</span>
                              <div className="flex shrink-0 items-center gap-1.5 tabular-nums">
                                <span className="font-medium text-foreground">
                                  {showUsed
                                    ? gt`${{ used: displayed }}% used`
                                    : gt`${{ remaining: displayed }}% left`}
                                </span>
                                {reset ? (
                                  <span className="text-muted-foreground">{reset}</span>
                                ) : null}
                                <SharedTooltipTrigger
                                  render={
                                    <Button
                                      size="icon-xs"
                                      variant={isPinned ? "secondary" : "ghost"}
                                      aria-label={
                                        isPinned ? gt`Unpin from sidebar` : gt`Pin to sidebar`
                                      }
                                      onClick={() => togglePin(pinKey)}
                                    />
                                  }
                                  label={isPinned ? gt`Unpin from sidebar` : gt`Pin to sidebar`}
                                >
                                  {isPinned ? (
                                    <PinOffIcon className="size-3" />
                                  ) : (
                                    <PinIcon className="size-3" />
                                  )}
                                </SharedTooltipTrigger>
                              </div>
                            </div>
                            <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                              <div
                                className="h-full rounded-full bg-foreground/75"
                                style={{ width: `${Math.max(0, Math.min(100, fillPercent))}%` }}
                              />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ))}
                </section>
              ))}

              {notices.length > 0 ? (
                <Alert variant="warning" controlAlignment="first-line">
                  <AlertTriangleIcon />
                  {notices.map((notice) => (
                    <AlertTitle key={notice} className="break-words">
                      {notice}
                    </AlertTitle>
                  ))}
                </Alert>
              ) : null}
            </div>
          </DialogPanel>

          <DialogFooter variant="bare">
            <div className="flex w-full flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => updateClientSettings({ usageLimitsShowUsed: !showUsed })}
                >
                  {showUsed ? <T>Showing % used</T> : <T>Showing % left</T>}
                </Button>
                <Button
                  size="xs"
                  variant={weeklyOnly ? "secondary" : "ghost"}
                  onClick={() => updateClientSettings({ usageLimitsWeeklyOnly: !weeklyOnly })}
                >
                  {weeklyOnly ? <T>Weekly only</T> : <T>All windows</T>}
                </Button>
                {primaryEnvironmentId && canWriteSettings ? (
                  existingSub2ApiEntry ? (
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() =>
                        setSub2ApiDialog({
                          mode: "edit",
                          id: existingSub2ApiEntry[0],
                          source: existingSub2ApiEntry[1],
                        })
                      }
                    >
                      <SlidersHorizontalIcon className="size-3" aria-hidden />
                      <T>Select sub2api accounts</T>
                    </Button>
                  ) : (
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => setSub2ApiDialog({ mode: "add" })}
                    >
                      <PlusIcon className="size-3" aria-hidden />
                      <T>Add sub2api</T>
                    </Button>
                  )
                ) : null}
              </div>
              <Button size="sm" variant="outline" onClick={() => onOpenChange(false)}>
                <T>Close</T>
              </Button>
            </div>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      {sub2apiDialog && primaryEnvironmentId && canWriteSettings ? (
        <AddUsageLimitSourceDialog
          open
          kind="sub2api"
          editing={
            sub2apiDialog.mode === "edit"
              ? { id: sub2apiDialog.id, source: sub2apiDialog.source }
              : undefined
          }
          onOpenChange={(next) => {
            if (!next) setSub2ApiDialog(null);
          }}
          environmentId={primaryEnvironmentId}
          environmentLabel={primaryEnvironment?.entry.target.label ?? gt`Primary device`}
          sources={primarySettings.usageLimitSources}
        />
      ) : null}
    </>
  );
}
