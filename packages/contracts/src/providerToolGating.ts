import * as Schema from "effect/Schema";
import type { ProviderDriverKind } from "./providerInstance.ts";

/**
 * Honest Layer-2 tool-gating enforcement level per provider adapter.
 * When a project requires hard tool gating (`requireEnforcedToolGating`), dispatch refuses
 * providers below `enforced` rather than silently downgrading.
 */
export const ProviderToolGatingLevel = Schema.Literals([
  "enforced",
  "guardrail",
  "native-only",
  "observe",
]);
export type ProviderToolGatingLevel = typeof ProviderToolGatingLevel.Type;

export const ProviderToolGatingCapability = Schema.Struct({
  driver: Schema.String,
  level: ProviderToolGatingLevel,
  supportsReadOnlySandbox: Schema.Boolean,
  supportsToolOverrides: Schema.Boolean,
  summary: Schema.String,
});
export type ProviderToolGatingCapability = typeof ProviderToolGatingCapability.Type;

const CAPABILITY_BY_DRIVER: Readonly<Record<string, ProviderToolGatingCapability>> = {
  claudeAgent: {
    driver: "claudeAgent",
    level: "enforced",
    supportsReadOnlySandbox: true,
    supportsToolOverrides: true,
    summary: "Supports enforced read-only sandbox and explicit tool/MCP overrides.",
  },
  pi: {
    driver: "pi",
    level: "enforced",
    supportsReadOnlySandbox: true,
    supportsToolOverrides: true,
    summary: "Supports enforced extension-level tool gating and MCP overrides.",
  },
  codex: {
    driver: "codex",
    level: "guardrail",
    supportsReadOnlySandbox: true,
    supportsToolOverrides: true,
    summary: "Provides sandbox and approval guardrails without arbitrary PreToolUse hooks.",
  },
  opencode: {
    driver: "opencode",
    level: "guardrail",
    supportsReadOnlySandbox: false,
    supportsToolOverrides: true,
    summary: "Provides approval guardrails without hard PreToolUse tool gating.",
  },
  antigravity: {
    driver: "antigravity",
    level: "native-only",
    supportsReadOnlySandbox: false,
    supportsToolOverrides: false,
    summary: "Uses native provider tool policy only; cannot enforce Workmoor Layer-2 tool gates.",
  },
  acpRegistry: {
    driver: "acpRegistry",
    level: "observe",
    supportsReadOnlySandbox: false,
    supportsToolOverrides: false,
    summary: "Generic ACP adapter observes tool calls without enforcing PreToolUse gates.",
  },
  replay: {
    driver: "replay",
    level: "enforced",
    supportsReadOnlySandbox: true,
    supportsToolOverrides: true,
    summary: "Deterministic replay test harness.",
  },
};

export function resolveProviderToolGatingCapability(
  driver: ProviderDriverKind | string,
): ProviderToolGatingCapability {
  return (
    CAPABILITY_BY_DRIVER[driver] ?? {
      driver,
      level: "observe",
      supportsReadOnlySandbox: false,
      supportsToolOverrides: false,
      summary: "Provider only exposes observational tool events without enforced gating.",
    }
  );
}

export function satisfiesHardToolGating(driver: ProviderDriverKind | string): boolean {
  return resolveProviderToolGatingCapability(driver).level === "enforced";
}
