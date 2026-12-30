import type { PullRequestChangeBreakdown } from "@t6tools/contracts/pullRequest";
import { summarizeChangedFiles } from "@t6tools/shared/changedFileKind";
import type { ProviderFileStats } from "@t6tools/source-control-core/server/PullRequestProvider";

export function toChangeBreakdown(stats: ProviderFileStats): PullRequestChangeBreakdown {
  if (stats.truncated) return null;
  return summarizeChangedFiles(stats.files);
}
