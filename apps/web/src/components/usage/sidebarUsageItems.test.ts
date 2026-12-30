import { EnvironmentId } from "@t6tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t6tools/contracts/providerInstance";
import { UsageLimitSourceId } from "@t6tools/contracts/usageLimitSourceId";
import type { LimitPresentations } from "@t6tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import {
  accountWindowPinKey,
  buildSidebarUsageCatalog,
  selectSidebarUsageItems,
  sub2apiPinKey,
} from "./sidebarUsageItems";

function makePresentations(): LimitPresentations {
  const checkedAt = "2026-12-28T12:00:00.000Z";
  return new Map([
    [
      EnvironmentId.make("local"),
      {
        entry: { target: { label: "Local" } },
        serverConfig: {
          providers: [
            {
              instanceId: ProviderInstanceId.make("codex"),
              driver: ProviderDriverKind.make("codex"),
              displayName: "Codex",
              enabled: true,
              installed: true,
              status: "ready",
              checkedAt,
              auth: { status: "authenticated", email: "dev@example.com" },
              models: [],
              slashCommands: [],
              usageLimits: {
                checkedAt,
                windows: [
                  {
                    id: "primary",
                    kind: "session",
                    label: "Session",
                    usedPercent: 20,
                    resetsAt: "2026-12-28T16:00:00.000Z",
                    windowDurationMins: 300,
                  },
                  {
                    id: "secondary",
                    kind: "weekly",
                    label: "Weekly",
                    usedPercent: 45,
                    resetsAt: "2027-01-01T00:00:00.000Z",
                    windowDurationMins: 10080,
                  },
                ],
              },
            } as never,
          ],
          usageLimitSources: [
            {
              id: UsageLimitSourceId.make("sub2api-main"),
              kind: "sub2api",
              label: "sub2api.example.com",
              origin: "https://sub2api.example.com",
              endpoint: "https://sub2api.example.com",
              checkedAt,
              accounts: [
                {
                  id: "Claude",
                  driver: ProviderDriverKind.make("claudeAgent"),
                  usageLimits: {
                    checkedAt,
                    windows: [
                      {
                        id: "five_hour",
                        kind: "session",
                        label: "Session",
                        usedPercent: 77,
                        resetsAt: "2026-12-28T15:00:00.000Z",
                        windowDurationMins: 300,
                      },
                      {
                        id: "seven_day",
                        kind: "weekly",
                        label: "Weekly",
                        usedPercent: 80,
                        resetsAt: "2027-01-02T00:00:00.000Z",
                        windowDurationMins: 10080,
                      },
                    ],
                  },
                },
                {
                  id: "claude-2",
                  driver: ProviderDriverKind.make("claudeAgent"),
                  usageLimits: {
                    checkedAt,
                    windows: [
                      {
                        id: "five_hour",
                        kind: "session",
                        label: "Session",
                        usedPercent: 0,
                        resetsAt: "2026-12-28T15:00:00.000Z",
                        windowDurationMins: 300,
                      },
                      {
                        id: "seven_day",
                        kind: "weekly",
                        label: "Weekly",
                        usedPercent: 37,
                        resetsAt: "2027-01-02T00:00:00.000Z",
                        windowDurationMins: 10080,
                      },
                    ],
                  },
                },
              ],
              sub2apiSummary: {
                planName: "钱包余额",
                balance: 1000,
                unit: "USD",
                today: {
                  requests: 10,
                  inputTokens: 100,
                  outputTokens: 200,
                  cacheCreationTokens: 0,
                  cacheReadTokens: 0,
                  totalTokens: 300,
                  costUsd: 12.5,
                  actualCostUsd: 12.5,
                },
              },
            },
          ],
        },
      },
    ],
  ]);
}

describe("sidebarUsageItems", () => {
  it("lists every connected account individually (no pooling) preferring weekly 7d", () => {
    const catalog = buildSidebarUsageCatalog(
      makePresentations(),
      Date.parse("2026-12-28T12:00:00.000Z"),
    );
    expect(catalog.accounts.map((a) => a.displayName)).toEqual(["Codex", "Claude", "claude-2"]);
    const items = selectSidebarUsageItems(catalog, []);
    expect(items.map((item) => item.key)).toEqual([
      accountWindowPinKey(catalog.accounts[0]!.key, "secondary"),
      accountWindowPinKey(catalog.accounts[1]!.key, "seven_day"),
      accountWindowPinKey(catalog.accounts[2]!.key, "seven_day"),
      sub2apiPinKey("https://sub2api.example.com"),
    ]);
  });

  it("filters out 5h session windows when weeklyOnly is enabled", () => {
    const catalog = buildSidebarUsageCatalog(
      makePresentations(),
      Date.parse("2026-12-28T12:00:00.000Z"),
      { weeklyOnly: true },
    );
    const accountItems = catalog.allItems.filter((item) => item.kind === "accountWindow");
    expect(accountItems.every((item) => item.window.kind === "weekly")).toBe(true);
    expect(accountItems.map((item) => item.accountLabel)).toEqual(["Codex", "Claude", "claude-2"]);
  });

  it("honors explicit pinned order and ignores stale keys", () => {
    const catalog = buildSidebarUsageCatalog(
      makePresentations(),
      Date.parse("2026-12-28T12:00:00.000Z"),
    );
    const claude2Key = accountWindowPinKey(catalog.accounts[2]!.key, "seven_day");
    const wanted = [
      sub2apiPinKey("https://sub2api.example.com"),
      "account:stale:window",
      claude2Key,
    ];
    const items = selectSidebarUsageItems(catalog, wanted);
    expect(items.map((item) => item.key)).toEqual([
      sub2apiPinKey("https://sub2api.example.com"),
      claude2Key,
    ]);
  });
});
