import { EnvironmentId } from "@t6tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t6tools/contracts/environment";

export const descriptorOf = (
  environmentId: string,
  label: string,
  capabilities: Partial<ExecutionEnvironmentDescriptor["capabilities"]> = {},
): ExecutionEnvironmentDescriptor => ({
  environmentId: EnvironmentId.make(environmentId),
  label,
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.0.0-test",
  capabilities: { repositoryIdentity: true, ...capabilities },
});
