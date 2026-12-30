import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";

import * as VcsProcess from "../vcs/VcsProcess.ts";

export const WORKTREE_INCLUDE_FILE_NAME = ".worktreeinclude";
const MAX_WORKTREE_INCLUDE_CONFIG_BYTES = 64 * 1024;
const MAX_INCLUDE_FILE_BYTES = 50 * 1024 * 1024;
const BLOCKED_SEGMENTS = new Set([".git", "node_modules"]);

interface CompiledIncludeRule {
  readonly negated: boolean;
  readonly matcher: RegExp;
}

function escapeRegex(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globBodyToRegex(normalized: string): string {
  let regex = "";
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
  return regex;
}

function compileIncludeRule(rawPattern: string): CompiledIncludeRule | null {
  let line = rawPattern.trim();
  if (line === "" || line.startsWith("#")) return null;
  let negated = false;
  if (line.startsWith("!")) {
    negated = true;
    line = line.slice(1).trim();
  } else if (line.startsWith("\\#") || line.startsWith("\\!")) {
    line = line.slice(1);
  }
  if (line === "") return null;

  let normalized = line.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
  const rootAnchored = normalized.startsWith("/");
  if (rootAnchored) {
    normalized = normalized.slice(1);
  }
  const directoryOnly = normalized.endsWith("/");
  if (directoryOnly) {
    normalized = normalized.replace(/\/+$/, "");
  }
  if (normalized === "") return null;

  const hasSlash = normalized.includes("/");
  const body = globBodyToRegex(normalized);
  // Bare patterns without a slash match at any directory depth (standard .gitignore / .worktreeinclude semantics).
  const prefix = rootAnchored || hasSlash ? "^" : "^(?:.*/)?";
  const suffix = directoryOnly ? "/.*$" : "(?:/.*)?$";
  return {
    negated,
    matcher: new RegExp(`${prefix}${body}${suffix}`),
  };
}

export function parseWorktreeIncludeFile(content: string): ReadonlyArray<string> {
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

export function matchesWorktreeIncludeRules(
  relativePath: string,
  rules: ReadonlyArray<CompiledIncludeRule>,
): boolean {
  let matched = false;
  for (const rule of rules) {
    if (rule.matcher.test(relativePath)) {
      matched = !rule.negated;
    }
  }
  return matched;
}

const isContainedPath = (path: Path.Path, root: string, target: string): boolean => {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  return resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`);
};

const defaultFilterGitIgnored = Effect.fn("worktreeIncludeSync.filterGitIgnored")(function* (
  sourceRoot: string,
  candidates: ReadonlyArray<string>,
): Effect.fn.Return<ReadonlySet<string> | null> {
  if (candidates.length === 0) return new Set<string>();
  const vcsProcessOption = yield* Effect.serviceOption(VcsProcess.VcsProcess);
  if (Option.isNone(vcsProcessOption)) return null;
  const vcsProcess = vcsProcessOption.value;

  const insideWorkTree = yield* vcsProcess
    .run({
      operation: "worktree-include-check-repo",
      command: "git",
      args: ["rev-parse", "--is-inside-work-tree"],
      cwd: sourceRoot,
      allowNonZeroExit: true,
      timeoutMs: 5_000,
    })
    .pipe(
      Effect.map((out) => out.exitCode === 0 && out.stdout.trim() === "true"),
      Effect.orElseSucceed(() => false),
    );
  if (!insideWorkTree) return null;

  const result = yield* vcsProcess
    .run({
      operation: "worktree-include-check-ignore",
      command: "git",
      args: ["check-ignore", "--stdin", "-z"],
      cwd: sourceRoot,
      stdin: `${candidates.join("\0")}\0`,
      allowNonZeroExit: true,
      timeoutMs: 10_000,
    })
    .pipe(Effect.orElseSucceed(() => null));

  if (result === null) return null;
  // git check-ignore exits 0 when one or more paths are ignored, 1 when none are ignored, 128 on error.
  if (result.exitCode !== 0 && result.exitCode !== 1) return null;
  const ignored = new Set<string>();
  for (const entry of result.stdout.split("\0")) {
    if (entry.length > 0) {
      ignored.add(entry);
    }
  }
  return ignored;
});

/**
 * Copies gitignored local files matching `.worktreeinclude` and `patterns` into a new worktree.
 * Never follows symlinks, never overwrites existing files, and skips `.git`/`node_modules`/>50 MiB.
 */
export const syncWorktreeIncludedFiles = Effect.fn("worktreeIncludeSync.syncWorktreeIncludedFiles")(
  function* (input: {
    readonly sourceRoot: string;
    readonly targetWorktreePath: string;
    readonly patterns: ReadonlyArray<string>;
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly filterGitIgnored?: (
      sourceRoot: string,
      relativePaths: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlySet<string> | null>;
  }) {
    const { fileSystem, path } = input;

    // Read repo-level `.worktreeinclude` if present and not a symlink.
    const includeFilePath = path.join(input.sourceRoot, WORKTREE_INCLUDE_FILE_NAME);
    const includeFileStat = yield* fileSystem
      .lstat(includeFilePath)
      .pipe(Effect.orElseSucceed(() => null));
    const filePatterns =
      includeFileStat !== null &&
      includeFileStat.type === "File" &&
      Number(includeFileStat.size) <= MAX_WORKTREE_INCLUDE_CONFIG_BYTES
        ? yield* fileSystem.readFileString(includeFilePath).pipe(
            Effect.map(parseWorktreeIncludeFile),
            Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
          )
        : [];

    const combinedPatterns = [...filePatterns, ...input.patterns];
    const rules = combinedPatterns
      .map(compileIncludeRule)
      .filter((rule): rule is CompiledIncludeRule => rule !== null);
    if (rules.length === 0) return [] as ReadonlyArray<string>;

    const candidates: Array<string> = [];

    // Shares the outer syncWorktreeIncludedFiles span while walking directories.
    const walk = Effect.fnUntraced(function* walkDir(
      relativeDir: string,
      depth: number,
    ): Effect.fn.Return<void> {
      if (depth > 6) return;
      const absDir =
        relativeDir === "" ? input.sourceRoot : path.join(input.sourceRoot, relativeDir);
      const entries = yield* fileSystem
        .readDirectory(absDir)
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
      for (const name of entries) {
        if (BLOCKED_SEGMENTS.has(name)) continue;
        const relPath = relativeDir === "" ? name : `${relativeDir}/${name}`;
        const absPath = path.join(input.sourceRoot, relPath);
        // Always lstat so symlinks to files or directories outside the repo are never followed.
        const stat = yield* fileSystem.lstat(absPath).pipe(Effect.orElseSucceed(() => null));
        if (stat === null || stat.type === "SymbolicLink") continue;
        if (stat.type === "Directory") {
          yield* walkDir(relPath, depth + 1);
          continue;
        }
        if (stat.type !== "File" || Number(stat.size) > MAX_INCLUDE_FILE_BYTES) continue;
        if (!matchesWorktreeIncludeRules(relPath, rules)) continue;
        candidates.push(relPath);
      }
    });

    yield* walk("", 0);
    if (candidates.length === 0) return [] as ReadonlyArray<string>;

    // Fail closed if sourceRoot is a Git repository (.git exists) and git check-ignore could not run (P1-C4).
    const hasGitMarker = yield* fileSystem.lstat(path.join(input.sourceRoot, ".git")).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    const ignoredSet = yield* (input.filterGitIgnored ?? defaultFilterGitIgnored)(
      input.sourceRoot,
      candidates,
    );
    if (hasGitMarker && ignoredSet === null) {
      return [] as ReadonlyArray<string>;
    }
    const eligible =
      ignoredSet === null ? candidates : candidates.filter((relPath) => ignoredSet.has(relPath));

    const hasSymlinkedAncestor = Effect.fnUntraced(function* (relPath: string) {
      const parts = relPath.split("/").slice(0, -1);
      let current = input.targetWorktreePath;
      for (const part of parts) {
        current = path.join(current, part);
        const stat = yield* fileSystem.lstat(current).pipe(Effect.orElseSucceed(() => null));
        if (stat !== null && stat.type === "SymbolicLink") return true;
      }
      return false;
    });

    const copied: Array<string> = [];
    for (const relPath of eligible) {
      const absPath = path.join(input.sourceRoot, relPath);
      const destPath = path.join(input.targetWorktreePath, relPath);
      if (!isContainedPath(path, input.targetWorktreePath, destPath)) continue;
      if (yield* hasSymlinkedAncestor(relPath)) continue;
      const destLstat = yield* fileSystem.lstat(destPath).pipe(Effect.orElseSucceed(() => null));
      if (destLstat !== null) continue;
      yield* fileSystem
        .makeDirectory(path.dirname(destPath), { recursive: true })
        .pipe(Effect.ignore);
      yield* fileSystem.copyFile(absPath, destPath).pipe(
        Effect.tap(() => Effect.sync(() => copied.push(relPath))),
        Effect.ignore,
      );
    }

    return copied as ReadonlyArray<string>;
  },
);
