import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HostProcess from "@t6tools/shared/HostProcess";

import { makeSub2Api, parseAdminAccountUsageWindows } from "./sub2apiApi.ts";

function makeStubHttp(
  routes: Readonly<Record<string, { readonly status: number; readonly body: unknown }>>,
) {
  const seenHeaders: Array<{ readonly url: string; readonly headers: Record<string, string> }> = [];
  const client = HttpClient.make((request, url) => {
    const normalizedHeaders: Record<string, string> = {};
    for (const [key, value] of Object.entries(request.headers)) {
      normalizedHeaders[key.toLowerCase()] = value;
    }
    seenHeaders.push({ url: url.href, headers: normalizedHeaders });
    const match = routes[url.href];
    const response = new Response(JSON.stringify(match?.body ?? { error: "not found" }), {
      status: match?.status ?? 404,
      headers: { "content-type": "application/json" },
    });
    return Effect.succeed(HttpClientResponse.fromWeb(request, response));
  });
  return {
    layer: Layer.succeed(HttpClient.HttpClient, client),
    seenHeaders,
  };
}

describe("sub2apiApi", () => {
  it("parses admin account 5h, 7d, and scoped windows with resets_at or remaining_seconds", () => {
    const nowMs = Date.parse("2026-12-28T12:00:00.000Z");
    const windows = parseAdminAccountUsageWindows(
      {
        code: 0,
        data: {
          five_hour: {
            utilization: 24.5,
            resets_at: "2026-12-28T16:00:00.000Z",
          },
          seven_day: {
            utilization: 61,
            remaining_seconds: 3600,
          },
          seven_day_sonnet: {
            utilization: 12,
            resets_at: "2027-01-03T00:00:00.000Z",
          },
          seven_day_fable: {
            utilization: 59,
            resets_at: "2027-01-01T23:00:00Z",
          },
          seven_day_opus: {
            utilization: 99,
            utilization_unknown: true,
          },
        },
      },
      nowMs,
    );
    assert.deepEqual(
      windows.map((window) => ({
        id: window.id,
        kind: window.kind,
        usedPercent: window.usedPercent,
        resetsAt: window.resetsAt,
      })),
      [
        {
          id: "five_hour",
          kind: "session",
          usedPercent: 24.5,
          resetsAt: "2026-12-28T16:00:00.000Z",
        },
        {
          id: "seven_day",
          kind: "weekly",
          usedPercent: 61,
          resetsAt: "2026-12-28T13:00:00.000Z",
        },
        {
          id: "seven_day_sonnet",
          kind: "weekly",
          usedPercent: 12,
          resetsAt: "2027-01-03T00:00:00.000Z",
        },
        {
          id: "seven_day_fable",
          kind: "weekly",
          usedPercent: 59,
          resetsAt: "2027-01-01T23:00:00.000Z",
        },
      ],
    );
  });

  it.effect("reads both /v1/usage wallet metrics and admin Claude pool limits", () => {
    const stub = makeStubHttp({
      "https://sub2api.example.com/v1/usage": {
        status: 200,
        body: {
          balance: 420.5,
          remaining: 420.5,
          unit: "USD",
          mode: "unrestricted",
          planName: "钱包余额",
          usage: {
            rpm: 4,
            tpm: 120000,
            today: {
              requests: 12,
              input_tokens: 1000,
              output_tokens: 500,
              cache_creation_tokens: 200,
              cache_read_tokens: 5000,
              total_tokens: 6700,
              cost: 3.25,
              actual_cost: 3.25,
            },
            total: {
              requests: 100,
              input_tokens: 10000,
              output_tokens: 5000,
              cache_creation_tokens: 2000,
              cache_read_tokens: 50000,
              total_tokens: 67000,
              cost: 42.1,
              actual_cost: 42.1,
            },
          },
          daily_usage: [
            {
              date: "2026-12-28",
              requests: 12,
              input_tokens: 1000,
              output_tokens: 500,
              cache_read_tokens: 5000,
              cache_write_tokens: 200,
              total_tokens: 6700,
              cost: 3.25,
              actual_cost: 3.25,
            },
          ],
          model_stats: [
            {
              model: "claude-opus-5-6",
              requests: 12,
              input_tokens: 1000,
              output_tokens: 500,
              cache_creation_tokens: 200,
              cache_read_tokens: 5000,
              total_tokens: 6700,
              cost: 3.25,
              actual_cost: 3.25,
            },
          ],
        },
      },
      "https://sub2api.example.com/api/v1/admin/accounts?page=1&page_size=100": {
        status: 200,
        body: {
          code: 0,
          data: {
            total: 2,
            items: [
              {
                id: 7,
                name: "claude-pool-1",
                email: "pool1@example.com",
                platform: "anthropic",
                status: "active",
                subscription_tier: "Max",
              },
              {
                id: 8,
                name: "disabled-account",
                platform: "anthropic",
                status: "disabled",
              },
            ],
          },
        },
      },
      "https://sub2api.example.com/api/v1/admin/accounts/7/usage": {
        status: 200,
        body: {
          code: 0,
          data: {
            five_hour: { utilization: 35, resets_at: "2026-12-28T17:00:00.000Z" },
            seven_day: { utilization: 50, resets_at: "2027-01-01T00:00:00.000Z" },
          },
        },
      },
    });

    return Effect.gen(function* () {
      const api = yield* makeSub2Api;
      const result = yield* api.readSource({
        url: "https://sub2api.example.com/v1",
        apiKey: "sk-user-key",
        adminKey: "admin-secret-key",
      });

      assert.equal(result.error, undefined);
      assert.equal(result.origin, "https://sub2api.example.com");
      assert.equal(result.sub2apiSummary?.planName, "钱包余额");
      assert.equal(result.sub2apiSummary?.today?.actualCostUsd, 3.25);
      assert.equal(result.sub2apiSummary?.dailyUsage?.length, 1);
      assert.equal(result.sub2apiSummary?.modelStats?.[0]?.model, "claude-opus-5-6");
      assert.equal(result.accounts.length, 1);
      assert.equal(result.accounts[0]?.driver, "claudeAgent");
      assert.equal(result.accounts[0]?.email, "pool1@example.com");
      assert.equal(result.accounts[0]?.usageLimits.windows.length, 2);
      assert.equal(result.accounts[0]?.usageLimits.windows[0]?.usedPercent, 35);
      assert.equal(
        stub.seenHeaders.find((entry) => entry.url.includes("/admin/accounts"))?.headers[
          "x-api-key"
        ],
        "admin-secret-key",
      );
    }).pipe(Effect.provide(stub.layer));
  });

  it.effect(
    "keeps /v1/usage summary when admin pool query fails and auto-reads Claude settings",
    () => {
      const stub = makeStubHttp({
        "https://local-sub2api.test/v1/usage": {
          status: 200,
          body: {
            balance: 99,
            remaining: 99,
            unit: "USD",
            planName: "Wallet",
            usage: {
              today: { requests: 2, total_tokens: 1000, cost: 0.5, actual_cost: 0.5 },
            },
          },
        },
        "https://local-sub2api.test/api/v1/admin/accounts?page=1&page_size=100": {
          status: 401,
          body: { code: "INVALID_TOKEN" },
        },
      });

      const fakeFs = FileSystem.makeNoop({
        readFileString: (filePath) =>
          filePath.endsWith(".claude/settings.json")
            ? Effect.succeed(
                JSON.stringify({
                  env: {
                    ANTHROPIC_BASE_URL: "https://local-sub2api.test",
                    ANTHROPIC_AUTH_TOKEN: "sk-auto-token",
                  },
                }),
              )
            : Effect.fail(undefined as never),
      });

      return Effect.gen(function* () {
        const api = yield* makeSub2Api;
        const result = yield* api.readSource({
          url: "auto",
          apiKey: "",
          adminKey: "bad-admin-key",
        });

        assert.equal(result.error, undefined);
        assert.equal(result.sub2apiSummary?.balance, 99);
        assert.isDefined(result.sub2apiSummary?.poolError);
        assert.equal(
          stub.seenHeaders.find((entry) => entry.url === "https://local-sub2api.test/v1/usage")
            ?.headers.authorization,
          "Bearer sk-auto-token",
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            stub.layer,
            Layer.succeed(FileSystem.FileSystem, fakeFs),
            Path.layer,
            Layer.succeed(HostProcess.HomeDirectory, "/Users/tester"),
            Layer.succeed(HostProcess.Environment, {}),
          ),
        ),
      );
    },
  );

  it.effect("fails closed when admin account pagination fails after page 1 (P1-8)", () => {
    const page1Items = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1,
      name: `acct-${i + 1}`,
      platform: "anthropic",
      status: "active",
    }));
    const stub = makeStubHttp({
      "https://sub2api.example.com/api/v1/admin/accounts?page=1&page_size=100": {
        status: 200,
        body: { code: 0, data: { total: 150, items: page1Items } },
      },
      "https://sub2api.example.com/api/v1/admin/accounts?page=2&page_size=100": {
        status: 500,
        body: { message: "secret internal stack trace token=xyz" },
      },
    });

    return Effect.gen(function* () {
      const api = yield* makeSub2Api;
      const result = yield* api.readSource({
        url: "https://sub2api.example.com",
        apiKey: "",
        adminKey: "admin-key",
      });

      assert.equal(result.accounts.length, 0);
      assert.isDefined(result.error);
      assert.include(result.error ?? "", "page 2 failed");
      assert.notInclude(result.error ?? "", "secret internal stack trace");
    }).pipe(Effect.provide(stub.layer));
  });

  it.effect("discovers accounts without polling usage and filters by selectedAccountIds", () => {
    const stub = makeStubHttp({
      "https://sub2api.example.com/api/v1/admin/accounts?page=1&page_size=100": {
        status: 200,
        body: {
          code: 0,
          data: {
            total: 3,
            items: [
              { id: 1, name: "Claude", platform: "anthropic", status: "active", type: "oauth" },
              { id: 2, name: "claude-2", platform: "anthropic", status: "active", type: "oauth" },
              { id: 3, name: "claude-3", platform: "anthropic", status: "active", type: "oauth" },
            ],
          },
        },
      },
      "https://sub2api.example.com/api/v1/admin/accounts/1/usage": {
        status: 200,
        body: {
          code: 0,
          data: { seven_day: { utilization: 80, resets_at: "2027-01-01T00:00:00.000Z" } },
        },
      },
      "https://sub2api.example.com/api/v1/admin/accounts/2/usage": {
        status: 200,
        body: {
          code: 0,
          data: { seven_day: { utilization: 37, resets_at: "2027-01-02T00:00:00.000Z" } },
        },
      },
      "https://sub2api.example.com/api/v1/admin/accounts/3/usage": {
        status: 200,
        body: {
          code: 0,
          data: { seven_day: { utilization: 0, resets_at: "2027-01-03T00:00:00.000Z" } },
        },
      },
    });

    return Effect.gen(function* () {
      const api = yield* makeSub2Api;
      const discovered = yield* api.discoverAccounts({
        url: "https://sub2api.example.com",
        adminKey: "admin-key",
      });
      assert.equal(discovered.error, undefined);
      assert.deepEqual(
        discovered.accounts.map((a) => a.id),
        ["Claude", "claude-2", "claude-3"],
      );
      // Discovery must NOT poll individual /usage endpoints.
      assert.equal(
        stub.seenHeaders.some((entry) => entry.url.includes("/usage")),
        false,
      );

      // Filtering only fetches usage for Claude and claude-2, never claude-3.
      const filtered = yield* api.readSource({
        url: "https://sub2api.example.com",
        apiKey: "",
        adminKey: "admin-key",
        selectedAccountIds: ["Claude", "claude-2"],
      });
      assert.equal(filtered.error, undefined);
      assert.deepEqual(
        filtered.accounts.map((a) => a.id),
        ["Claude", "claude-2"],
      );
      assert.equal(
        stub.seenHeaders.some((entry) => entry.url.endsWith("/admin/accounts/3/usage")),
        false,
      );
    }).pipe(Effect.provide(stub.layer));
  });
});
