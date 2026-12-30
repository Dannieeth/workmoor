import { assert, describe, it } from "@effect/vitest";
import type { ServerProviderModel } from "@t6tools/contracts/server";

import * as ModelCatalog from "./ModelCatalog.ts";

const model = (overrides: Partial<ServerProviderModel>): ServerProviderModel => ({
  slug: "model-test",
  name: "Model Test",
  isCustom: false,
  capabilities: null,
  ...overrides,
});

const catalogModel = (
  slug: string,
  status: ModelCatalog.ProviderCatalogModel["status"],
): ModelCatalog.ProviderCatalogModel => ({
  slug,
  name: slug,
  status,
  capabilities: null,
  adapter: undefined,
  profileAdapter: undefined,
});

const prefixFamily: ModelCatalog.CatalogMatching = {
  family: (slug) => slug.replace(/^vendor\./, ""),
};

describe("classifyCatalogModels", () => {
  it("flags only known legacy models, clears stale flags, and skips custom models", () => {
    const catalog: ModelCatalog.ProviderCatalog = {
      models: [catalogModel("old-model", "legacy")],
      defaultChatModel: undefined,
    };
    const models = [
      model({ slug: "current-a" }),
      model({ slug: "current-b", isLegacy: true }),
      model({ slug: "old-model" }),
      model({ slug: "my-own-model", isCustom: true, isLegacy: true }),
    ];
    assert.deepStrictEqual(
      ModelCatalog.classifyCatalogModels(models, catalog).map((entry) => [
        entry.slug,
        entry.isLegacy ?? false,
      ]),
      [
        ["current-a", false],
        ["current-b", false],
        ["old-model", true],
        ["my-own-model", true],
      ],
    );
  });

  it("matches a catalog model to its qualified discovered id", () => {
    const catalog: ModelCatalog.ProviderCatalog = {
      models: [catalogModel("model-old", "legacy")],
      defaultChatModel: undefined,
    };
    assert.deepStrictEqual(
      ModelCatalog.classifyCatalogModels(
        [model({ slug: "vendor.model-old" })],
        catalog,
        prefixFamily,
      ).map((entry) => entry.isLegacy),
      [true],
    );
  });
});

describe("applyModelCatalog", () => {
  it("keeps the provider's own default model", () => {
    const models = [
      model({ slug: "model-provider-default", isDefault: true }),
      model({ slug: "model-catalog-default" }),
    ];
    assert.deepStrictEqual(
      ModelCatalog.applyModelCatalog(
        {
          enabled: true,
          installed: true,
          version: null,
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-01-01T00:00:00.000Z",
          models,
          slashCommands: [],
          skills: [],
        },
        {
          models: [catalogModel("model-catalog-default", "current")],
          defaultChatModel: "model-catalog-default",
        },
      ).models,
      models,
    );
  });
});
