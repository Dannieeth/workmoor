import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t6tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope, AuthTerminalOperateScope } from "@t6tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t6tools/contracts/baseSchemas";
import type { ProjectKnowledgeSearchHit } from "@t6tools/contracts/projectKnowledgeSearch";
import type {
  ProjectContextFileKind,
  ProjectContextSnapshot,
} from "@t6tools/contracts/projectContext";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT } from "gt-react";
import {
  BookOpenIcon,
  BrainIcon,
  FileTextIcon,
  PinIcon,
  PlusIcon,
  RefreshCwIcon,
  Trash2Icon,
  UploadIcon,
} from "lucide-react";
import { useRef, useEffect, useState } from "react";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentScope } from "../../state/session";
import { environmentThreadShells } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProjectArtifactRichPreview } from "./ProjectArtifactRichPreview";
import { ProjectContextInspectorCard } from "./ProjectContextInspectorCard";
import { ProjectKnowledgeSearchBar } from "./ProjectKnowledgeSearchBar";
import { ProjectLifecycleHooksCard } from "./ProjectLifecycleHooksCard";
import { ProjectMemoryCandidatesCard } from "./ProjectMemoryCandidatesCard";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ScrollArea } from "../ui/scroll-area";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";

type ContextTab = "instructions" | "memory" | "files";

function ProjectContextEntryPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly kind: "memory" | "knowledge" | "artifact";
  readonly id: string;
  readonly name: string;
  readonly onClose: () => void;
}) {
  const isHtml =
    props.kind === "artifact" &&
    (props.name.toLowerCase().endsWith(".html") || props.name.toLowerCase().endsWith(".htm"));
  const [viewMode, setViewMode] = useState<"preview" | "source">(isHtml ? "preview" : "source");
  const entryAtom = projectEnvironment.contextReadEntry({
    environmentId: props.environmentId,
    input: { projectId: props.projectId, kind: props.kind, id: props.id },
  });
  const result = useAtomValue(entryAtom);
  return (
    <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-muted/20 p-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 truncate text-xs font-medium text-foreground">{props.name}</span>
        <div className="flex shrink-0 items-center gap-1">
          {isHtml ? (
            <>
              <Button
                size="xs"
                variant={viewMode === "preview" ? "secondary" : "ghost"}
                onClick={() => setViewMode("preview")}
              >
                <T>Preview</T>
              </Button>
              <Button
                size="xs"
                variant={viewMode === "source" ? "secondary" : "ghost"}
                onClick={() => setViewMode("source")}
              >
                <T>Source</T>
              </Button>
            </>
          ) : null}
          <Button size="xs" variant="ghost" onClick={props.onClose}>
            <T>Close preview</T>
          </Button>
        </div>
      </div>
      {AsyncResult.isSuccess(result) ? (
        viewMode === "preview" ? (
          <ProjectArtifactRichPreview
            name={props.name}
            content={result.value.content}
            truncated={result.value.truncated}
          />
        ) : (
          <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words font-mono text-2xs text-foreground">
            {result.value.content}
          </pre>
        )
      ) : AsyncResult.isFailure(result) ? (
        <p className="text-xs text-destructive">
          <T>Could not load file content.</T>
        </p>
      ) : (
        <Spinner size="xs" />
      )}
    </div>
  );
}

export function ProjectContextPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}) {
  const { environmentId, projectId } = props;
  const gt = useGT();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canApproveHooks = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const queryAtom = projectEnvironment.contextRead({
    environmentId,
    input: { projectId },
  });
  const contextResult = useAtomValue(queryAtom);
  const updateInstructions = useAtomCommand(projectEnvironment.contextUpdateInstructions, {
    reportFailure: false,
  });
  const upsertMemory = useAtomCommand(projectEnvironment.contextUpsertMemory, {
    reportFailure: false,
  });
  const deleteMemory = useAtomCommand(projectEnvironment.contextDeleteMemory, {
    reportFailure: false,
  });
  const addFile = useAtomCommand(projectEnvironment.contextAddFile, { reportFailure: false });
  const removeFile = useAtomCommand(projectEnvironment.contextRemoveFile, { reportFailure: false });
  const candidatesAtom = projectEnvironment.memoryCandidatesList({
    environmentId,
    input: { projectId },
  });
  const candidatesResult = useAtomValue(candidatesAtom);
  const reviewCandidate = useAtomCommand(projectEnvironment.memoryCandidatesReview, {
    reportFailure: false,
  });
  const inspectAtom = projectEnvironment.contextInspect({
    environmentId,
    input: { projectId },
  });
  const inspectResult = useAtomValue(inspectAtom);
  const searchKnowledge = useAtomCommand(projectEnvironment.contextSearch, {
    reportFailure: false,
  });
  const hooksAtom = projectEnvironment.hooksList({
    environmentId,
    input: { projectId },
  });
  const hooksResult = useAtomValue(hooksAtom);
  const approveHook = useAtomCommand(projectEnvironment.hooksApprove, { reportFailure: false });
  const revokeHook = useAtomCommand(projectEnvironment.hooksRevoke, { reportFailure: false });
  const [busyCandidateId, setBusyCandidateId] = useState<string | null>(null);
  const [busyHookId, setBusyHookId] = useState<string | null>(null);
  const [searchingKb, setSearchingKb] = useState(false);
  const [searchHits, setSearchHits] = useState<ReadonlyArray<ProjectKnowledgeSearchHit> | null>(
    null,
  );

  const [tab, setTab] = useState<ContextTab>("instructions");
  const [snapshotOverride, setSnapshotOverride] = useState<ProjectContextSnapshot | null>(null);
  const [draftInstructions, setDraftInstructions] = useState<string | null>(null);
  const [draftGlobalInstructions, setDraftGlobalInstructions] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [newMemoryOpen, setNewMemoryOpen] = useState(false);
  const [memTitle, setMemTitle] = useState("");
  const [memSummary, setMemSummary] = useState("");
  const [memContent, setMemContent] = useState("");
  const [memPinned, setMemPinned] = useState(false);

  const [newFileOpen, setNewFileOpen] = useState(false);
  const [fileName, setFileName] = useState("");
  const [fileSummary, setFileSummary] = useState("");
  const [fileContent, setFileContent] = useState("");
  const [previewEntry, setPreviewEntry] = useState<{
    readonly kind: "memory" | "knowledge" | "artifact";
    readonly id: string;
    readonly name: string;
  } | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const environmentThreads = useAtomValue(
    environmentThreadShells.environmentThreadsAtom(environmentId),
  );
  const projectActivitySignature = environmentThreads
    .filter((thread) => thread.projectId === projectId && thread.deletedAt === null)
    .map(
      (thread) =>
        `${thread.id}:${thread.activeRunId ?? ""}:${DateTime.toEpochMillis(thread.updatedAt)}`,
    )
    .sort()
    .join("|");
  const lastActivityRef = useRef(projectActivitySignature);

  // oxlint-disable-next-line t6code/no-unreasoned-state-sync -- refreshes project context when coordinator or worker threads finish updating artifacts or memories
  useEffect(() => {
    if (lastActivityRef.current === projectActivitySignature) return;
    lastActivityRef.current = projectActivitySignature;
    setSnapshotOverride(null);
    appAtomRegistry.refresh(queryAtom);
  }, [projectActivitySignature, queryAtom]);

  const loadedSnapshot =
    snapshotOverride ?? (AsyncResult.isSuccess(contextResult) ? contextResult.value : null);
  const candidates = AsyncResult.isSuccess(candidatesResult)
    ? candidatesResult.value.candidates
    : [];
  const inspection = AsyncResult.isSuccess(inspectResult) ? inspectResult.value : null;
  const hooks = AsyncResult.isSuccess(hooksResult) ? hooksResult.value.hooks : [];

  const refresh = () => {
    setSnapshotOverride(null);
    appAtomRegistry.refresh(queryAtom);
    appAtomRegistry.refresh(candidatesAtom);
    appAtomRegistry.refresh(inspectAtom);
    appAtomRegistry.refresh(hooksAtom);
    if (previewEntry !== null) {
      const entryAtom = projectEnvironment.contextReadEntry({
        environmentId,
        input: { projectId, kind: previewEntry.kind, id: previewEntry.id },
      });
      appAtomRegistry.refresh(entryAtom);
    }
  };

  const handleKnowledgeSearch = async (query: string) => {
    setSearchingKb(true);
    const result = await searchKnowledge({
      environmentId,
      input: { projectId, query },
    });
    setSearchingKb(false);
    if (result._tag === "Success") {
      setSearchHits(result.value.hits);
    } else {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Knowledge search failed`,
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleApproveHook = async (hookId: string, commandSha256: string) => {
    setBusyHookId(hookId);
    const result = await approveHook({
      environmentId,
      input: { projectId, hookId, commandSha256 },
    });
    setBusyHookId(null);
    appAtomRegistry.refresh(hooksAtom);
    if (result._tag === "Success") {
      toastManager.add({ type: "success", title: gt`Lifecycle hook approved` });
    } else {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not approve lifecycle hook`,
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleRevokeHook = async (hookId: string) => {
    setBusyHookId(hookId);
    const result = await revokeHook({
      environmentId,
      input: { projectId, hookId },
    });
    setBusyHookId(null);
    appAtomRegistry.refresh(hooksAtom);
    if (result._tag === "Success") {
      toastManager.add({ type: "success", title: gt`Lifecycle hook approval revoked` });
    } else {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not revoke lifecycle hook`,
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleReviewCandidate = async (
    candidateId: string,
    decision: "approve" | "reject",
    pinned?: boolean,
  ) => {
    setBusyCandidateId(candidateId);
    const result = await reviewCandidate({
      environmentId,
      input: {
        projectId,
        candidateId,
        decision,
        ...(pinned === undefined ? {} : { pinned }),
      },
    });
    setBusyCandidateId(null);
    if (result._tag === "Success") {
      appAtomRegistry.refresh(candidatesAtom);
      appAtomRegistry.refresh(queryAtom);
      toastManager.add({
        type: "success",
        title: decision === "approve" ? gt`Memory approved` : gt`Memory candidate dismissed`,
      });
    } else {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not review memory candidate`,
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleSaveInstructions = async () => {
    if (!loadedSnapshot) return;
    if (draftInstructions === null && draftGlobalInstructions === null) return;
    setSaving(true);
    const result = await updateInstructions({
      environmentId,
      input: {
        projectId,
        ...(draftInstructions === null ? {} : { instructions: draftInstructions }),
        ...(draftGlobalInstructions === null
          ? {}
          : { globalInstructions: draftGlobalInstructions }),
      },
    });
    setSaving(false);
    if (result._tag === "Success") {
      setSnapshotOverride(result.value);
      setDraftInstructions(null);
      setDraftGlobalInstructions(null);
      toastManager.add({ type: "success", title: gt`Project instructions saved` });
    } else {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not save project instructions`,
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleToggleGlobal = async (checked: boolean) => {
    setSaving(true);
    const result = await updateInstructions({
      environmentId,
      input: { projectId, useGlobalContext: checked },
    });
    setSaving(false);
    if (result._tag === "Success") {
      setSnapshotOverride(result.value);
    }
  };

  const handleAddMemory = async () => {
    if (!memTitle.trim() || !memSummary.trim()) return;
    setSaving(true);
    const result = await upsertMemory({
      environmentId,
      input: {
        projectId,
        title: memTitle.trim(),
        summary: memSummary.trim(),
        content: memContent.trim() || memSummary.trim(),
        pinned: memPinned,
        source: "user",
      },
    });
    setSaving(false);
    if (result._tag === "Success") {
      setSnapshotOverride(result.value);
      setNewMemoryOpen(false);
      setMemTitle("");
      setMemSummary("");
      setMemContent("");
      setMemPinned(false);
    } else {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not save memory`,
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleTogglePinMemory = async (id: string) => {
    if (!loadedSnapshot) return;
    const entry = loadedSnapshot.memories.find((item) => item.id === id);
    if (!entry) return;
    const result = await upsertMemory({
      environmentId,
      input: {
        projectId,
        id: entry.id,
        title: entry.title,
        summary: entry.summary,
        content: entry.summary,
        pinned: !entry.pinned,
        source: entry.source,
      },
    });
    if (result._tag === "Success") setSnapshotOverride(result.value);
  };

  const handleDeleteMemory = async (id: string) => {
    const result = await deleteMemory({ environmentId, input: { projectId, id } });
    if (result._tag === "Success") {
      setSnapshotOverride(result.value);
      if (previewEntry?.id === id) setPreviewEntry(null);
    }
  };

  const handleAddFile = async () => {
    if (!fileName.trim() || !fileContent) return;
    setSaving(true);
    const result = await addFile({
      environmentId,
      input: {
        projectId,
        kind: "knowledge",
        name: fileName.trim(),
        content: fileContent,
        ...(fileSummary.trim() ? { summary: fileSummary.trim() } : {}),
      },
    });
    setSaving(false);
    if (result._tag === "Success") {
      setSnapshotOverride(result.value);
      setNewFileOpen(false);
      setFileName("");
      setFileSummary("");
      setFileContent("");
    } else {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not add knowledge file`,
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleUploadLocalFile = async (file: File | undefined) => {
    if (!file) return;
    const text = await file.text();
    const result = await addFile({
      environmentId,
      input: {
        projectId,
        kind: "knowledge",
        name: file.name,
        content: text,
        mimeType: file.type || undefined,
      },
    });
    if (result._tag === "Success") {
      setSnapshotOverride(result.value);
      toastManager.add({ type: "success", title: gt`Knowledge file uploaded` });
    } else {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not upload file`,
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleRemoveFile = async (kind: ProjectContextFileKind, id: string) => {
    const result = await removeFile({ environmentId, input: { projectId, kind, id } });
    if (result._tag === "Success") {
      setSnapshotOverride(result.value);
      if (previewEntry?.id === id) setPreviewEntry(null);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center justify-between gap-2 px-3 pt-2">
        <div className="flex items-center gap-1">
          <Button
            size="xs"
            variant={tab === "instructions" ? "secondary" : "ghost"}
            onClick={() => setTab("instructions")}
          >
            <BookOpenIcon />
            <T>Instructions</T>
          </Button>
          <Button
            size="xs"
            variant={tab === "memory" ? "secondary" : "ghost"}
            onClick={() => setTab("memory")}
          >
            <BrainIcon />
            <T>Memory</T>
            {loadedSnapshot ? (
              <Badge size="sm" variant="outline">
                {loadedSnapshot.memories.length}
              </Badge>
            ) : null}
          </Button>
          <Button
            size="xs"
            variant={tab === "files" ? "secondary" : "ghost"}
            onClick={() => setTab("files")}
          >
            <FileTextIcon />
            <T>Files</T>
            {loadedSnapshot ? (
              <Badge size="sm" variant="outline">
                {loadedSnapshot.files.length}
              </Badge>
            ) : null}
          </Button>
        </div>
        <Button size="icon-xs" variant="ghost-muted" aria-label={gt`Refresh`} onClick={refresh}>
          <RefreshCwIcon />
        </Button>
      </div>

      {!loadedSnapshot ? (
        AsyncResult.isFailure(contextResult) ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-4 text-center">
            <p className="text-xs text-destructive">
              <T>Could not load project context.</T>
            </p>
            <Button size="xs" variant="outline" onClick={refresh}>
              <T>Retry</T>
            </Button>
          </div>
        ) : (
          <div className="flex flex-1 items-center justify-center p-4">
            <Spinner size="sm" />
          </div>
        )
      ) : (
        <ScrollArea className="min-h-0 flex-1">
          <div className="flex flex-col gap-3 p-3">
            <ProjectKnowledgeSearchBar
              searching={searchingKb}
              hits={searchHits}
              onSearch={(query) => void handleKnowledgeSearch(query)}
              onClear={() => setSearchHits(null)}
              onSelectHit={(hit) => {
                setTab(hit.kind === "memory" ? "memory" : "files");
                setPreviewEntry(hit);
              }}
            />
            {tab === "instructions" ? (
              <>
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-foreground">
                      <T>Project instructions</T>
                    </span>
                    <span className="truncate text-2xs text-muted-foreground" dir="ltr">
                      {loadedSnapshot.storagePath}
                    </span>
                  </div>
                  <Textarea
                    rows={8}
                    disabled={!canOperate}
                    placeholder={gt`Write standing guidance shared by the coordinator and every worker thread in this project...`}
                    value={draftInstructions ?? loadedSnapshot.instructions}
                    onChange={(event) => setDraftInstructions(event.target.value)}
                  />
                </div>

                <div className="flex items-center justify-between gap-2 rounded-lg border border-border/60 p-2.5">
                  <div className="min-w-0">
                    <div className="text-xs font-medium text-foreground">
                      <T>Use global personal instructions</T>
                    </div>
                    <p className="text-2xs text-muted-foreground">
                      <T>Include your cross-project preferences alongside this project.</T>
                    </p>
                  </div>
                  <Switch
                    checked={loadedSnapshot.useGlobalContext}
                    disabled={!canOperate || saving}
                    onCheckedChange={(checked) => void handleToggleGlobal(checked)}
                  />
                </div>

                {loadedSnapshot.useGlobalContext ? (
                  <div className="flex flex-col gap-1.5">
                    <span className="text-xs font-medium text-foreground">
                      <T>Global personal instructions</T>
                    </span>
                    <Textarea
                      rows={4}
                      disabled={!canOperate}
                      placeholder={gt`Optional preferences applied across all projects...`}
                      value={draftGlobalInstructions ?? loadedSnapshot.globalInstructions}
                      onChange={(event) => setDraftGlobalInstructions(event.target.value)}
                    />
                  </div>
                ) : null}

                {canOperate ? (
                  <div className="flex justify-end">
                    <Button
                      size="xs"
                      disabled={
                        saving || (draftInstructions === null && draftGlobalInstructions === null)
                      }
                      onClick={() => void handleSaveInstructions()}
                    >
                      {saving ? <Spinner size="xs" /> : <T>Save instructions</T>}
                    </Button>
                  </div>
                ) : null}

                {loadedSnapshot.repoInstructionFiles.length > 0 ? (
                  <div className="flex flex-col gap-1.5 rounded-lg border border-border/60 p-2.5">
                    <span className="text-xs font-medium text-foreground">
                      <T>Detected repository instruction files (read-only)</T>
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      {loadedSnapshot.repoInstructionFiles.map((file) => (
                        <Badge key={file.relativePath} size="sm" variant="secondary">
                          <span dir="ltr">{file.relativePath}</span>
                        </Badge>
                      ))}
                    </div>
                  </div>
                ) : null}

                <ProjectContextInspectorCard
                  inspection={inspection}
                  loading={AsyncResult.isWaiting(inspectResult)}
                  onRefresh={() => appAtomRegistry.refresh(inspectAtom)}
                />

                <div className="flex flex-col gap-1.5">
                  <span className="text-xs font-medium text-foreground">
                    <T>Lifecycle hooks (t6.json)</T>
                  </span>
                  <ProjectLifecycleHooksCard
                    hooks={hooks}
                    busyHookId={busyHookId}
                    canApprove={canApproveHooks}
                    onApprove={(hookId, sha) => void handleApproveHook(hookId, sha)}
                    onRevoke={(hookId) => void handleRevokeHook(hookId)}
                  />
                </div>
              </>
            ) : null}

            {tab === "memory" ? (
              <>
                <ProjectMemoryCandidatesCard
                  candidates={candidates}
                  busyCandidateId={busyCandidateId}
                  canOperate={canOperate}
                  onReview={(candidateId, decision, pinned) =>
                    void handleReviewCandidate(candidateId, decision, pinned)
                  }
                />
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs text-muted-foreground">
                    <T>
                      Shared across the coordinator and every worktree thread without polluting Git.
                    </T>
                  </p>
                  {canOperate ? (
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => setNewMemoryOpen((open) => !open)}
                    >
                      <PlusIcon />
                      <T>Add memory</T>
                    </Button>
                  ) : null}
                </div>

                {newMemoryOpen ? (
                  <div className="flex flex-col gap-2 rounded-lg border border-border/70 bg-muted/30 p-2.5">
                    <Input
                      size="sm"
                      placeholder={gt`Title (e.g. Auth token convention)`}
                      value={memTitle}
                      onChange={(event) => setMemTitle(event.target.value)}
                    />
                    <Input
                      size="sm"
                      placeholder={gt`One-line summary indexed at session start`}
                      value={memSummary}
                      onChange={(event) => setMemSummary(event.target.value)}
                    />
                    <Textarea
                      rows={4}
                      placeholder={gt`Full memory details (loaded on demand)...`}
                      value={memContent}
                      onChange={(event) => setMemContent(event.target.value)}
                    />
                    <div className="flex items-center justify-between">
                      <label className="flex items-center gap-2 text-xs text-muted-foreground">
                        <Switch checked={memPinned} onCheckedChange={setMemPinned} />
                        <T>Pin to top</T>
                      </label>
                      <Button
                        size="xs"
                        disabled={saving || !memTitle.trim() || !memSummary.trim()}
                        onClick={() => void handleAddMemory()}
                      >
                        <T>Save memory</T>
                      </Button>
                    </div>
                  </div>
                ) : null}

                {loadedSnapshot.memories.length === 0 ? (
                  <p className="py-4 text-center text-xs text-muted-foreground">
                    <T>No project memories recorded yet.</T>
                  </p>
                ) : (
                  <div className="flex flex-col gap-1.5">
                    {loadedSnapshot.memories.map((entry) => (
                      <div
                        key={entry.id}
                        className="flex flex-col gap-1 rounded-lg border border-border/60 bg-card p-2.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <button
                            type="button"
                            className="min-w-0 flex-1 cursor-pointer truncate text-left text-xs font-medium text-foreground hover:underline"
                            onClick={() =>
                              setPreviewEntry({
                                kind: "memory",
                                id: entry.id,
                                name: entry.title,
                              })
                            }
                          >
                            {entry.title}
                          </button>
                          <div className="flex shrink-0 items-center gap-1">
                            <Badge size="sm" variant="outline">
                              {entry.source}
                            </Badge>
                            {canOperate ? (
                              <>
                                <Button
                                  size="icon-xs"
                                  variant={entry.pinned ? "secondary" : "ghost-muted"}
                                  aria-label={gt`Toggle pin`}
                                  onClick={() => void handleTogglePinMemory(entry.id)}
                                >
                                  <PinIcon />
                                </Button>
                                <Button
                                  size="icon-xs"
                                  variant="ghost-muted"
                                  aria-label={gt`Delete memory`}
                                  onClick={() => void handleDeleteMemory(entry.id)}
                                >
                                  <Trash2Icon />
                                </Button>
                              </>
                            ) : null}
                          </div>
                        </div>
                        <p className="text-xs text-muted-foreground">{entry.summary}</p>
                      </div>
                    ))}
                  </div>
                )}
              </>
            ) : null}

            {tab === "files" ? (
              <>
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs text-muted-foreground">
                    <T>Reference docs and artifacts shared across all threads in this project.</T>
                  </p>
                  {canOperate ? (
                    <div className="flex items-center gap-1">
                      <input
                        ref={fileInputRef}
                        type="file"
                        className="hidden"
                        onChange={(event) => {
                          const file = event.target.files?.[0];
                          event.target.value = "";
                          void handleUploadLocalFile(file);
                        }}
                      />
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => fileInputRef.current?.click()}
                      >
                        <UploadIcon />
                        <T>Upload</T>
                      </Button>
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => setNewFileOpen((open) => !open)}
                      >
                        <PlusIcon />
                        <T>New note</T>
                      </Button>
                    </div>
                  ) : null}
                </div>

                {newFileOpen ? (
                  <div className="flex flex-col gap-2 rounded-lg border border-border/70 bg-muted/30 p-2.5">
                    <Input
                      size="sm"
                      placeholder={gt`File name (e.g. api-spec.md)`}
                      value={fileName}
                      onChange={(event) => setFileName(event.target.value)}
                    />
                    <Input
                      size="sm"
                      placeholder={gt`Optional short summary`}
                      value={fileSummary}
                      onChange={(event) => setFileSummary(event.target.value)}
                    />
                    <Textarea
                      rows={5}
                      placeholder={gt`File content...`}
                      value={fileContent}
                      onChange={(event) => setFileContent(event.target.value)}
                    />
                    <div className="flex justify-end">
                      <Button
                        size="xs"
                        disabled={saving || !fileName.trim() || !fileContent}
                        onClick={() => void handleAddFile()}
                      >
                        <T>Save file</T>
                      </Button>
                    </div>
                  </div>
                ) : null}

                {loadedSnapshot.files.length === 0 ? (
                  <p className="py-4 text-center text-xs text-muted-foreground">
                    <T>No knowledge files or artifacts added yet.</T>
                  </p>
                ) : (
                  <div className="flex flex-col gap-1.5">
                    {loadedSnapshot.files.map((file) => (
                      <div
                        key={`${file.kind}:${file.id}`}
                        className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-card p-2.5"
                      >
                        <button
                          type="button"
                          className="min-w-0 flex-1 cursor-pointer text-left"
                          onClick={() =>
                            setPreviewEntry({ kind: file.kind, id: file.id, name: file.name })
                          }
                        >
                          <div className="flex items-center gap-1.5">
                            <span
                              className="truncate text-xs font-medium text-foreground"
                              dir="ltr"
                            >
                              {file.name}
                            </span>
                            <Badge size="sm" variant="secondary">
                              {file.kind}
                            </Badge>
                          </div>
                          {file.summary ? (
                            <p className="mt-0.5 truncate text-2xs text-muted-foreground">
                              {file.summary}
                            </p>
                          ) : null}
                        </button>
                        {canOperate ? (
                          <Button
                            size="icon-xs"
                            variant="ghost-muted"
                            aria-label={gt`Delete file`}
                            onClick={() => void handleRemoveFile(file.kind, file.id)}
                          >
                            <Trash2Icon />
                          </Button>
                        ) : null}
                      </div>
                    ))}
                  </div>
                )}
              </>
            ) : null}

            {previewEntry !== null ? (
              <ProjectContextEntryPreview
                environmentId={environmentId}
                projectId={projectId}
                kind={previewEntry.kind}
                id={previewEntry.id}
                name={previewEntry.name}
                onClose={() => setPreviewEntry(null)}
              />
            ) : null}
          </div>
        </ScrollArea>
      )}
    </div>
  );
}
