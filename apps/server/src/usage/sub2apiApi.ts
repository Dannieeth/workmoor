import { ProviderDriverKind } from "@t6tools/contracts/providerInstance";
import {
  type HttpQuotaAccount,
  type ServerProviderUsageWindow,
  type Sub2ApiDailyUsage,
  type Sub2ApiDiscoveredAccount,
  type Sub2ApiModelStat,
  type Sub2ApiUsagePeriod,
  type Sub2ApiUsageSummary,
  type UsageLimitSourceAccount,
} from "@t6tools/contracts/providerUsageLimits";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t6tools/provider-core/server/usageLimits";
import * as HostProcess from "@t6tools/shared/HostProcess";
import { claudeScopedWindowId } from "@t6tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

const SESSION_MINS = 5 * 60;
const WEEK_MINS = 7 * 24 * 60;
const REQUEST_TIMEOUT = "10 seconds";
const ADMIN_ACCOUNT_PAGE_SIZE = 100;
const ADMIN_MAX_PAGES = 5;
const ADMIN_USAGE_CONCURRENCY = 6;
const MAX_DAILY_DAYS = 30;
const MAX_MODEL_STATS = 20;

export interface Sub2ApiSourceInput {
  readonly url: string;
  readonly apiKey: string;
  readonly adminKey: string;
  /** Optional allowlist of account IDs/names/emails. When provided, only matching accounts are polled and returned. */
  readonly selectedAccountIds?: ReadonlyArray<string> | undefined;
}

export interface Sub2ApiDiscoverInput {
  readonly url: string;
  readonly adminKey: string;
}

export interface Sub2ApiDiscoverResult {
  readonly accounts: ReadonlyArray<Sub2ApiDiscoveredAccount>;
  readonly error?: string;
}

export interface Sub2ApiReadResult {
  readonly resolvedBaseUrl?: string;
  readonly origin?: string;
  readonly endpoint?: string;
  readonly accounts: ReadonlyArray<UsageLimitSourceAccount>;
  readonly quotaAccounts?: ReadonlyArray<typeof HttpQuotaAccount.Type>;
  readonly sub2apiSummary?: Sub2ApiUsageSummary;
  readonly unreadProviders?: ReadonlyArray<string>;
  readonly error?: string;
}

interface LocalClaudeSub2ApiConfig {
  readonly baseUrl?: string;
  readonly authToken?: string;
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const asString = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const asFiniteNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const normalizeBaseUrl = (
  raw: string,
): { readonly origin: string; readonly baseUrl: string } | undefined => {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed = URL.parse(trimmed);
  if (!parsed || !/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) {
    return undefined;
  }
  const normalizedPath = parsed.pathname.replace(/\/v1\/?$/i, "").replace(/\/+$/, "");
  return {
    origin: parsed.origin,
    baseUrl: `${parsed.origin}${normalizedPath}`,
  };
};

const toIsoTimestamp = (value: unknown, fallbackRemainingSeconds?: unknown, nowMs?: number) => {
  if (typeof value === "string" && value.trim().length > 0) {
    const dt = DateTime.make(value.trim());
    if (Option.isSome(dt)) return DateTime.formatIso(dt.value);
  }
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const ms = value > 1e12 ? value : value * 1000;
    const dt = DateTime.make(ms);
    if (Option.isSome(dt)) return DateTime.formatIso(dt.value);
  }
  const remaining = asFiniteNumber(fallbackRemainingSeconds);
  if (remaining !== undefined && remaining > 0 && nowMs !== undefined) {
    const dt = DateTime.make(nowMs + remaining * 1000);
    if (Option.isSome(dt)) return DateTime.formatIso(dt.value);
  }
  return undefined;
};

const parseUsagePeriod = (raw: unknown): Sub2ApiUsagePeriod | undefined => {
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const requests = asFiniteNumber(obj.requests) ?? 0;
  const inputTokens = asFiniteNumber(obj.input_tokens) ?? 0;
  const outputTokens = asFiniteNumber(obj.output_tokens) ?? 0;
  const cacheCreationTokens =
    asFiniteNumber(obj.cache_creation_tokens) ?? asFiniteNumber(obj.cache_write_tokens) ?? 0;
  const cacheReadTokens = asFiniteNumber(obj.cache_read_tokens) ?? 0;
  const totalTokens =
    asFiniteNumber(obj.total_tokens) ??
    inputTokens + outputTokens + cacheCreationTokens + cacheReadTokens;
  const costUsd = asFiniteNumber(obj.cost) ?? 0;
  const actualCostUsd = asFiniteNumber(obj.actual_cost) ?? costUsd;
  return {
    requests,
    inputTokens,
    outputTokens,
    cacheCreationTokens,
    cacheReadTokens,
    totalTokens,
    costUsd,
    actualCostUsd,
  };
};

const parseDailyUsage = (raw: unknown): ReadonlyArray<Sub2ApiDailyUsage> | undefined => {
  if (!Array.isArray(raw)) return undefined;
  const rows: Sub2ApiDailyUsage[] = [];
  for (const item of raw) {
    const obj = asRecord(item);
    const date = asString(obj?.date);
    if (!obj || !date) continue;
    const inputTokens = asFiniteNumber(obj.input_tokens) ?? 0;
    const outputTokens = asFiniteNumber(obj.output_tokens) ?? 0;
    const cacheReadTokens = asFiniteNumber(obj.cache_read_tokens) ?? 0;
    const cacheWriteTokens =
      asFiniteNumber(obj.cache_write_tokens) ?? asFiniteNumber(obj.cache_creation_tokens) ?? 0;
    const totalTokens =
      asFiniteNumber(obj.total_tokens) ??
      inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
    const costUsd = asFiniteNumber(obj.cost) ?? 0;
    rows.push({
      date,
      requests: asFiniteNumber(obj.requests) ?? 0,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens,
      costUsd,
      actualCostUsd: asFiniteNumber(obj.actual_cost) ?? costUsd,
    });
  }
  if (rows.length === 0) return undefined;
  rows.sort((a, b) => a.date.localeCompare(b.date));
  return rows.slice(-MAX_DAILY_DAYS);
};

const parseModelStats = (raw: unknown): ReadonlyArray<Sub2ApiModelStat> | undefined => {
  if (!Array.isArray(raw)) return undefined;
  const rows: Sub2ApiModelStat[] = [];
  for (const item of raw) {
    const obj = asRecord(item);
    const model = asString(obj?.model);
    if (!obj || !model) continue;
    const inputTokens = asFiniteNumber(obj.input_tokens) ?? 0;
    const outputTokens = asFiniteNumber(obj.output_tokens) ?? 0;
    const cacheCreationTokens =
      asFiniteNumber(obj.cache_creation_tokens) ?? asFiniteNumber(obj.cache_write_tokens) ?? 0;
    const cacheReadTokens = asFiniteNumber(obj.cache_read_tokens) ?? 0;
    const totalTokens =
      asFiniteNumber(obj.total_tokens) ??
      inputTokens + outputTokens + cacheCreationTokens + cacheReadTokens;
    const costUsd = asFiniteNumber(obj.cost) ?? 0;
    rows.push({
      model,
      requests: asFiniteNumber(obj.requests) ?? 0,
      inputTokens,
      outputTokens,
      cacheCreationTokens,
      cacheReadTokens,
      totalTokens,
      costUsd,
      actualCostUsd: asFiniteNumber(obj.actual_cost) ?? costUsd,
    });
  }
  if (rows.length === 0) return undefined;
  rows.sort((a, b) => b.actualCostUsd - a.actualCostUsd || b.totalTokens - a.totalTokens);
  return rows.slice(0, MAX_MODEL_STATS);
};

const parseKeyQuotaWindows = (
  payload: Record<string, unknown>,
  nowMs: number,
): ReadonlyArray<typeof HttpQuotaAccount.Type> => {
  const windows: Array<(typeof HttpQuotaAccount.Type)["windows"][number]> = [];
  const pushWindow = (
    id: string,
    kind: "session" | "weekly" | "monthly" | "other",
    label: string,
    rawWindow: unknown,
  ) => {
    const obj = asRecord(rawWindow);
    if (!obj) return;
    let usedPercent = asFiniteNumber(obj.utilization) ?? asFiniteNumber(obj.used_percent);
    if (usedPercent === undefined) {
      const used = asFiniteNumber(obj.used) ?? asFiniteNumber(obj.cost);
      const limit = asFiniteNumber(obj.limit) ?? asFiniteNumber(obj.quota);
      if (used !== undefined && limit !== undefined && limit > 0) {
        usedPercent = (used / limit) * 100;
      }
    }
    if (usedPercent === undefined) return;
    const resetsAt = toIsoTimestamp(
      obj.resets_at ?? obj.reset_at,
      obj.reset_in ?? obj.remaining_seconds,
      nowMs,
    );
    windows.push({
      id,
      kind,
      label,
      usedPercent: clampPercent(usedPercent),
      ...(resetsAt ? { resetsAt } : {}),
    });
  };

  const subscription = asRecord(payload.subscription);
  if (subscription) {
    pushWindow("sub_daily", "session", "Daily", subscription.daily);
    pushWindow("sub_weekly", "weekly", "Weekly", subscription.weekly);
    pushWindow("sub_monthly", "monthly", "Monthly", subscription.monthly);
  }
  const rateLimits = asRecord(payload.rate_limits);
  if (rateLimits) {
    pushWindow("rl_5h", "session", "5h Window", rateLimits["5h"] ?? rateLimits.five_hour);
    pushWindow("rl_1d", "other", "Daily", rateLimits["1d"] ?? rateLimits.daily);
    pushWindow("rl_7d", "weekly", "Weekly", rateLimits["7d"] ?? rateLimits.weekly);
  }

  if (windows.length === 0) return [];
  const planName = asString(payload.planName) ?? asString(payload.plan_name) ?? "sub2api";
  return [
    {
      id: "sub2api-key",
      label: planName,
      windows,
    },
  ];
};

const mapPlatformToDriver = (platformRaw: unknown): ProviderDriverKind | null => {
  const normalized = asString(platformRaw)?.toLowerCase();
  if (!normalized) return null;
  if (normalized === "anthropic" || normalized === "claude" || normalized === "claude-code") {
    return ProviderDriverKind.make("claudeAgent");
  }
  if (normalized === "openai" || normalized === "codex" || normalized === "chatgpt") {
    return ProviderDriverKind.make("codex");
  }
  if (normalized === "antigravity" || normalized === "gemini") {
    return ProviderDriverKind.make("antigravity");
  }
  return null;
};

const parseUsageProgressWindow = (
  id: string,
  kind: ServerProviderUsageWindow["kind"],
  label: string,
  windowDurationMins: number | undefined,
  raw: unknown,
  nowMs: number,
): ServerProviderUsageWindow | undefined => {
  const obj = asRecord(raw);
  if (!obj || obj.utilization_unknown === true) return undefined;
  const utilization = asFiniteNumber(obj.utilization) ?? asFiniteNumber(obj.used_percent);
  if (utilization === undefined) return undefined;
  const resetsAt = toIsoTimestamp(
    obj.resets_at ?? obj.reset_at,
    obj.remaining_seconds ?? obj.reset_after_seconds,
    nowMs,
  );
  return {
    id,
    kind,
    label,
    usedPercent: clampPercent(utilization),
    ...(resetsAt ? { resetsAt } : {}),
    ...(windowDurationMins !== undefined ? { windowDurationMins } : {}),
  };
};

export function parseAdminAccountUsageWindows(
  payload: unknown,
  nowMs: number,
): ReadonlyArray<ServerProviderUsageWindow> {
  const root = asRecord(payload);
  const data = asRecord(root?.data) ?? root;
  if (!data) return [];

  const windows: ServerProviderUsageWindow[] = [];
  const add = (window: ServerProviderUsageWindow | undefined) => {
    if (window) windows.push(window);
  };

  add(
    parseUsageProgressWindow(
      "five_hour",
      "session",
      "Session",
      SESSION_MINS,
      data.five_hour,
      nowMs,
    ),
  );
  add(parseUsageProgressWindow("seven_day", "weekly", "Weekly", WEEK_MINS, data.seven_day, nowMs));
  add(
    parseUsageProgressWindow(
      claudeScopedWindowId("Sonnet"),
      "weekly",
      "Sonnet",
      WEEK_MINS,
      data.seven_day_sonnet,
      nowMs,
    ),
  );
  add(
    parseUsageProgressWindow(
      claudeScopedWindowId("Fable"),
      "weekly",
      "Fable",
      WEEK_MINS,
      data.seven_day_fable,
      nowMs,
    ),
  );
  add(
    parseUsageProgressWindow(
      claudeScopedWindowId("Opus"),
      "weekly",
      "Opus",
      WEEK_MINS,
      data.seven_day_opus,
      nowMs,
    ),
  );
  add(
    parseUsageProgressWindow("thirty_day", "monthly", "Monthly", undefined, data.thirty_day, nowMs),
  );
  if (windows.length === 0) {
    add(
      parseUsageProgressWindow(
        "primary",
        "session",
        "Session",
        SESSION_MINS,
        data.primary ?? data.primary_window,
        nowMs,
      ),
    );
    add(
      parseUsageProgressWindow(
        "secondary",
        "weekly",
        "Weekly",
        WEEK_MINS,
        data.secondary ?? data.secondary_window,
        nowMs,
      ),
    );
  }
  return windows;
}

const isJwtLike = (token: string): boolean => {
  const parts = token.split(".");
  return parts.length === 3 && parts.every((part) => part.length > 0);
};

const applyAdminAuth = (request: HttpClientRequest.HttpClientRequest, adminKey: string) =>
  isJwtLike(adminKey)
    ? HttpClientRequest.setHeader(request, "Authorization", `Bearer ${adminKey}`)
    : HttpClientRequest.setHeader(request, "x-api-key", adminKey);

const extractAdminAccountsList = (
  payload: unknown,
): { readonly items: ReadonlyArray<Record<string, unknown>>; readonly total?: number } => {
  if (Array.isArray(payload)) {
    return {
      items: payload
        .map(asRecord)
        .filter((entry): entry is Record<string, unknown> => entry !== undefined),
    };
  }
  const root = asRecord(payload);
  if (!root) return { items: [] };
  const data = asRecord(root.data);
  const rawItems =
    (Array.isArray(data?.items) ? data.items : undefined) ??
    (Array.isArray(root.items) ? root.items : undefined) ??
    (Array.isArray(root.data) ? root.data : undefined) ??
    (Array.isArray(data?.accounts) ? data.accounts : undefined) ??
    (Array.isArray(root.accounts) ? root.accounts : undefined) ??
    [];
  const total = asFiniteNumber(data?.total) ?? asFiniteNumber(root.total);
  return {
    items: rawItems
      .map(asRecord)
      .filter((entry): entry is Record<string, unknown> => entry !== undefined),
    ...(total !== undefined ? { total } : {}),
  };
};

const decodeJsonUnknown = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const readLocalClaudeSub2ApiConfig = Effect.fn("sub2apiApi.readLocalClaudeConfig")(function* () {
  const fsOpt = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathOpt = yield* Effect.serviceOption(Path.Path);
  const env = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;

  let baseUrl = asString(env.ANTHROPIC_BASE_URL);
  let authToken = asString(env.ANTHROPIC_AUTH_TOKEN) ?? asString(env.ANTHROPIC_API_KEY);

  if (Option.isSome(fsOpt) && Option.isSome(pathOpt)) {
    const configDir = asString(env.CLAUDE_CONFIG_DIR) ?? pathOpt.value.join(home, ".claude");
    const settingsPath = pathOpt.value.join(configDir, "settings.json");
    const raw = yield* fsOpt.value
      .readFileString(settingsPath)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (raw) {
      const parsed = asRecord(Option.getOrUndefined(decodeJsonUnknown(raw)));
      const settingsEnv = asRecord(parsed?.env);
      baseUrl = baseUrl ?? asString(settingsEnv?.ANTHROPIC_BASE_URL);
      authToken =
        authToken ??
        asString(settingsEnv?.ANTHROPIC_AUTH_TOKEN) ??
        asString(settingsEnv?.ANTHROPIC_API_KEY);
    }
  }

  return {
    ...(baseUrl ? { baseUrl } : {}),
    ...(authToken ? { authToken } : {}),
  } satisfies LocalClaudeSub2ApiConfig;
});

const parseSub2ApiUsagePayload = (
  payload: unknown,
  nowMs: number,
): {
  readonly summary: Sub2ApiUsageSummary;
  readonly quotaAccounts: ReadonlyArray<typeof HttpQuotaAccount.Type>;
} | null => {
  const root = asRecord(payload);
  if (!root) return null;
  const data = asRecord(root.data) ?? root;
  const usage = asRecord(data.usage);
  const mode = asString(data.mode);
  const planName = asString(data.planName) ?? asString(data.plan_name);
  const balance = asFiniteNumber(data.balance);
  const remaining = asFiniteNumber(data.remaining);
  const unit = asString(data.unit);
  const rpm = asFiniteNumber(usage?.rpm);
  const tpm = asFiniteNumber(usage?.tpm);
  const today = parseUsagePeriod(usage?.today);
  const total = parseUsagePeriod(usage?.total);
  const dailyUsage = parseDailyUsage(data.daily_usage);
  const modelStats = parseModelStats(data.model_stats);
  const quotaAccounts = parseKeyQuotaWindows(data, nowMs);

  const summary: Sub2ApiUsageSummary = {
    ...(mode ? { mode } : {}),
    ...(planName ? { planName } : {}),
    ...(balance !== undefined ? { balance } : {}),
    ...(remaining !== undefined ? { remaining } : {}),
    ...(unit ? { unit } : {}),
    ...(rpm !== undefined ? { rpm } : {}),
    ...(tpm !== undefined ? { tpm } : {}),
    ...(today ? { today } : {}),
    ...(total ? { total } : {}),
    ...(dailyUsage ? { dailyUsage } : {}),
    ...(modelStats ? { modelStats } : {}),
  };

  return { summary, quotaAccounts };
};

export const makeSub2Api = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;

  const getJsonResponse = Effect.fn("sub2apiApi.getJsonResponse")(function* (
    request: HttpClientRequest.HttpClientRequest,
  ) {
    // Enforce REQUEST_TIMEOUT across both HTTP connect/headers AND response body JSON parsing (P1-8).
    const fullResult = yield* http.execute(request).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.flatMap((response) =>
        response.json.pipe(
          Effect.result,
          Effect.map((bodyResult) => ({ status: response.status, bodyResult })),
        ),
      ),
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.result,
    );
    if (fullResult._tag === "Failure") {
      return { ok: false as const, status: undefined, message: undefined };
    }
    const { status, bodyResult } = fullResult.success;
    const body = bodyResult._tag === "Success" ? bodyResult.success : undefined;
    if (status >= 200 && status < 300) {
      if (bodyResult._tag === "Failure") {
        return { ok: false as const, status, message: "Invalid JSON response." };
      }
      return { ok: true as const, status, body };
    }
    return { ok: false as const, status, message: undefined };
  });

  const formatHttpError = (
    fallback: string,
    status: number | undefined,
    message: string | undefined,
  ) => {
    if (status === 401 || status === 403)
      return `${fallback} (HTTP ${status}: authentication failed)`;
    if (status === 429) return `${fallback} (HTTP 429: rate limited)`;
    if (status !== undefined && status >= 500)
      return `${fallback} (HTTP ${status}: upstream server error)`;
    if (status !== undefined && message) return `${fallback} (HTTP ${status}: ${message})`;
    if (status !== undefined) return `${fallback} (HTTP ${status})`;
    return `${fallback} (request timed out or network unreachable)`;
  };

  const readUsageEndpoint = Effect.fn("sub2apiApi.readUsageEndpoint")(function* (
    baseUrl: string,
    apiKey: string,
    nowMs: number,
  ) {
    const request = HttpClientRequest.get(`${baseUrl}/v1/usage`).pipe(
      HttpClientRequest.setHeader("Accept", "application/json"),
      HttpClientRequest.setHeader("Authorization", `Bearer ${apiKey}`),
    );
    const result = yield* getJsonResponse(request);
    if (!result.ok) {
      return {
        error: formatHttpError("Could not read sub2api /v1/usage", result.status, result.message),
      } as const;
    }
    const parsed = parseSub2ApiUsagePayload(result.body, nowMs);
    if (!parsed) {
      return { error: "sub2api /v1/usage returned an unexpected response." } as const;
    }
    return { summary: parsed.summary, quotaAccounts: parsed.quotaAccounts } as const;
  });

  const fetchAdminAccountEntries = Effect.fn("sub2apiApi.fetchAdminAccountEntries")(function* (
    baseUrl: string,
    adminKey: string,
  ) {
    const allItems: Record<string, unknown>[] = [];
    let truncatedBeyondPageCap = false;
    for (let page = 1; page <= ADMIN_MAX_PAGES; page += 1) {
      const request = applyAdminAuth(
        HttpClientRequest.get(
          `${baseUrl}/api/v1/admin/accounts?page=${page}&page_size=${ADMIN_ACCOUNT_PAGE_SIZE}`,
        ).pipe(HttpClientRequest.setHeader("Accept", "application/json")),
        adminKey,
      );
      const pageResult = yield* getJsonResponse(request);
      if (!pageResult.ok) {
        return {
          entries: [] as ReadonlyArray<{
            readonly rawId: string;
            readonly canonicalId: string;
            readonly displayName: string;
            readonly driver: ProviderDriverKind;
            readonly email: string | undefined;
            readonly plan: string | undefined;
            readonly name: string | undefined;
            readonly embeddedUsage: unknown;
          }>,
          unreadProviders: [] as ReadonlyArray<string>,
          truncatedBeyondPageCap: false,
          error: formatHttpError(
            page === 1
              ? "Could not read sub2api admin accounts"
              : `Could not read sub2api admin accounts (page ${page} failed)`,
            pageResult.status,
            pageResult.message,
          ),
        } as const;
      }
      const extracted = extractAdminAccountsList(pageResult.body);
      allItems.push(...extracted.items);
      if (
        extracted.items.length < ADMIN_ACCOUNT_PAGE_SIZE ||
        (extracted.total !== undefined && allItems.length >= extracted.total)
      ) {
        break;
      }
      if (page === ADMIN_MAX_PAGES) {
        truncatedBeyondPageCap = true;
      }
    }

    const unreadProviders = new Set<string>();
    const entries: Array<{
      readonly rawId: string;
      readonly canonicalId: string;
      readonly displayName: string;
      readonly driver: ProviderDriverKind;
      readonly email: string | undefined;
      readonly plan: string | undefined;
      readonly name: string | undefined;
      readonly embeddedUsage: unknown;
    }> = [];

    for (const item of allItems) {
      const status = asString(item.status)?.toLowerCase();
      if (
        status === "disabled" ||
        status === "inactive" ||
        item.disabled === true ||
        item.enabled === false
      ) {
        continue;
      }
      const rawIdVal = item.id;
      const rawId =
        typeof rawIdVal === "number" && Number.isFinite(rawIdVal)
          ? String(rawIdVal)
          : asString(rawIdVal);
      if (!rawId) continue;

      const driver = mapPlatformToDriver(item.platform ?? item.provider ?? item.type);
      if (!driver) {
        const label = asString(item.platform ?? item.provider ?? item.type);
        if (label) unreadProviders.add(label);
        continue;
      }
      const extra = asRecord(item.extra);
      const name = asString(item.name) ?? asString(item.label);
      const email =
        asString(item.email) ??
        asString(extra?.email) ??
        (name && name.includes("@") ? name : undefined);
      const plan =
        asString(item.subscription_tier) ??
        asString(item.plan) ??
        asString(extra?.plan) ??
        asString(item.type);
      const canonicalId = name && !email ? name : `account-${rawId}`;
      const displayName = name ?? email ?? canonicalId;
      entries.push({
        rawId,
        canonicalId,
        displayName,
        driver,
        email,
        plan,
        name,
        embeddedUsage: item.usage ?? item.rate_limits ?? item.rate_limit,
      });
    }

    return {
      entries,
      unreadProviders: [...unreadProviders].sort(),
      truncatedBeyondPageCap,
      error: undefined,
    } as const;
  });

  const readAdminAccounts = Effect.fn("sub2apiApi.readAdminAccounts")(function* (
    baseUrl: string,
    adminKey: string,
    checkedAt: string,
    nowMs: number,
    selectedAccountIds?: ReadonlyArray<string>,
  ) {
    const fetched = yield* fetchAdminAccountEntries(baseUrl, adminKey);
    if (fetched.error !== undefined) {
      return {
        accounts: [] as ReadonlyArray<UsageLimitSourceAccount>,
        unreadProviders: [] as ReadonlyArray<string>,
        error: fetched.error,
      } as const;
    }

    const allowedSet =
      selectedAccountIds !== undefined
        ? new Set(selectedAccountIds.map((entry) => entry.trim().toLowerCase()).filter(Boolean))
        : null;

    const activeEntries =
      allowedSet === null
        ? fetched.entries
        : fetched.entries.filter((entry) => {
            const candidates = [
              entry.canonicalId,
              entry.rawId,
              `account-${entry.rawId}`,
              entry.name,
              entry.email,
            ];
            return candidates.some(
              (candidate) => candidate !== undefined && allowedSet.has(candidate.toLowerCase()),
            );
          });

    const accounts = yield* Effect.forEach(
      activeEntries,
      (entry) =>
        Effect.gen(function* () {
          const request = applyAdminAuth(
            HttpClientRequest.get(
              `${baseUrl}/api/v1/admin/accounts/${encodeURIComponent(entry.rawId)}/usage`,
            ).pipe(HttpClientRequest.setHeader("Accept", "application/json")),
            adminKey,
          );
          const usageResult = yield* getJsonResponse(request);
          const windows = usageResult.ok
            ? parseAdminAccountUsageWindows(usageResult.body, nowMs)
            : parseAdminAccountUsageWindows(entry.embeddedUsage, nowMs);
          const usageLimits =
            windows.length > 0
              ? makeUsageLimits({ checkedAt, windows })
              : !usageResult.ok
                ? makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" })
                : makeUsageLimits({ checkedAt, windows: [] });
          return {
            id: entry.canonicalId,
            driver: entry.driver,
            ...(entry.email ? { email: entry.email } : {}),
            ...(entry.plan ? { plan: entry.plan } : {}),
            usageLimits,
          } satisfies UsageLimitSourceAccount;
        }),
      { concurrency: ADMIN_USAGE_CONCURRENCY },
    );

    return {
      accounts,
      unreadProviders: fetched.unreadProviders,
      error: fetched.truncatedBeyondPageCap
        ? `sub2api admin account list exceeded ${ADMIN_MAX_PAGES * ADMIN_ACCOUNT_PAGE_SIZE} accounts; quota totals are truncated.`
        : undefined,
    } as const;
  });

  const discoverAccounts = Effect.fn("sub2apiApi.discoverAccounts")(function* (
    input: Sub2ApiDiscoverInput,
  ) {
    const localClaude = yield* readLocalClaudeSub2ApiConfig();
    const rawUrl = input.url.trim() === "auto" ? (localClaude.baseUrl ?? "") : input.url.trim();
    const parsedUrl = normalizeBaseUrl(rawUrl);
    if (!parsedUrl) {
      return {
        accounts: [],
        error:
          input.url.trim() === "auto"
            ? "Could not detect ANTHROPIC_BASE_URL in local Claude Code settings."
            : "Invalid sub2api URL.",
      } satisfies Sub2ApiDiscoverResult;
    }
    const adminKey = input.adminKey.trim();
    if (!adminKey) {
      return {
        accounts: [],
        error: "Enter an Admin API key first to load accounts from sub2api.",
      } satisfies Sub2ApiDiscoverResult;
    }
    const fetched = yield* fetchAdminAccountEntries(parsedUrl.baseUrl, adminKey);
    if (fetched.error !== undefined) {
      return {
        accounts: [],
        error: fetched.error,
      } satisfies Sub2ApiDiscoverResult;
    }
    const accounts: Array<Sub2ApiDiscoveredAccount> = fetched.entries.map((entry) => ({
      id: entry.canonicalId,
      name: entry.displayName,
      driver: entry.driver,
      ...(entry.email ? { email: entry.email } : {}),
      ...(entry.plan ? { plan: entry.plan } : {}),
    }));
    return {
      accounts,
      ...(fetched.truncatedBeyondPageCap
        ? {
            error: `sub2api admin account list exceeded ${ADMIN_MAX_PAGES * ADMIN_ACCOUNT_PAGE_SIZE} accounts; list is truncated.`,
          }
        : {}),
    } satisfies Sub2ApiDiscoverResult;
  });

  const readSource = Effect.fn("sub2apiApi.readSource")(function* (input: Sub2ApiSourceInput) {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const checkedAt = DateTime.formatIso(now);

    const localClaude = yield* readLocalClaudeSub2ApiConfig();
    const rawUrl = input.url.trim() === "auto" ? (localClaude.baseUrl ?? "") : input.url.trim();
    const parsedUrl = normalizeBaseUrl(rawUrl);
    if (!parsedUrl) {
      return {
        accounts: [],
        error:
          input.url.trim() === "auto"
            ? "Could not detect ANTHROPIC_BASE_URL in local Claude Code settings."
            : "Invalid sub2api URL.",
      } as Sub2ApiReadResult;
    }

    const { origin, baseUrl } = parsedUrl;
    const localParsed = localClaude.baseUrl ? normalizeBaseUrl(localClaude.baseUrl) : undefined;
    const apiKey =
      input.apiKey.trim() || (localParsed?.origin === origin ? (localClaude.authToken ?? "") : "");
    const adminKey = input.adminKey.trim();

    if (!apiKey && !adminKey) {
      return {
        resolvedBaseUrl: baseUrl,
        origin,
        endpoint: baseUrl,
        accounts: [],
        error: "Configure a sub2api API key or Admin API key (or match local Claude settings).",
      } as Sub2ApiReadResult;
    }

    const [usageRes, adminRes] = yield* Effect.all(
      [
        apiKey ? readUsageEndpoint(baseUrl, apiKey, nowMs) : Effect.succeed(null),
        adminKey
          ? readAdminAccounts(baseUrl, adminKey, checkedAt, nowMs, input.selectedAccountIds)
          : Effect.succeed(null),
      ],
      { concurrency: 2 },
    );

    const accounts = adminRes?.accounts ?? [];
    const unreadProviders = adminRes?.unreadProviders ?? [];
    const quotaAccounts = usageRes && "quotaAccounts" in usageRes ? usageRes.quotaAccounts : [];
    const usageError = usageRes && "error" in usageRes ? usageRes.error : undefined;
    const poolError = adminRes?.error;

    const baseSummary = usageRes && "summary" in usageRes ? usageRes.summary : undefined;
    const sub2apiSummary: Sub2ApiUsageSummary | undefined =
      baseSummary || poolError || usageError
        ? {
            ...baseSummary,
            ...(poolError ? { poolError } : {}),
            ...(usageError ? { usageError } : {}),
          }
        : undefined;

    const totalFailure =
      !baseSummary && accounts.length === 0 && quotaAccounts.length === 0
        ? (usageError ?? poolError)
        : undefined;

    return {
      resolvedBaseUrl: baseUrl,
      origin,
      endpoint: baseUrl,
      accounts,
      ...(quotaAccounts.length > 0 ? { quotaAccounts } : {}),
      ...(sub2apiSummary ? { sub2apiSummary } : {}),
      ...(unreadProviders.length > 0 ? { unreadProviders } : {}),
      ...(totalFailure ? { error: totalFailure } : {}),
    } satisfies Sub2ApiReadResult;
  });

  return { readSource, discoverAccounts };
});
