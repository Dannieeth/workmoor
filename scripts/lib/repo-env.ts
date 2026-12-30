// oxlint-disable effecttsgo/node-builtin-import -- Build bootstrap reads optional root env files before an Effect runtime exists.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

const REPO_ROOT = NodePath.resolve(NodeURL.fileURLToPath(import.meta.url), "../../..");

/** The process environment over the optional root `.env.local` and `.env`. */
export function loadRepoEnv(): Record<string, string | undefined> {
  return {
    ...readEnvFile(NodePath.join(REPO_ROOT, ".env")),
    ...readEnvFile(NodePath.join(REPO_ROOT, ".env.local")),
    ...process.env,
  };
}

function readEnvFile(path: string): Record<string, string | undefined> {
  return NodeFS.existsSync(path) ? NodeUtil.parseEnv(NodeFS.readFileSync(path, "utf8")) : {};
}
