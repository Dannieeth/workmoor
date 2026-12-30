import { describe, expect, it } from "vite-plus/test";

import {
  T6_MCP_TOOL_NAMES,
  resolveT6McpSummaryAction,
  resolveT6McpToolPresentation,
} from "./t6McpToolPresentation.ts";

describe("resolveT6McpToolPresentation", () => {
  it("recognizes every Workmoor tool across provider prefixes and completion suffixes", () => {
    for (const tool of T6_MCP_TOOL_NAMES) {
      const presentation = resolveT6McpToolPresentation(tool);
      for (const prefix of [
        "mcp__t6-code__",
        "mcp__t6_code__",
        "mcp__t6code__",
        "T6-code.",
        "t6code.",
        "t6-code-direct.",
        "mcp__t6_code_direct__",
        "t6_code/",
        "t6code:",
        "mcp_t6-code_",
        "T6 Code ",
        "Workmoor ",
        "t6-code · ",
      ]) {
        expect(resolveT6McpToolPresentation(`${prefix}${tool} completed`), tool).toEqual(
          presentation,
        );
      }
      expect(resolveT6McpToolPresentation(`mcp__another-server__${tool}`), tool).toBeNull();
    }
  });
});

describe("resolveT6McpSummaryAction", () => {
  it("summarizes an action tool by the action each call ran", () => {
    expect(resolveT6McpSummaryAction("mcp__t6-code__t6_queue", { action: "list" })).toBe(
      "queue-list",
    );
    expect(resolveT6McpSummaryAction("t6_queue", { action: "edit" })).toBe("queue-edit");
    expect(resolveT6McpSummaryAction("t6_thread_transfer", { action: "status" })).toBe(
      "thread-transfers",
    );
    expect(resolveT6McpSummaryAction("t6_thread_configure", {})).toBe("thread-configuration");
    expect(
      resolveT6McpSummaryAction("t6_thread_configure", {
        toolName: "t6_thread_configure",
        args: { modelSelection: { provider: "codex", model: "gpt-5" } },
      }),
    ).toBe("thread-configure");
    expect(resolveT6McpSummaryAction("schedule_task", { scheduledTaskId: "task-1" })).toBe(
      "schedule-update",
    );
    expect(resolveT6McpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });
});
