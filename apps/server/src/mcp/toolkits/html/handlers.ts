import { OrchestratorMcpFailure } from "@t6tools/contracts/orchestratorMcp";
import { PROJECT_CONTEXT_MAX_FILE_BYTES } from "@t6tools/contracts/projectContext";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import * as ServerConfig from "../../../config.ts";
import { resolveAttachmentRelativePath } from "../../../attachmentPaths.ts";
import * as HtmlRender from "../../../htmlRender/HtmlRender.ts";
import * as ProjectContextService from "../../../project/ProjectContextService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller } from "../../threadAccess.ts";
import { HtmlPreviewToolkit, HtmlRenderToolkit, type HtmlToolkit } from "./tools.ts";

const INVALID_PAGE_ERRORS = new Set([
  "HtmlRenderFileError",
  "HtmlRenderFileNotFoundError",
  "HtmlRenderFileTooLargeError",
  "HtmlRenderImagesNotFoundError",
  "HtmlRenderImageTooLargeError",
  "HtmlRenderPageTooLargeError",
  "HtmlRenderViewportHeightError",
]);

const toFailure = (error: { readonly _tag: string; readonly message: string }) =>
  new OrchestratorMcpFailure({
    code:
      error._tag === "HtmlRenderLocalImagesDeniedError"
        ? "capability_denied"
        : INVALID_PAGE_ERRORS.has(error._tag)
          ? "invalid_request"
          : "orchestration_error",
    message: error.message,
  });

function artifactHtmlFileName(input: {
  readonly path?: string | undefined;
  readonly title?: string | undefined;
  readonly attachmentId: string;
}): string {
  // Use the full sanitized attachmentId so distinct renders can never collide or overwrite.
  const uniqueSuffix = input.attachmentId.replaceAll(/[^a-zA-Z0-9_-]/g, "") || "render";
  let stem = "";
  if (input.path !== undefined) {
    const base = input.path.split(/[\\/]/).at(-1)?.trim() ?? "";
    if (base !== "" && !base.includes("\0") && base !== "." && base !== "..") {
      stem = base.replace(/\.html?$/i, "").slice(0, 48);
    }
  }
  if (stem === "" && input.title !== undefined) {
    const cleanedTitle = input.title
      .replaceAll(/[\\/\0:*?"<>|]+/g, "-")
      .replaceAll(/\s+/g, " ")
      .trim()
      .replace(/\.html?$/i, "")
      .slice(0, 48);
    if (cleanedTitle !== "" && cleanedTitle !== "." && cleanedTitle !== "..") {
      stem = cleanedTitle;
    }
  }
  const safeStem = stem === "" ? "page" : stem;
  return `${safeStem}-${uniqueSuffix}.html`.slice(0, 196);
}

// The server reads the file, and each local image the page names, for the caller, so only a thread
// that reads files without asking may pass a path or name a local image; a supervised thread
// passes the HTML and image data its provider already let it read.
const pageSource = Effect.fn("HtmlToolkit.pageSource")(function* (input: {
  readonly html?: string | undefined;
  readonly path?: string | undefined;
}) {
  const { caller, limits } = yield* loadCaller();
  const localImages = limits.runtimeMode === "full-access";
  if (input.html !== undefined && input.path === undefined) {
    return { caller, limits, html: input.html, localImages };
  }
  if (input.path === undefined || input.html !== undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Pass exactly one of html or path.",
    });
  }
  if (!localImages) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Pass html instead of path: only full-access threads may pass a path.",
    });
  }
  return { caller, limits, path: input.path, localImages };
});

const handlers = {
  // Local-file access limits this host browser to T6-launched agents.
  html_preview: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const { caller: _caller, limits: _limits, ...source } = yield* pageSource(input);
      const { png, ...preview } = yield* htmlRender
        .preview({
          ...source,
          threadId: scope.thread?.threadId,
          width: input.width,
          appearance: input.appearance,
        })
        .pipe(Effect.mapError(toFailure));
      return {
        ...preview,
        screenshot: {
          mimeType: "image/png" as const,
          data: png,
          width: preview.width,
          height: preview.capturedHeight,
        },
      };
    }),
  ),
  html_render: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "html_render");
      const htmlRender = yield* HtmlRender.HtmlRender;
      const { caller, limits, ...source } = yield* pageSource(input);
      const reference = yield* htmlRender
        .publish({ ...source, threadId: thread.threadId, title: input.title, height: input.height })
        .pipe(Effect.mapError(toFailure));
      let archived = false;
      const canWriteProjectArtifact =
        limits.runtimeMode === "full-access" && limits.interactionMode === "default";
      if (
        canWriteProjectArtifact &&
        (caller?.projectRole === "coordinator" || caller?.projectRole === "worker")
      ) {
        const projectContext = Option.getOrUndefined(
          yield* Effect.serviceOption(ProjectContextService.ProjectContextService),
        );
        if (projectContext !== undefined) {
          // Only archive the exact prepared HTML written by HtmlRender.publish (with inlined images).
          // Never fall back to raw un-inlined source HTML (P1-11).
          const content = yield* Effect.all({
            config: Effect.serviceOption(ServerConfig.ServerConfig),
            fs: Effect.serviceOption(FileSystem.FileSystem),
          }).pipe(
            Effect.flatMap(({ config, fs }) => {
              if (Option.isNone(config) || Option.isNone(fs)) {
                return Effect.succeed<string | null>(null);
              }
              const publishedPath = resolveAttachmentRelativePath({
                attachmentsDir: config.value.attachmentsDir,
                relativePath: `${reference.attachmentId}.html`,
              });
              if (publishedPath === null) {
                return Effect.succeed<string | null>(null);
              }
              return fs.value.stat(publishedPath).pipe(
                Effect.flatMap((info) =>
                  info.type === "File" && Number(info.size) <= PROJECT_CONTEXT_MAX_FILE_BYTES
                    ? fs.value.readFileString(publishedPath)
                    : Effect.succeed<string | null>(null),
                ),
                Effect.orElseSucceed(() => null),
              );
            }),
          );
          if (content !== null) {
            const name = artifactHtmlFileName({
              path: "path" in source ? source.path : undefined,
              title: input.title,
              attachmentId: reference.attachmentId,
            });
            archived = yield* projectContext
              .addFile({
                projectId: caller.projectId,
                kind: "artifact",
                name,
                content,
                mimeType: "text/html",
                summary: input.title ?? "Rendered HTML artifact",
                sourceThreadId: thread.threadId,
                allowOverwrite: false,
              })
              .pipe(
                Effect.as(true),
                Effect.orElseSucceed(() => false),
              );
          }
        }
      }
      return {
        htmlRender: reference,
        message: archived
          ? "Shown to the reader above your reply and archived in Project Context Artifacts. Don't mention or describe the page; reply with only what it doesn't already say."
          : "Shown to the reader above your reply. Don't mention or describe the page; reply with only what it doesn't already say.",
      };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof HtmlToolkit.tools>;

export const layerPreview = McpToolAccess.toLayer(HtmlPreviewToolkit, {
  html_preview: handlers.html_preview,
});

export const layerRender = McpToolAccess.toLayer(HtmlRenderToolkit, {
  html_render: handlers.html_render,
});
