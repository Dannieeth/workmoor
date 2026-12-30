import type { EnvironmentThreadShell } from "@t6tools/client-runtime/state/models";
import { scopedThreadKey, scopeThreadRef } from "@t6tools/client-runtime/environment";
import { groupIconFallbacks } from "@t6tools/client-runtime/state/project-grouping";
import type { ContextMenuSource } from "@t6tools/contracts/ipc";
import { ChevronDownIcon, PinIcon } from "lucide-react";
import { msg, useGT, useMessages } from "gt-react";
import { memo, useState } from "react";

import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { contextMenuSourceOf } from "../../contextMenuSource";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useUiStateStore } from "../../uiStateStore";
import { resolveSidebarFolderDot, resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { ProjectFavicon } from "../ProjectFavicon";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const PROJECT_DRAG_TYPE = "application/x-t6-project-folder";

const FOLDER_DOT_CLASS_NAME = {
  attention: "bg-warning",
  failed: "bg-error",
  unread: "bg-success",
  working: "bg-info",
} as const;

const FOLDER_DOT_LABEL = {
  attention: msg({ context: "project folder status, read after its name" })`, needs you`,
  failed: msg({ context: "project folder status, read after its name" })`, failed`,
  unread: msg({ context: "project folder status, read after its name" })`, done`,
  working: msg({ context: "project folder status, read after its name" })`, working`,
} as const;

function folderSection(group: SidebarProjectSnapshot) {
  return group.archived ? "archived" : group.pinned ? "pinned" : "open";
}

/** The folder's sidebar tree row; its thread rows name it as their parent. */
export function sidebarFolderRowId(projectKey: string) {
  return `folder:${projectKey}`;
}

/**
 * A project workspace entry in the sidebar. Clicking the project opens its main
 * coordinator thread; clicking the trailing chevron expands or collapses its worker threads.
 */
export const SidebarProjectFolderHeader = memo(function SidebarProjectFolderHeader(props: {
  group: SidebarProjectSnapshot;
  collapsed: boolean;
  isCoordinatorActive: boolean;
  hiddenThreads: readonly EnvironmentThreadShell[];
  onDragProject: ((key: string | null) => void) | undefined;
  draggedProject: SidebarProjectSnapshot | undefined;
  onDropProject: (group: SidebarProjectSnapshot) => void;
  onToggle: (group: SidebarProjectSnapshot) => void;
  onOpenWorkspace: (group: SidebarProjectSnapshot) => void;
  onContextMenu: (
    group: SidebarProjectSnapshot,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { group, collapsed, isCoordinatorActive, hiddenThreads } = props;
  const [dragOver, setDragOver] = useState(false);
  const [cutOffName, setCutOffName] = useState<string | null>(null);
  const canDrop =
    props.onDragProject &&
    props.draggedProject &&
    props.draggedProject !== group &&
    folderSection(props.draggedProject) === folderSection(group);
  if (dragOver && !canDrop) setDragOver(false);
  const rowId = sidebarFolderRowId(group.projectKey);
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const hasHiddenThreads = hiddenThreads.length > 0;
  const dot = hasHiddenThreads
    ? resolveSidebarFolderDot(
        hiddenThreads.map((thread) => ({
          ...thread,
          lastVisitedAt: resolveThreadLastVisitedAt(
            thread.lastVisitedAt,
            localLastVisitedAtById[
              scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))
            ],
          ),
        })),
      )
    : null;
  const hasCount = collapsed && hiddenThreads.length > 0;
  return (
    <li
      data-testid="sidebar-project-folder"
      className="group/project-folder relative mt-2 list-none first:mt-0"
    >
      <div
        data-thread-move-over={dragOver ? "" : undefined}
        data-active={isCoordinatorActive ? "true" : undefined}
        draggable={!!props.onDragProject}
        onDragStart={(event) => {
          event.dataTransfer.setData(PROJECT_DRAG_TYPE, "");
          event.dataTransfer.effectAllowed = "move";
          props.onDragProject?.(group.projectKey);
        }}
        onDragEnd={() => props.onDragProject?.(null)}
        onDragOver={(event) => {
          if (!canDrop || !event.dataTransfer.types.includes(PROJECT_DRAG_TYPE)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
          setDragOver(true);
        }}
        onDragLeave={(event) => {
          if (
            event.relatedTarget instanceof Node &&
            event.currentTarget.contains(event.relatedTarget)
          )
            return;
          setDragOver(false);
        }}
        onDrop={(event) => {
          if (!canDrop || !event.dataTransfer.types.includes(PROJECT_DRAG_TYPE)) return;
          event.preventDefault();
          setDragOver(false);
          props.onDropProject(group);
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          props.onContextMenu(
            group,
            { x: event.clientX, y: event.clientY },
            contextMenuSourceOf(event),
          );
        }}
        className={cn(
          "flex h-8 w-full items-center rounded-(--control-radius) transition-colors hover:bg-sidebar-row-hover data-thread-move-over:bg-sidebar-row-hover data-thread-move-over:ring-1 data-thread-move-over:ring-inset data-thread-move-over:ring-primary/70",
          isCoordinatorActive &&
            "bg-sidebar-row-active text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70",
        )}
      >
        <button
          type="button"
          data-sidebar-row={rowId}
          data-project-folder={group.projectKey}
          aria-current={isCoordinatorActive ? "page" : undefined}
          onClick={() => props.onOpenWorkspace(group)}
          className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-l-(--control-radius) pl-(--sidebar-row-content-inset) pr-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <ProjectFavicon
            project={group}
            fallbackProjects={groupIconFallbacks(group.memberProjects, group)}
            className="pointer-events-none size-4 shrink-0"
          />
          <SharedTooltipTrigger
            render={
              <span
                ref={(name) => {
                  if (name === null) return;
                  return observeResize(name, () =>
                    setCutOffName(name.scrollWidth > name.clientWidth ? group.displayName : null),
                  );
                }}
                className={cn(
                  "min-w-0 flex-1 truncate text-sm font-medium",
                  isCoordinatorActive ? "text-sidebar-foreground" : "text-sidebar-foreground/90",
                )}
                dir={textDirection(group.displayName)}
              />
            }
            label={group.displayName}
            align="start"
            disabled={cutOffName !== group.displayName}
          >
            {group.displayName}
          </SharedTooltipTrigger>
          {group.pinned ? (
            <PinIcon
              aria-label={gt`Pinned`}
              role="img"
              className="size-3 shrink-0 text-sidebar-muted-foreground"
            />
          ) : null}
          {dot ? (
            <span className={cn("size-1.5 shrink-0 rounded-full", FOLDER_DOT_CLASS_NAME[dot])}>
              <span className="sr-only">{m(FOLDER_DOT_LABEL[dot])}</span>
            </span>
          ) : null}
        </button>
        <button
          type="button"
          aria-expanded={!collapsed}
          aria-label={
            collapsed
              ? gt`Expand worker threads for ${{ project: group.displayName }}`
              : gt`Collapse worker threads for ${{ project: group.displayName }}`
          }
          onClick={(event) => {
            event.stopPropagation();
            props.onToggle(group);
          }}
          className="flex h-full shrink-0 cursor-pointer items-center gap-1 rounded-r-(--control-radius) pl-1 pr-(--sidebar-row-content-inset) text-sidebar-muted-foreground outline-none hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {hasCount ? <span className="text-xs tabular-nums">{hiddenThreads.length}</span> : null}
          <ChevronDownIcon
            aria-hidden
            className={cn("size-3 shrink-0 transition-transform", collapsed && "-rotate-90")}
          />
        </button>
      </div>
    </li>
  );
});
