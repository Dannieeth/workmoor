import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

const MAX_RULE_FILE_BYTES = 32 * 1024;
const MAX_TOTAL_RULES_BYTES = 16 * 1024;

export interface LoadedPathScopedRule {
  readonly relativePath: string;
  readonly body: string;
  readonly byteLength: number;
  readonly matchedPatterns: ReadonlyArray<string>;
}

interface ParsedRuleFrontmatter {
  readonly paths: ReadonlyArray<string>;
  readonly body: string;
}

function escapeRegex(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globToRegExp(pattern: string): RegExp {
  const normalized = pattern
    .trim()
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "");
  let regex = "^";
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]!;
    if (ch === "*" && normalized[i + 1] === "*") {
      if (normalized[i + 2] === "/") {
        regex += "(?:.*/)?";
        i += 2;
      } else {
        regex += ".*";
        i += 1;
      }
    } else if (ch === "*") {
      regex += "[^/]*";
    } else if (ch === "?") {
      regex += "[^/]";
    } else {
      regex += escapeRegex(ch);
    }
  }
  regex += "$";
  return new RegExp(regex);
}

/**
 * Parses YAML frontmatter (`paths:` / `globs:`) from `.claude/rules/*.md` files.
 */
export function parseClaudeRuleFrontmatter(raw: string): ParsedRuleFrontmatter {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (match === null) {
    return { paths: [], body: raw.trim() };
  }
  const frontmatter = match[1] ?? "";
  const body = (match[2] ?? "").trim();
  const paths: Array<string> = [];
  const lines = frontmatter.split(/\r?\n/);
  let collectingList = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const keyMatch = /^(paths|globs)\s*:\s*(.*)$/i.exec(trimmed);
    if (keyMatch !== null) {
      const remainder = (keyMatch[2] ?? "").trim();
      if (remainder === "") {
        collectingList = true;
      } else if (remainder.startsWith("[") && remainder.endsWith("]")) {
        collectingList = false;
        for (const item of remainder.slice(1, -1).split(",")) {
          const cleaned = item.trim().replace(/^["']|["']$/g, "");
          if (cleaned.length > 0) paths.push(cleaned);
        }
      } else {
        collectingList = false;
        for (const item of remainder.split(",")) {
          const cleaned = item.trim().replace(/^["']|["']$/g, "");
          if (cleaned.length > 0) paths.push(cleaned);
        }
      }
      continue;
    }
    if (collectingList) {
      const listMatch = /^-\s+(.+)$/.exec(trimmed);
      if (listMatch !== null) {
        const cleaned = (listMatch[1] ?? "").trim().replace(/^["']|["']$/g, "");
        if (cleaned.length > 0) paths.push(cleaned);
      } else if (/^[a-zA-Z0-9_-]+\s*:/.test(trimmed)) {
        collectingList = false;
      }
    }
  }

  return { paths, body };
}

function ruleMatchesOwnedPaths(
  rulePatterns: ReadonlyArray<string>,
  ownedPaths: ReadonlyArray<string>,
): ReadonlyArray<string> {
  // Rules without path filters apply unconditionally to the whole repo.
  if (rulePatterns.length === 0) return ["*"];
  if (ownedPaths.length === 0) return [];

  const normalizedOwned = ownedPaths
    .map((p) =>
      p
        .trim()
        .replaceAll("\\", "/")
        .replace(/^(?:\.\/)+/, "")
        .replace(/^\/+/, "")
        .replace(/\/+\*\*$/, "/sample.ts")
        .replace(/\/+\*$/, "/sample.ts")
        .replace(/\/+$/, "/sample.ts"),
    )
    .filter((p) => p.length > 0);

  const matched: Array<string> = [];
  for (const pattern of rulePatterns) {
    const normalizedPattern = pattern
      .trim()
      .replaceAll("\\", "/")
      .replace(/^(?:\.\/)+/, "")
      .replace(/^\/+/, "");
    const matcher = globToRegExp(normalizedPattern);
    const isDirectoryCatchAll =
      normalizedPattern.endsWith("/**") ||
      normalizedPattern.endsWith("/*") ||
      normalizedPattern.endsWith("/");
    const patternDirPrefix = isDirectoryCatchAll
      ? normalizedPattern
          .replace(/\/\*\*$/, "")
          .replace(/\/\*$/, "")
          .replace(/\/+$/, "")
      : "";

    const hits = normalizedOwned.some(
      (owned) =>
        matcher.test(owned) ||
        (patternDirPrefix.length > 0 &&
          (owned === patternDirPrefix ||
            owned.startsWith(`${patternDirPrefix}/`) ||
            patternDirPrefix.startsWith(`${owned.replace(/\/sample\.ts$/, "")}/`))),
    );
    if (hits) matched.push(pattern);
  }
  return matched;
}

/**
 * Loads `.claude/rules/*.md` and nested subdirectory `CLAUDE.md` files that match `ownedPaths`
 * from `worktreeRoot` (never following symlinks, capped at `MAX_TOTAL_RULES_BYTES`).
 * Used for non-Claude providers that do not natively load `.claude/rules/*.md`, and for the
 * Project Context Inspector.
 */
export const loadPathScopedRules = Effect.fn("projectPathRules.loadPathScopedRules")(
  function* (input: {
    readonly worktreeRoot: string;
    readonly ownedPaths: ReadonlyArray<string>;
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly maxTotalBytes?: number;
  }): Effect.fn.Return<ReadonlyArray<LoadedPathScopedRule>> {
    const { fileSystem, path } = input;
    const budget = input.maxTotalBytes ?? MAX_TOTAL_RULES_BYTES;
    const loaded: Array<LoadedPathScopedRule> = [];
    let usedBytes = 0;

    const tryReadRegularFile = Effect.fnUntraced(function* (absPath: string) {
      const stat = yield* fileSystem.lstat(absPath).pipe(Effect.orElseSucceed(() => null));
      if (stat === null || stat.type !== "File" || Number(stat.size) > MAX_RULE_FILE_BYTES) {
        return null;
      }
      return yield* fileSystem.readFileString(absPath).pipe(Effect.orElseSucceed(() => null));
    });

    const hasSymlinkedAncestor = Effect.fnUntraced(function* (relPath: string) {
      const segments = relPath.split("/").filter((s) => s.length > 0);
      let current = input.worktreeRoot;
      for (const seg of segments) {
        current = path.join(current, seg);
        const st = yield* fileSystem.lstat(current).pipe(Effect.orElseSucceed(() => null));
        if (st !== null && st.type === "SymbolicLink") return true;
      }
      return false;
    });

    // 1. Walk `.claude/rules/**/*.md` (deterministic alphabetical order, max depth 4).
    const rulesRoot = path.join(input.worktreeRoot, ".claude", "rules");
    const claudeDirSymlink = yield* hasSymlinkedAncestor(".claude/rules");
    const walkRules = Effect.fnUntraced(function* walkDir(
      relDir: string,
      depth: number,
    ): Effect.fn.Return<void> {
      if (claudeDirSymlink || depth > 4 || usedBytes >= budget) return;
      const absDir = relDir === "" ? rulesRoot : path.join(rulesRoot, relDir);
      const dirStat = yield* fileSystem.lstat(absDir).pipe(Effect.orElseSucceed(() => null));
      if (dirStat === null || dirStat.type !== "Directory") return;
      const entries = yield* fileSystem
        .readDirectory(absDir)
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
      for (const name of [...entries].toSorted()) {
        if (usedBytes >= budget) break;
        const rel = relDir === "" ? name : `${relDir}/${name}`;
        const abs = path.join(rulesRoot, rel);
        const stat = yield* fileSystem.lstat(abs).pipe(Effect.orElseSucceed(() => null));
        if (stat === null || stat.type === "SymbolicLink") continue;
        if (stat.type === "Directory") {
          yield* walkDir(rel, depth + 1);
          continue;
        }
        if (stat.type !== "File" || !name.toLowerCase().endsWith(".md")) continue;
        const raw = yield* tryReadRegularFile(abs);
        if (raw === null) continue;
        const parsed = parseClaudeRuleFrontmatter(raw);
        if (parsed.body.length === 0) continue;
        const matchedPatterns = ruleMatchesOwnedPaths(parsed.paths, input.ownedPaths);
        if (matchedPatterns.length === 0) continue;
        const byteLength = Buffer.byteLength(parsed.body, "utf8");
        if (usedBytes + byteLength > budget) continue;
        usedBytes += byteLength;
        loaded.push({
          relativePath: `.claude/rules/${rel}`,
          body: parsed.body,
          byteLength,
          matchedPatterns,
        });
      }
    });
    yield* walkRules("", 0);

    // 2. Load nested subdirectory `CLAUDE.md` along ancestor directories of `ownedPaths`.
    const seenDirs = new Set<string>();
    for (const rawOwned of input.ownedPaths) {
      const cleaned = rawOwned
        .trim()
        .replaceAll("\\", "/")
        .replace(/^(?:\.\/)+/, "")
        .replace(/^\/+/, "")
        .replace(/\/\*\*.*$/, "")
        .replace(/\/\*.*$/, "");
      if (cleaned.length === 0) continue;
      const segments = cleaned.split("/").filter((s) => s.length > 0 && s !== "." && s !== "..");
      let current = "";
      for (const segment of segments) {
        current = current === "" ? segment : `${current}/${segment}`;
        if (seenDirs.has(current)) continue;
        seenDirs.add(current);
        if (usedBytes >= budget) break;
        if (yield* hasSymlinkedAncestor(current)) break;
        const candidatePath = path.join(input.worktreeRoot, current, "CLAUDE.md");
        const raw = yield* tryReadRegularFile(candidatePath);
        if (raw === null || raw.trim().length === 0) continue;
        const body = raw.trim();
        const byteLength = Buffer.byteLength(body, "utf8");
        if (usedBytes + byteLength > budget) continue;
        usedBytes += byteLength;
        loaded.push({
          relativePath: `${current}/CLAUDE.md`,
          body,
          byteLength,
          matchedPatterns: [current],
        });
      }
    }

    return loaded;
  },
);
