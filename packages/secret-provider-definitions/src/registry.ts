import { makeSecretProviderDefinitionRegistry } from "@t6tools/secret-provider-core/shared/definition";
import * as OnePassword from "@t6tools/secret-provider-onepassword/shared/definition";

export const builtInSecretProviderDefinitions = makeSecretProviderDefinitionRegistry([
  OnePassword.definition,
]);
