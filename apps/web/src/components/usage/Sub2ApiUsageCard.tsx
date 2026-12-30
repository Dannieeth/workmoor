import { ProviderDriverKind } from "@t6tools/contracts/providerInstance";
import type { Sub2ApiUsageSummary } from "@t6tools/contracts/providerUsageLimits";
import { formatCount, formatTokens, formatUsd } from "@t6tools/shared/usageFormat";
import {
  AlertTriangleIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  PinIcon,
  PinOffIcon,
} from "lucide-react";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import { Alert, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { barColor } from "./UsageLimits";

function formatSub2ApiMoney(value: number, unit?: string): string {
  const normalizedUnit = unit?.trim().toUpperCase();
  const prefix = !normalizedUnit || normalizedUnit === "USD" ? "$" : `${unit} `;
  if (!Number.isFinite(value)) return `${prefix}0`;
  if (Math.abs(value) >= 1_000_000_000) return `${prefix}${(value / 1_000_000_000).toFixed(2)}B`;
  if (Math.abs(value) >= 1_000_000) return `${prefix}${(value / 1_000_000).toFixed(2)}M`;
  if (!normalizedUnit || normalizedUnit === "USD") return formatUsd(value);
  return `${prefix}${value.toFixed(2)}`;
}

export function Sub2ApiUsageCard({
  label,
  summary,
  compact = false,
  pinned,
  onTogglePin,
}: {
  readonly label: string;
  readonly summary: Sub2ApiUsageSummary;
  readonly compact?: boolean;
  readonly pinned?: boolean;
  readonly onTogglePin?: () => void;
}) {
  const gt = useGT();
  const [detailsOpen, setDetailsOpen] = useState(!compact);
  const balanceValue = summary.remaining ?? summary.balance;
  const recentDays = summary.dailyUsage ? [...summary.dailyUsage].slice(-7).reverse() : [];
  const topModels = summary.modelStats ? summary.modelStats.slice(0, compact ? 5 : 10) : [];
  const hasDetails = recentDays.length > 0 || topModels.length > 0;
  const maxDayCost = recentDays.reduce((max, row) => Math.max(max, row.actualCostUsd), 0);

  return (
    <section className="flex flex-col gap-3 rounded-xl border border-border/60 p-4">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <h3 className="truncate text-sm font-medium text-foreground">{label}</h3>
          {summary.planName ? (
            <Badge size="sm" variant="secondary">
              {summary.planName}
            </Badge>
          ) : null}
          {summary.mode ? (
            <Badge size="sm" variant="outline">
              {summary.mode}
            </Badge>
          ) : null}
        </div>
        {onTogglePin ? (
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
            {pinned ? <PinOffIcon className="size-3.5" /> : <PinIcon className="size-3.5" />}
          </SharedTooltipTrigger>
        ) : null}
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        {summary.today ? (
          <div className="flex flex-col gap-0.5 rounded-lg bg-muted/40 px-3 py-2">
            <span className="text-xs text-muted-foreground">
              <T>Today</T>
            </span>
            <span className="text-base font-semibold text-foreground tabular-nums">
              {formatUsd(summary.today.actualCostUsd)}
            </span>
            <span className="text-xs text-muted-foreground tabular-nums">
              <T>
                <Var>{formatTokens(summary.today.totalTokens)}</Var> ·{" "}
                <Var>{formatCount(summary.today.requests)}</Var> req
              </T>
            </span>
          </div>
        ) : null}
        {summary.total ? (
          <div className="flex flex-col gap-0.5 rounded-lg bg-muted/40 px-3 py-2">
            <span className="text-xs text-muted-foreground">
              <T>Total</T>
            </span>
            <span className="text-base font-semibold text-foreground tabular-nums">
              {formatUsd(summary.total.actualCostUsd)}
            </span>
            <span className="text-xs text-muted-foreground tabular-nums">
              <T>
                <Var>{formatTokens(summary.total.totalTokens)}</Var> ·{" "}
                <Var>{formatCount(summary.total.requests)}</Var> req
              </T>
            </span>
          </div>
        ) : null}
        {balanceValue !== undefined ? (
          <div className="flex flex-col gap-0.5 rounded-lg bg-muted/40 px-3 py-2">
            <span className="text-xs text-muted-foreground">
              <T>Balance</T>
            </span>
            <span className="text-base font-semibold text-foreground tabular-nums">
              {formatSub2ApiMoney(balanceValue, summary.unit)}
            </span>
            {summary.rpm !== undefined || summary.tpm !== undefined ? (
              <span className="text-xs text-muted-foreground tabular-nums">
                <T>
                  <Var>{formatCount(summary.rpm ?? 0)}</Var> RPM ·{" "}
                  <Var>{formatTokens(summary.tpm ?? 0)}</Var> TPM
                </T>
              </span>
            ) : null}
          </div>
        ) : null}
      </div>

      {summary.usageError ? (
        <Alert variant="warning" controlAlignment="first-line">
          <AlertTriangleIcon />
          <AlertTitle className="break-words">{summary.usageError}</AlertTitle>
        </Alert>
      ) : null}
      {summary.poolError ? (
        <Alert variant="warning" controlAlignment="first-line">
          <AlertTriangleIcon />
          <AlertTitle className="break-words">{summary.poolError}</AlertTitle>
        </Alert>
      ) : null}

      {hasDetails ? (
        <div className="flex flex-col gap-2">
          {compact ? (
            <div className="w-fit">
              <Button size="xs" variant="ghost" onClick={() => setDetailsOpen((prev) => !prev)}>
                {detailsOpen ? (
                  <ChevronDownIcon className="size-3.5" aria-hidden />
                ) : (
                  <ChevronRightIcon className="size-3.5" aria-hidden />
                )}
                <T>Daily &amp; model breakdown</T>
              </Button>
            </div>
          ) : null}
          {detailsOpen ? (
            <div className="grid gap-4 md:grid-cols-2">
              {recentDays.length > 0 ? (
                <div className="flex flex-col gap-1.5">
                  <span className="text-xs font-medium text-muted-foreground">
                    <T>Recent daily spend</T>
                  </span>
                  <div className="flex flex-col gap-1">
                    {recentDays.map((row) => {
                      const ratio =
                        maxDayCost > 0 ? Math.max(4, (row.actualCostUsd / maxDayCost) * 100) : 0;
                      return (
                        <div
                          key={row.date}
                          className="grid grid-cols-[4.5rem_minmax(0,1fr)_auto] items-center gap-2 text-xs tabular-nums"
                        >
                          <span className="text-muted-foreground">{row.date.slice(5)}</span>
                          <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                            <div
                              className="h-full rounded-full"
                              style={{
                                width: `${ratio}%`,
                                backgroundColor: barColor(ProviderDriverKind.make("claudeAgent")),
                              }}
                            />
                          </div>
                          <span className="text-right font-medium text-foreground">
                            {formatUsd(row.actualCostUsd)}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : null}
              {topModels.length > 0 ? (
                <div className="flex flex-col gap-1.5">
                  <span className="text-xs font-medium text-muted-foreground">
                    <T>Models</T>
                  </span>
                  <div className="flex flex-col gap-1">
                    {topModels.map((row) => (
                      <div
                        key={row.model}
                        className="flex items-center justify-between gap-2 text-xs tabular-nums"
                      >
                        <span dir="ltr" className="min-w-0 truncate text-muted-foreground">
                          {row.model}
                        </span>
                        <span className="shrink-0 font-medium text-foreground">
                          {formatUsd(row.actualCostUsd)}{" "}
                          <span className="font-normal text-muted-foreground">
                            ({formatTokens(row.totalTokens)})
                          </span>
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
