import { T, useGT } from "gt-react";
import { Suspense } from "react";

import { MermaidDiagram } from "../chat/MermaidDiagram";
import { Spinner } from "../ui/spinner";

export function ProjectArtifactRichPreview(props: {
  readonly name: string;
  readonly content: string;
  readonly truncated: boolean;
}) {
  const gt = useGT();
  const lower = props.name.toLowerCase();
  const isHtml = lower.endsWith(".html") || lower.endsWith(".htm");
  const isSvg = lower.endsWith(".svg");
  const isMermaid = lower.endsWith(".mmd") || lower.endsWith(".mermaid");

  if (isHtml) {
    if (props.truncated) {
      return (
        <div className="flex flex-col gap-2">
          <p className="text-2xs text-warning">
            <T>
              This file exceeds the 256 KB preview limit and was truncated. Live HTML execution is
              disabled for truncated content.
            </T>
          </p>
          <pre className="max-h-64 overflow-auto font-mono text-2xs whitespace-pre-wrap text-foreground">
            {props.content}
          </pre>
        </div>
      );
    }
    return (
      <iframe
        title={props.name}
        sandbox="allow-scripts"
        srcDoc={props.content}
        className="h-96 w-full rounded border border-border/60 bg-white"
      />
    );
  }

  if (isSvg) {
    // Render SVG strictly as an isolated <img> data URI so embedded scripts can never execute in DOM.
    const svgDataUri = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(props.content)}`;
    return (
      <div className="flex flex-col gap-2">
        {props.truncated ? (
          <p className="text-2xs text-warning">
            <T>Preview truncated at 256 KB.</T>
          </p>
        ) : (
          <div className="scrollbar-gutter-both flex items-center justify-center overflow-auto rounded border border-border/60 bg-background p-3">
            <img src={svgDataUri} alt={props.name} className="max-h-80 max-w-full object-contain" />
          </div>
        )}
      </div>
    );
  }

  if (isMermaid && !props.truncated) {
    return (
      <div className="rounded border border-border/60 bg-background p-3">
        <Suspense
          fallback={
            <div className="flex items-center justify-center py-6">
              <Spinner size="sm" />
            </div>
          }
        >
          <MermaidDiagram
            source={props.content}
            onExpand={(url) => {
              window.open(url, "_blank", "noopener,noreferrer");
            }}
          />
        </Suspense>
      </div>
    );
  }

  return (
    <pre className="max-h-64 overflow-auto font-mono text-2xs whitespace-pre-wrap text-foreground">
      {props.content || gt`(Empty file)`}
    </pre>
  );
}
