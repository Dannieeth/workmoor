import {
  CommandId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  type ProjectId,
} from "@t6tools/contracts/baseSchemas";
import {
  PROJECT_CONTEXT_MAX_FILE_BYTES,
  PROJECT_CONTEXT_MAX_INSTRUCTIONS_BYTES,
  PROJECT_CONTEXT_MAX_MEMORY_BYTES,
  type ProjectContextAddFileInput,
  type ProjectContextDeleteMemoryInput,
  ProjectContextError,
  ProjectContextFileMeta,
  type ProjectContextReadEntryInput,
  type ProjectContextReadEntryResult,
  type ProjectContextReadInput,
  type ProjectContextRemoveFileInput,
  type ProjectContextSnapshot,
  type ProjectContextUpdateInstructionsInput,
  type ProjectContextUpsertMemoryInput,
  ProjectMemoryEntry,
  type ProjectRepoInstructionFile,
} from "@t6tools/contracts/projectContext";
import * as KeyedLock from "@t6tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Synchronous SHA-256 hash for collision-free project context directory names.
import * as NodeCrypto from "node:crypto";

import {
  type ProjectContextInspectionInput,
  type ProjectContextInspectionSection,
  type ProjectContextInspectionSnapshot,
} from "@t6tools/contracts/projectMemoryCandidate";
import * as ServerConfig from "../config.ts";
import * as ProjectService from "./ProjectService.ts";
import { loadPathScopedRules } from "./projectPathRules.ts";

const PROJECT_CONTEXT_PROMPT_MAX_BYTES = 3_200;
const PROJECT_CONTEXT_INSTRUCTIONS_INLINE_MAX_BYTES = 1_500;
const PROJECT_CONTEXT_MEMORY_INDEX_MAX_BYTES = 1_000;
const PROJECT_CONTEXT_FILES_MANIFEST_MAX_BYTES = 550;
const PROJECT_CONTEXT_READ_ENTRY_MAX_BYTES = 256_000;

const textEncoder = new TextEncoder();
const byteLength = (value: string) => textEncoder.encode(value).length;

const ProjectContextManifest = Schema.Struct({
  memories: Schema.Array(ProjectMemoryEntry),
  files: Schema.Array(ProjectContextFileMeta),
  updatedAt: IsoDateTime,
});
type ProjectContextManifest = typeof ProjectContextManifest.Type;

const decodeManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(ProjectContextManifest));
const encodeManifest = Schema.encodeEffect(Schema.fromJsonString(ProjectContextManifest));

const REPO_INSTRUCTION_CANDIDATES = [
  "AGENTS.md",
  "CLAUDE.md",
  ".claude/CLAUDE.md",
  "CLAUDE.local.md",
] as const;

function sanitizeSlug(input: string, fallback: string): string {
  const cleaned = input
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned === "" || cleaned === "." || cleaned === ".." ? fallback : cleaned;
}

function sanitizeFileName(input: string): string | null {
  const trimmed = input.trim();
  if (
    trimmed === "" ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0")
  ) {
    return null;
  }
  return trimmed;
}

function truncateUtf8(
  value: string,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean } {
  if (byteLength(value) <= maxBytes) return { text: value, truncated: false };
  let low = 0;
  let high = value.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (byteLength(value.slice(0, mid)) <= maxBytes) low = mid;
    else high = mid - 1;
  }
  if (low > 0) {
    const lastUnit = value.charCodeAt(low - 1);
    if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
      low -= 1;
    }
  }
  return { text: value.slice(0, low).trimEnd(), truncated: true };
}

function formatMemoryIndexMarkdown(memories: ReadonlyArray<ProjectMemoryEntry>): string {
  const sorted = [...memories].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
  const lines = [
    "# Project Memory Index",
    "",
    ...sorted.map(
      (entry) =>
        `- [${entry.title}](${entry.relativePath})${entry.pinned ? " [pinned]" : ""}: ${entry.summary}`,
    ),
    "",
  ];
  return lines.join("\n");
}

function defaultMimeTypeForName(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith(".md")) return "text/markdown";
  if (lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".ts") || lower.endsWith(".tsx")) return "text/typescript";
  if (lower.endsWith(".js") || lower.endsWith(".jsx")) return "text/javascript";
  if (lower.endsWith(".yaml") || lower.endsWith(".yml")) return "text/yaml";
  return "text/plain";
}

export class ProjectContextService extends Context.Service<
  ProjectContextService,
  {
    readonly read: (
      input: ProjectContextReadInput,
    ) => Effect.Effect<ProjectContextSnapshot, ProjectContextError>;
    readonly readEntry: (
      input: ProjectContextReadEntryInput,
    ) => Effect.Effect<ProjectContextReadEntryResult, ProjectContextError>;
    readonly readEntryFull: (
      input: ProjectContextReadEntryInput,
    ) => Effect.Effect<ProjectContextReadEntryResult, ProjectContextError>;
    readonly updateInstructions: (
      input: ProjectContextUpdateInstructionsInput,
    ) => Effect.Effect<ProjectContextSnapshot, ProjectContextError>;
    readonly upsertMemory: (
      input: ProjectContextUpsertMemoryInput,
    ) => Effect.Effect<ProjectContextSnapshot, ProjectContextError>;
    readonly deleteMemory: (
      input: ProjectContextDeleteMemoryInput,
    ) => Effect.Effect<ProjectContextSnapshot, ProjectContextError>;
    readonly addFile: (
      input: ProjectContextAddFileInput & { readonly allowOverwrite?: boolean | undefined },
    ) => Effect.Effect<ProjectContextSnapshot, ProjectContextError>;
    readonly removeFile: (
      input: ProjectContextRemoveFileInput,
    ) => Effect.Effect<ProjectContextSnapshot, ProjectContextError>;
    readonly inspectContext: (
      input: ProjectContextInspectionInput,
    ) => Effect.Effect<ProjectContextInspectionSnapshot, ProjectContextError>;
    readonly compilePromptBlock: (projectId: ProjectId) => Effect.Effect<string>;
  }
>()("t6/project/ProjectContextService") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projects = yield* ProjectService.ProjectService;
  const random = yield* SecureRandom.SecureRandom;
  const projectLocks = yield* KeyedLock.make<ProjectId>();
  const globalLocks = yield* KeyedLock.make<string>();
  const randomUuid = random.uuidV4();

  const fail =
    (projectId: ProjectId, code: ProjectContextError["code"], message: string) =>
    (cause?: unknown) =>
      new ProjectContextError({
        projectId,
        code,
        message,
        ...(cause === undefined ? {} : { cause }),
      });

  const UUID_PROJECT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

  const projectDir = (projectId: ProjectId) => {
    if (UUID_PROJECT_ID_RE.test(projectId)) {
      return path.join(config.projectContextsDir, projectId);
    }
    const slug = sanitizeSlug(projectId, "project").slice(0, 32);
    const hash = NodeCrypto.createHash("sha256")
      .update(projectId, "utf8")
      .digest("hex")
      .slice(0, 24);
    return path.join(config.projectContextsDir, `id--${slug}--${hash}`);
  };

  const globalInstructionsPath = () => path.join(config.globalContextDir, "instructions.md");

  const writeFileAtomic = Effect.fn("ProjectContextService.writeFileAtomic")(function* (
    projectId: ProjectId,
    targetPath: string,
    content: string,
    errorMessage: string,
  ) {
    const parentDir = path.dirname(targetPath);
    yield* fileSystem
      .makeDirectory(parentDir, { recursive: true })
      .pipe(Effect.mapError(fail(projectId, "operation_failed", errorMessage)));
    const tempPath = `${targetPath}.tmp-${yield* randomUuid}`;
    yield* fileSystem
      .writeFileString(tempPath, content)
      .pipe(Effect.mapError(fail(projectId, "operation_failed", errorMessage)));
    yield* fileSystem.rename(tempPath, targetPath).pipe(
      Effect.tapError(() => fileSystem.remove(tempPath, { force: true }).pipe(Effect.ignore)),
      Effect.mapError(fail(projectId, "operation_failed", errorMessage)),
    );
  });

  const readOptionalText = Effect.fn("ProjectContextService.readOptionalText")(function* (
    projectId: ProjectId,
    filePath: string,
  ) {
    return yield* fileSystem.readFileString(filePath).pipe(
      Effect.catchTags({
        PlatformError: (error) =>
          error.reason._tag === "NotFound"
            ? Effect.succeed("")
            : Effect.fail(
                new ProjectContextError({
                  projectId,
                  code: "operation_failed",
                  message: `Failed to read project context file '${path.basename(filePath)}'.`,
                  cause: error,
                }),
              ),
      }),
    );
  });

  const requireProject = Effect.fn("ProjectContextService.requireProject")(function* (
    projectId: ProjectId,
  ) {
    const project = yield* projects
      .getById(projectId)
      .pipe(Effect.mapError(fail(projectId, "operation_failed", "Failed to load the project.")));
    if (Option.isNone(project) || project.value.deletedAt !== null) {
      return yield* new ProjectContextError({
        projectId,
        code: "project_not_found",
        message: `Project ${projectId} was not found.`,
      });
    }
    return project.value;
  });

  const readManifest = Effect.fn("ProjectContextService.readManifest")(function* (
    projectId: ProjectId,
    dir: string,
    fallbackNow: IsoDateTime,
  ) {
    const manifestPath = path.join(dir, "manifest.json");
    const rawOption = yield* fileSystem.readFileString(manifestPath).pipe(
      Effect.asSome,
      Effect.catchTags({
        PlatformError: (error) =>
          error.reason._tag === "NotFound"
            ? Effect.succeed(Option.none<string>())
            : Effect.fail(
                new ProjectContextError({
                  projectId,
                  code: "operation_failed",
                  message: "Failed to read project context manifest.",
                  cause: error,
                }),
              ),
      }),
    );
    if (Option.isNone(rawOption)) {
      return {
        memories: [],
        files: [],
        updatedAt: fallbackNow,
      } satisfies ProjectContextManifest;
    }
    return yield* decodeManifest(rawOption.value).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectContextError({
            projectId,
            code: "operation_failed",
            message:
              "Project context manifest is corrupted and was not overwritten to prevent data loss.",
            cause,
          }),
      ),
    );
  });

  const writeManifest = Effect.fn("ProjectContextService.writeManifest")(function* (
    projectId: ProjectId,
    dir: string,
    manifest: ProjectContextManifest,
  ) {
    const encoded = yield* encodeManifest(manifest).pipe(
      Effect.mapError(fail(projectId, "operation_failed", "Failed to encode context manifest.")),
    );
    yield* writeFileAtomic(
      projectId,
      path.join(dir, "manifest.json"),
      encoded,
      "Failed to save context manifest.",
    );
    yield* writeFileAtomic(
      projectId,
      path.join(dir, "memory", "MEMORY.md"),
      formatMemoryIndexMarkdown(manifest.memories),
      "Failed to save MEMORY.md index.",
    );
  });

  const discoverRepoInstructions = Effect.fn("ProjectContextService.discoverRepoInstructions")(
    function* (workspaceRoot: string) {
      const found: Array<ProjectRepoInstructionFile> = [];
      for (const relativePath of REPO_INSTRUCTION_CANDIDATES) {
        const fullPath = path.join(workspaceRoot, relativePath);
        const stat = yield* fileSystem.stat(fullPath).pipe(Effect.orElseSucceed(() => null));
        if (stat !== null && stat.type === "File") {
          found.push({ relativePath, byteLength: Number(stat.size) });
        }
      }
      const rulesDir = path.join(workspaceRoot, ".claude", "rules");
      const ruleNames = yield* fileSystem
        .readDirectory(rulesDir)
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
      for (const name of [...ruleNames].sort()) {
        if (!name.endsWith(".md")) continue;
        const fullPath = path.join(rulesDir, name);
        const stat = yield* fileSystem.stat(fullPath).pipe(Effect.orElseSucceed(() => null));
        if (stat !== null && stat.type === "File") {
          found.push({
            relativePath: `.claude/rules/${name}`,
            byteLength: Number(stat.size),
          });
        }
      }
      return found;
    },
  );

  const readSnapshotUnlocked = Effect.fn("ProjectContextService.readSnapshotUnlocked")(function* (
    projectId: ProjectId,
  ) {
    const project = yield* requireProject(projectId);
    const dir = projectDir(projectId);
    const now = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const [instructions, globalInstructions, manifest, repoInstructionFiles] = yield* Effect.all([
      readOptionalText(projectId, path.join(dir, "instructions.md")),
      readOptionalText(projectId, globalInstructionsPath()),
      readManifest(projectId, dir, now),
      discoverRepoInstructions(project.workspaceRoot),
    ]);
    return {
      projectId,
      storagePath: dir,
      instructions,
      useGlobalContext: project.useGlobalContext ?? true,
      globalInstructions,
      repoInstructionFiles,
      memories: [...manifest.memories].sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return b.updatedAt.localeCompare(a.updatedAt);
      }),
      files: [...manifest.files].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
      updatedAt: manifest.updatedAt,
    } satisfies ProjectContextSnapshot;
  });

  const read: ProjectContextService["Service"]["read"] = Effect.fn("ProjectContextService.read")(
    function* (input) {
      return yield* readSnapshotUnlocked(input.projectId);
    },
  );

  const readEntryWithLimit = Effect.fn("ProjectContextService.readEntryWithLimit")(function* (
    input: ProjectContextReadEntryInput,
    maxBytes: number,
  ) {
    const snapshot = yield* readSnapshotUnlocked(input.projectId);
    const dir = projectDir(input.projectId);
    if (input.kind === "instructions") {
      const { text, truncated } = truncateUtf8(snapshot.instructions, maxBytes);
      return {
        projectId: input.projectId,
        kind: input.kind,
        id: null,
        name: "instructions.md",
        content: text,
        byteLength: byteLength(snapshot.instructions),
        truncated,
        updatedAt: snapshot.updatedAt,
      } satisfies ProjectContextReadEntryResult;
    }
    if (input.kind === "global_instructions") {
      const { text, truncated } = truncateUtf8(snapshot.globalInstructions, maxBytes);
      return {
        projectId: input.projectId,
        kind: input.kind,
        id: null,
        name: "global/instructions.md",
        content: text,
        byteLength: byteLength(snapshot.globalInstructions),
        truncated,
        updatedAt: snapshot.updatedAt,
      } satisfies ProjectContextReadEntryResult;
    }
    if (input.id === undefined) {
      return yield* new ProjectContextError({
        projectId: input.projectId,
        code: "entry_not_found",
        message: `An entry id is required to read a ${input.kind} item.`,
      });
    }
    if (input.kind === "memory") {
      const entry = snapshot.memories.find((item) => item.id === input.id);
      if (entry === undefined) {
        return yield* new ProjectContextError({
          projectId: input.projectId,
          code: "entry_not_found",
          message: `Memory entry '${input.id}' was not found.`,
        });
      }
      const raw = yield* readOptionalText(input.projectId, path.join(dir, entry.relativePath));
      const { text, truncated } = truncateUtf8(raw, maxBytes);
      return {
        projectId: input.projectId,
        kind: "memory",
        id: entry.id,
        name: entry.title,
        content: text,
        byteLength: byteLength(raw),
        truncated,
        updatedAt: entry.updatedAt,
      } satisfies ProjectContextReadEntryResult;
    }
    const file = snapshot.files.find((item) => item.kind === input.kind && item.id === input.id);
    if (file === undefined) {
      return yield* new ProjectContextError({
        projectId: input.projectId,
        code: "entry_not_found",
        message: `Context file '${input.id}' was not found.`,
      });
    }
    const folder = input.kind === "knowledge" ? "knowledge" : "artifacts";
    const raw = yield* readOptionalText(input.projectId, path.join(dir, folder, file.id));
    const { text, truncated } = truncateUtf8(raw, maxBytes);
    return {
      projectId: input.projectId,
      kind: input.kind,
      id: file.id,
      name: file.name,
      content: text,
      byteLength: byteLength(raw),
      truncated,
      updatedAt: file.updatedAt,
    } satisfies ProjectContextReadEntryResult;
  });

  const readEntry: ProjectContextService["Service"]["readEntry"] = Effect.fn(
    "ProjectContextService.readEntry",
  )(function* (input) {
    return yield* readEntryWithLimit(input, PROJECT_CONTEXT_READ_ENTRY_MAX_BYTES);
  });

  const readEntryFull: ProjectContextService["Service"]["readEntryFull"] = Effect.fn(
    "ProjectContextService.readEntryFull",
  )(function* (input) {
    return yield* readEntryWithLimit(input, PROJECT_CONTEXT_MAX_FILE_BYTES);
  });

  const updateInstructions: ProjectContextService["Service"]["updateInstructions"] = Effect.fn(
    "ProjectContextService.updateInstructions",
  )(function* (input) {
    return yield* projectLocks.withLock(
      input.projectId,
      Effect.gen(function* () {
        yield* requireProject(input.projectId);
        const dir = projectDir(input.projectId);
        const now = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
        // Validate all payloads and read the existing manifest BEFORE writing anything on disk.
        if (
          input.instructions !== undefined &&
          byteLength(input.instructions) > PROJECT_CONTEXT_MAX_INSTRUCTIONS_BYTES
        ) {
          return yield* new ProjectContextError({
            projectId: input.projectId,
            code: "payload_too_large",
            message: `Project instructions exceed ${PROJECT_CONTEXT_MAX_INSTRUCTIONS_BYTES} bytes.`,
          });
        }
        if (
          input.globalInstructions !== undefined &&
          byteLength(input.globalInstructions) > PROJECT_CONTEXT_MAX_INSTRUCTIONS_BYTES
        ) {
          return yield* new ProjectContextError({
            projectId: input.projectId,
            code: "payload_too_large",
            message: `Global instructions exceed ${PROJECT_CONTEXT_MAX_INSTRUCTIONS_BYTES} bytes.`,
          });
        }
        const manifest = yield* readManifest(input.projectId, dir, now);
        if (input.instructions !== undefined) {
          yield* writeFileAtomic(
            input.projectId,
            path.join(dir, "instructions.md"),
            input.instructions,
            "Failed to save project instructions.",
          );
        }
        if (input.globalInstructions !== undefined) {
          yield* globalLocks.withLock(
            "global-instructions",
            writeFileAtomic(
              input.projectId,
              globalInstructionsPath(),
              input.globalInstructions,
              "Failed to save global instructions.",
            ),
          );
        }
        if (input.useGlobalContext !== undefined) {
          const commandId = CommandId.make(`project-context-global:${yield* randomUuid}`);
          yield* projects
            .update({
              commandId,
              projectId: input.projectId,
              useGlobalContext: input.useGlobalContext,
            })
            .pipe(
              Effect.mapError(
                fail(
                  input.projectId,
                  "operation_failed",
                  "Failed to update project global-context setting.",
                ),
              ),
            );
        }
        yield* writeManifest(input.projectId, dir, { ...manifest, updatedAt: now });
        return yield* readSnapshotUnlocked(input.projectId);
      }),
    );
  });

  const upsertMemory: ProjectContextService["Service"]["upsertMemory"] = Effect.fn(
    "ProjectContextService.upsertMemory",
  )(function* (input) {
    return yield* projectLocks.withLock(
      input.projectId,
      Effect.gen(function* () {
        yield* requireProject(input.projectId);
        if (byteLength(input.content) > PROJECT_CONTEXT_MAX_MEMORY_BYTES) {
          return yield* new ProjectContextError({
            projectId: input.projectId,
            code: "payload_too_large",
            message: `Memory entry exceeds ${PROJECT_CONTEXT_MAX_MEMORY_BYTES} bytes.`,
          });
        }
        const dir = projectDir(input.projectId);
        const now = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
        const manifest = yield* readManifest(input.projectId, dir, now);
        const id =
          input.id !== undefined ? sanitizeSlug(input.id, yield* randomUuid) : yield* randomUuid;
        const existing = manifest.memories.find((item) => item.id === id);
        const relativePath = `memory/${id}.md`;
        yield* writeFileAtomic(
          input.projectId,
          path.join(dir, relativePath),
          input.content,
          "Failed to write memory entry.",
        );
        const nextEntry: ProjectMemoryEntry = {
          id,
          title: input.title,
          summary: input.summary,
          relativePath,
          pinned: input.pinned ?? existing?.pinned ?? false,
          source: input.source ?? existing?.source ?? "user",
          ...(input.sourceThreadId !== undefined
            ? { sourceThreadId: input.sourceThreadId }
            : existing?.sourceThreadId !== undefined
              ? { sourceThreadId: existing.sourceThreadId }
              : {}),
          updatedAt: now,
        };
        const memories = [...manifest.memories.filter((item) => item.id !== id), nextEntry];
        yield* writeManifest(input.projectId, dir, {
          ...manifest,
          memories,
          updatedAt: now,
        });
        return yield* readSnapshotUnlocked(input.projectId);
      }),
    );
  });

  const deleteMemory: ProjectContextService["Service"]["deleteMemory"] = Effect.fn(
    "ProjectContextService.deleteMemory",
  )(function* (input) {
    return yield* projectLocks.withLock(
      input.projectId,
      Effect.gen(function* () {
        yield* requireProject(input.projectId);
        const dir = projectDir(input.projectId);
        const now = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
        const manifest = yield* readManifest(input.projectId, dir, now);
        const existing = manifest.memories.find((item) => item.id === input.id);
        if (existing !== undefined) {
          yield* fileSystem
            .remove(path.join(dir, existing.relativePath), { force: true })
            .pipe(Effect.ignore);
        }
        yield* writeManifest(input.projectId, dir, {
          ...manifest,
          memories: manifest.memories.filter((item) => item.id !== input.id),
          updatedAt: now,
        });
        return yield* readSnapshotUnlocked(input.projectId);
      }),
    );
  });

  const addFile: ProjectContextService["Service"]["addFile"] = Effect.fn(
    "ProjectContextService.addFile",
  )(function* (input) {
    return yield* projectLocks.withLock(
      input.projectId,
      Effect.gen(function* () {
        yield* requireProject(input.projectId);
        const safeName = sanitizeFileName(input.name);
        if (safeName === null) {
          return yield* new ProjectContextError({
            projectId: input.projectId,
            code: "invalid_path",
            message: `Invalid context file name '${input.name}'.`,
          });
        }
        const bytes = byteLength(input.content);
        if (bytes > PROJECT_CONTEXT_MAX_FILE_BYTES) {
          return yield* new ProjectContextError({
            projectId: input.projectId,
            code: "payload_too_large",
            message: `Context file exceeds ${PROJECT_CONTEXT_MAX_FILE_BYTES} bytes.`,
          });
        }
        const dir = projectDir(input.projectId);
        const folder = input.kind === "knowledge" ? "knowledge" : "artifacts";
        const now = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
        const manifest = yield* readManifest(input.projectId, dir, now);
        const targetDir = path.join(dir, folder);
        const targetPath = path.join(targetDir, safeName);
        const alreadyExists =
          manifest.files.some((item) => item.kind === input.kind && item.id === safeName) ||
          (yield* fileSystem.exists(targetPath).pipe(Effect.orElseSucceed(() => false)));
        if (input.allowOverwrite === false && alreadyExists) {
          return yield* new ProjectContextError({
            projectId: input.projectId,
            code: "invalid_path",
            message: `Artifact '${safeName}' already exists and cannot be overwritten.`,
          });
        }
        const existingMeta = manifest.files.find(
          (item) => item.kind === input.kind && item.id === safeName,
        );
        const targetOnDisk = yield* fileSystem
          .exists(targetPath)
          .pipe(Effect.orElseSucceed(() => false));
        // Fail closed if existing artifact on disk cannot be read for version archiving.
        const previousContent = targetOnDisk
          ? yield* fileSystem
              .readFileString(targetPath)
              .pipe(
                Effect.mapError(
                  fail(
                    input.projectId,
                    "operation_failed",
                    `Failed to read existing ${safeName} before updating; refusing to overwrite without archiving.`,
                  ),
                ),
              )
          : null;
        // Keep artifact versions strictly monotonic even across delete + recreate.
        let maxArchivedVersion = 0;
        if (input.kind === "artifact") {
          const versionsDir = path.join(targetDir, ".versions", safeName);
          const versionEntries = yield* fileSystem
            .readDirectory(versionsDir)
            .pipe(Effect.orElseSucceed(() => [] as Array<string>));
          for (const entryName of versionEntries) {
            const match = /^v(\d+)$/.exec(entryName);
            if (match?.[1]) {
              const num = Number(match[1]);
              if (Number.isSafeInteger(num) && num > maxArchivedVersion) {
                maxArchivedVersion = num;
              }
            }
          }
        }
        const previousVersion = Math.max(
          existingMeta?.version ?? (previousContent !== null ? 1 : 0),
          maxArchivedVersion,
        );
        const nextVersion = PositiveInt.make(
          existingMeta !== undefined || previousContent !== null || maxArchivedVersion > 0
            ? previousVersion + 1
            : 1,
        );
        // Archive previous artifact version under `.versions/<safeName>/v<n>` before updating.
        if (input.kind === "artifact" && previousContent !== null) {
          const archiveVersion = Math.max(existingMeta?.version ?? 1, maxArchivedVersion + 1);
          const versionPath = path.join(targetDir, ".versions", safeName, `v${archiveVersion}`);
          yield* writeFileAtomic(
            input.projectId,
            versionPath,
            previousContent,
            `Failed to archive previous version v${archiveVersion} of ${safeName}.`,
          );
        }
        yield* writeFileAtomic(
          input.projectId,
          targetPath,
          input.content,
          `Failed to write ${safeName}.`,
        );
        const meta: ProjectContextFileMeta = {
          id: safeName,
          kind: input.kind,
          name: safeName,
          mimeType: input.mimeType ?? defaultMimeTypeForName(safeName),
          byteLength: bytes,
          version: nextVersion,
          ...(input.summary === undefined ? {} : { summary: input.summary }),
          ...(input.sourceThreadId === undefined ? {} : { sourceThreadId: input.sourceThreadId }),
          updatedAt: now,
        };
        const files = [
          ...manifest.files.filter((item) => !(item.kind === input.kind && item.id === safeName)),
          meta,
        ];
        yield* writeManifest(input.projectId, dir, {
          ...manifest,
          files,
          updatedAt: now,
        }).pipe(
          Effect.tapError(() =>
            previousContent !== null
              ? writeFileAtomic(
                  input.projectId,
                  targetPath,
                  previousContent,
                  `Failed to rollback ${safeName}.`,
                ).pipe(Effect.ignore)
              : fileSystem.remove(targetPath, { force: true }).pipe(Effect.ignore),
          ),
        );
        return yield* readSnapshotUnlocked(input.projectId);
      }),
    );
  });

  const removeFile: ProjectContextService["Service"]["removeFile"] = Effect.fn(
    "ProjectContextService.removeFile",
  )(function* (input) {
    return yield* projectLocks.withLock(
      input.projectId,
      Effect.gen(function* () {
        yield* requireProject(input.projectId);
        const safeId = sanitizeFileName(input.id);
        if (safeId === null) {
          return yield* new ProjectContextError({
            projectId: input.projectId,
            code: "invalid_path",
            message: `Invalid context file id '${input.id}'.`,
          });
        }
        const dir = projectDir(input.projectId);
        const folder = input.kind === "knowledge" ? "knowledge" : "artifacts";
        const now = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
        const manifest = yield* readManifest(input.projectId, dir, now);
        yield* fileSystem
          .remove(path.join(dir, folder, safeId), { force: true })
          .pipe(Effect.ignore);
        yield* writeManifest(input.projectId, dir, {
          ...manifest,
          files: manifest.files.filter((item) => !(item.kind === input.kind && item.id === safeId)),
          updatedAt: now,
        });
        return yield* readSnapshotUnlocked(input.projectId);
      }),
    );
  });

  const compilePromptBlock: ProjectContextService["Service"]["compilePromptBlock"] = Effect.fn(
    "ProjectContextService.compilePromptBlock",
  )(function* (projectId) {
    const snapshot = yield* readSnapshotUnlocked(projectId).pipe(Effect.orElseSucceed(() => null));
    if (snapshot === null) return "";
    const hasInstructions = snapshot.instructions.trim() !== "";
    const hasGlobal = snapshot.useGlobalContext && snapshot.globalInstructions.trim() !== "";
    const hasMemories = snapshot.memories.length > 0;
    const hasFiles = snapshot.files.length > 0;
    if (!hasInstructions && !hasGlobal && !hasMemories && !hasFiles) return "";

    const parts: Array<string> = [
      "<project_context>",
      "Shared project context space (shared across the coordinator and all worktree threads). Use `t6_project_context_read` for full content and `t6_project_memory_write` to record durable project decisions.",
    ];
    if (hasInstructions) {
      const { text, truncated } = truncateUtf8(
        snapshot.instructions.trim(),
        PROJECT_CONTEXT_INSTRUCTIONS_INLINE_MAX_BYTES,
      );
      parts.push(
        `### Project Instructions\n${text}${truncated ? '\n...(truncated; read full text with `t6_project_context_read({ kind: "instructions" })`)' : ""}`,
      );
    }
    if (hasGlobal) {
      const { text, truncated } = truncateUtf8(snapshot.globalInstructions.trim(), 400);
      parts.push(
        `### Global User Preferences\n${text}${truncated ? '\n...(truncated; read full text with `t6_project_context_read({ kind: "global_instructions" })`)' : ""}`,
      );
    }
    if (hasMemories) {
      let memBudget = PROJECT_CONTEXT_MEMORY_INDEX_MAX_BYTES;
      const lines: Array<string> = [];
      for (const entry of snapshot.memories) {
        const line = `- [${entry.id}] ${entry.title}${entry.pinned ? " (pinned)" : ""}: ${entry.summary}`;
        const cost = byteLength(line) + 1;
        if (memBudget - cost < 0) {
          lines.push(
            `- ...and ${snapshot.memories.length - lines.length} more memories (call \`t6_project_memory_read\`)`,
          );
          break;
        }
        memBudget -= cost;
        lines.push(line);
      }
      parts.push(`### Shared Project Memory Index\n${lines.join("\n")}`);
    }
    if (hasFiles) {
      let fileBudget = PROJECT_CONTEXT_FILES_MANIFEST_MAX_BYTES;
      const lines: Array<string> = [];
      for (const file of snapshot.files) {
        const line = `- (${file.kind}) ${file.name} [${file.byteLength} B]${file.summary ? `: ${file.summary}` : ""}`;
        const cost = byteLength(line) + 1;
        if (fileBudget - cost < 0) {
          lines.push(`- ...and ${snapshot.files.length - lines.length} more context files`);
          break;
        }
        fileBudget -= cost;
        lines.push(line);
      }
      parts.push(`### Project Context Files & Artifacts\n${lines.join("\n")}`);
    }
    parts.push("</project_context>");
    const raw = parts.join("\n\n");
    if (byteLength(raw) <= PROJECT_CONTEXT_PROMPT_MAX_BYTES) return raw;
    const { text } = truncateUtf8(raw, PROJECT_CONTEXT_PROMPT_MAX_BYTES - 24);
    return `${text}\n</project_context>`;
  });

  const inspectContext: ProjectContextService["Service"]["inspectContext"] = Effect.fn(
    "ProjectContextService.inspectContext",
  )(function* (input) {
    const project = yield* requireProject(input.projectId);
    const snapshot = yield* readSnapshotUnlocked(input.projectId);
    const compiledPrompt = yield* compilePromptBlock(input.projectId);
    const pathRules = yield* loadPathScopedRules({
      worktreeRoot: project.workspaceRoot,
      ownedPaths: input.ownedPaths ?? [],
      fileSystem,
      path,
    });

    const instructionsBytes = byteLength(snapshot.instructions.trim());
    const globalBytes = snapshot.useGlobalContext
      ? byteLength(snapshot.globalInstructions.trim())
      : 0;
    const memoriesBytes = snapshot.memories.reduce(
      (sum, entry) => sum + byteLength(`- [${entry.id}] ${entry.title}: ${entry.summary}`) + 1,
      0,
    );
    const filesBytes = snapshot.files.reduce(
      (sum, file) => sum + byteLength(`- (${file.kind}) ${file.name} [${file.byteLength} B]`) + 1,
      0,
    );
    const rulesBytes = pathRules.reduce((sum, rule) => sum + rule.byteLength, 0);

    const sections: Array<ProjectContextInspectionSection> = [
      {
        label: "Project Instructions",
        byteLength: NonNegativeInt.make(instructionsBytes),
        included: instructionsBytes > 0,
        truncated: instructionsBytes > PROJECT_CONTEXT_INSTRUCTIONS_INLINE_MAX_BYTES,
      },
      {
        label: "Global User Preferences",
        byteLength: NonNegativeInt.make(globalBytes),
        included: globalBytes > 0,
        truncated: globalBytes > 400,
      },
      {
        label: `Shared Memories (${snapshot.memories.length})`,
        byteLength: NonNegativeInt.make(memoriesBytes),
        included: snapshot.memories.length > 0,
        truncated: memoriesBytes > PROJECT_CONTEXT_MEMORY_INDEX_MAX_BYTES,
      },
      {
        label: `Files & Artifacts (${snapshot.files.length})`,
        byteLength: NonNegativeInt.make(filesBytes),
        included: snapshot.files.length > 0,
        truncated: filesBytes > PROJECT_CONTEXT_FILES_MANIFEST_MAX_BYTES,
      },
      {
        label: `Path-Scoped Rules on Disk (${pathRules.length})`,
        byteLength: NonNegativeInt.make(rulesBytes),
        // Path-scoped rules are matched on disk per worker ownedPaths, not inlined in base compilePromptBlock.
        included: false,
        truncated: false,
      },
    ];

    const totalBytes = byteLength(compiledPrompt);
    return {
      projectId: input.projectId,
      totalBytes: NonNegativeInt.make(totalBytes),
      budgetBytes: NonNegativeInt.make(PROJECT_CONTEXT_PROMPT_MAX_BYTES),
      truncated:
        sections.some((section) => section.truncated) ||
        totalBytes >= PROJECT_CONTEXT_PROMPT_MAX_BYTES - 24,
      sections,
      matchedRuleFiles: pathRules.map((rule) => rule.relativePath),
      compiledPrompt,
      checkedAt: IsoDateTime.make(DateTime.formatIso(yield* DateTime.now)),
    } satisfies ProjectContextInspectionSnapshot;
  });

  return ProjectContextService.of({
    read,
    readEntry,
    readEntryFull,
    updateInstructions,
    upsertMemory,
    deleteMemory,
    addFile,
    removeFile,
    inspectContext,
    compilePromptBlock,
  });
});

export const layer = Layer.effect(ProjectContextService, make);
