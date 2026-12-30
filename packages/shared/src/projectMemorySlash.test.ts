import { describe, expect, it } from "vite-plus/test";

import { parseMemorySlashCommand } from "./projectMemorySlash.ts";

describe("parseMemorySlashCommand", () => {
  it("opens memory panel on bare /memory", () => {
    expect(parseMemorySlashCommand("/memory")).toEqual({ action: "open" });
    expect(parseMemorySlashCommand("  /MEMORY  ")).toEqual({ action: "open" });
  });

  it("ignores non-memory commands and normal text", () => {
    expect(parseMemorySlashCommand("/memory-extra")).toBeNull();
    expect(parseMemorySlashCommand("please remember /memory")).toBeNull();
  });

  it("extracts title and summary from colon syntax (English & Chinese)", () => {
    expect(parseMemorySlashCommand("/memory Auth rule: Always use Bearer header")).toEqual({
      action: "save",
      title: "Auth rule",
      summary: "Always use Bearer header",
      content: "Always use Bearer header",
    });

    expect(
      parseMemorySlashCommand(
        "/memory 数据库约定：所有任务表使用复合主键\n补充说明：按 project_id 隔离",
      ),
    ).toEqual({
      action: "save",
      title: "数据库约定",
      summary: "所有任务表使用复合主键",
      content: "所有任务表使用复合主键\n\n补充说明：按 project_id 隔离",
    });
  });

  it("handles plain single-line notes", () => {
    expect(parseMemorySlashCommand("/memory Use vp run check instead of vp lint")).toEqual({
      action: "save",
      title: "Use vp run check instead of vp lint",
      summary: "Use vp run check instead of vp lint",
      content: "Use vp run check instead of vp lint",
    });
  });
});
