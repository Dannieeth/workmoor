export type ParsedMemorySlashCommand =
  | { readonly action: "open" }
  | {
      readonly action: "save";
      readonly title: string;
      readonly summary: string;
      readonly content: string;
    };

/**
 * Parses `/memory` and `/memory <note>` composer input.
 * Returns `null` when the message is not a `/memory` command.
 */
export function parseMemorySlashCommand(rawText: string): ParsedMemorySlashCommand | null {
  const trimmed = rawText.trim();
  if (!/^\/memory(?:\s|$)/i.test(trimmed)) return null;
  const remainder = trimmed.slice("/memory".length).trim();
  if (remainder.length === 0) {
    return { action: "open" };
  }

  const lines = remainder.split(/\r?\n/);
  const firstLine = (lines[0] ?? "").trim();
  const restBody = lines.slice(1).join("\n").trim();

  // Support `Title: Summary...` (ASCII colon + space) or `标题：摘要...` (CJK full-width colon).
  const colonMatch = /^([^:：\n]{2,80})(?::\s+|：\s*)(.+)$/.exec(firstLine);
  if (colonMatch !== null) {
    const title = (colonMatch[1] ?? "").trim().slice(0, 160);
    const fullFirstBody = (colonMatch[2] ?? "").trim();
    const summary = fullFirstBody.slice(0, 400);
    // Preserve the full body in `content` without truncating at the 400-char summary cap (P2-D2).
    const content = restBody.length > 0 ? `${fullFirstBody}\n\n${restBody}` : fullFirstBody;
    return { action: "save", title, summary, content };
  }

  const title = firstLine.slice(0, 80);
  const summary = firstLine.slice(0, 400);
  const content = restBody.length > 0 ? remainder : firstLine;
  return { action: "save", title, summary, content };
}
