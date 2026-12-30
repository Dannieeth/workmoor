import type { ProjectWorker } from "@t6tools/client-runtime/state/project-devices";
import { EnvironmentId, ThreadId, RunId } from "@t6tools/contracts/baseSchemas";
import type { ProjectTask } from "@t6tools/contracts/projectTask";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { ProjectThreadList } from "./ProjectThreadsPanel";

it("shows linked artifacts and searchable task summaries, then moves a worker through resolution and reopening", async () => {
  const open = vi.fn();
  const environmentId = EnvironmentId.make("home");
  const design = ThreadId.make("Design");
  function Panel({ historyOnly = false }: { historyOnly?: boolean }) {
    const [settled, setSettled] = useState(false);
    const workers: ProjectWorker[] = ["Building", "Broken", "Design", "History"].map((title) => ({
      environmentId,
      deviceLabel: null,
      thread: {
        id: ThreadId.make(title),
        title:
          title === "Building"
            ? "Implement Issue 2 (UI): **Building**"
            : title === "Broken"
              ? "[Image: screen.png] Research: Broken"
              : title,
        latestVisibleMessage: {
          role: "assistant",
          text:
            title === "Building"
              ? "正在检查导出。"
              : title === "Broken"
                ? "导出失败，等待重试。"
                : "Earlier progress",
        },
        activeRunId: title === "Building" ? RunId.make("run") : null,
        status: title === "Broken" ? "failed" : "idle",
        pendingRuntimeRequest: null,
        branch: "main",
        settledOverride: title === "History" || (title === design && settled) ? "settled" : null,
      } as ProjectWorker["thread"],
    }));
    return (
      <ProjectThreadList
        workers={historyOnly ? workers.slice(-1) : workers}
        busyId={null}
        tasks={[
          {
            workerThreadId: ThreadId.make("Building"),
            objective: "Initial objective",
          } as ProjectTask,
          {
            workerThreadId: design,
            resultSummary: "  Finished\nwireframes ",
            objective: "Draft",
          } as ProjectTask,
        ]}
        files={
          historyOnly
            ? []
            : [
                {
                  kind: "artifact",
                  id: "a",
                  name: "layout.html",
                  mimeType: "text/html",
                  byteLength: 12,
                  sourceThreadId: design,
                  updatedAt: "2026-01-01T00:00:00Z",
                },
              ]
        }
        actions={{
          canOperate: true,
          onOpenContext: open,
          onOpenBeside: vi.fn(),
          onOpenInMain: vi.fn(),
          onStop: vi.fn(),
          onRelease: vi.fn(),
          onHandBack: undefined,
          onSetResolved: (worker, value) => {
            expect(worker.thread.id).toBe(design);
            setSettled(value);
          },
        }}
      />
    );
  }
  await using screen = await render(<Panel />);
  const button = (name: string) => screen.getByRole("button", { name, exact: true });
  for (const name of ["Running · 1", "Needs you · 1", "Idle · 1", "Artifacts"]) {
    await expect.element(button(name)).toHaveAttribute("aria-expanded", "true");
  }
  await expect.element(button("Resolved · 1")).toHaveAttribute("aria-expanded", "false");
  await expect.element(button("History")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Task ledger")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Finished wireframes")).toBeVisible();
  await expect.element(button("Building")).toBeVisible();
  await expect.element(button("Broken")).toBeVisible();
  await expect.element(screen.getByText("正在检查导出。")).toBeVisible();
  await expect.element(screen.getByText("导出失败，等待重试。")).toBeVisible();
  expect(button("layout.html").elements()).toHaveLength(2);
  await button("Artifacts").click();
  await button("layout.html").click();
  expect(open).toHaveBeenCalledOnce();
  const search = screen.getByPlaceholder("Search threads");
  await search.fill("WIRE");
  await expect.element(button("Design")).toBeVisible();
  await expect.element(button("Broken")).not.toBeInTheDocument();
  await search.fill("hist");
  await expect.element(button("History")).toBeVisible();
  await search.fill("missing");
  await expect.element(screen.getByText("No matching threads")).toBeVisible();
  await search.fill("Design");
  await button("Settle").click();
  await expect.element(button("Idle · 1")).not.toBeInTheDocument();
  await expect.element(button("Resolved · 1")).toBeVisible();
  await button("Reopen").click();
  await expect.element(button("Idle · 1")).toBeVisible();
  await search.fill("");
  await screen.rerender(<Panel historyOnly />);
  await expect.element(button("Resolved · 1")).toHaveAttribute("aria-expanded", "false");
  await expect.element(button("Artifacts")).not.toBeInTheDocument();
  await expect.element(screen.getByText("No project worker threads yet")).not.toBeInTheDocument();
});
