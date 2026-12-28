import { describe, expect, it } from "vitest";
import type { CatalogPrimaryWorkbenchCatalogSyncReadModel } from "../api/primary-workbench-admin-contracts";
import { catalogSyncScopeFromReadModel } from "../api/admin/primary-workbench-surface-read";
import { catalogSyncEstimateForSelection, catalogSyncFor } from "./primary-workbench-catalog-sync";

describe("Catalog sync workbench read model", () => {
  function setPage(productDomain: string, units: readonly (readonly [string, string])[]) {
    return catalogSyncFor({
      canManage: true,
      generatedAt: "2026-12-28T00:00:00.000Z",
      readinessBlockers: [],
      routeContext: { providerKey: null, unitKey: null },
      sourceScopeWorkset: {
        selectedScope: {
          hasConcreteScope: true,
          label: "A set",
          scope: { expansionId: "ref_set", languageCode: "en" },
        },
        // The workset lists its units by display name.
        units: units.map(([unitKey, displayName]) => ({
          providerKey: unitKey.split(":")[0],
          unitKey,
          displayName,
          productDomain,
          productForm: unitKey.split(":")[2],
          profileReady: true,
          state: "ready",
          commandContext: {},
        })),
      },
    } as unknown as Parameters<typeof catalogSyncFor>[0]);
  }

  it.each([
    [
      "magic",
      [
        ["mtgjson:mtg:set:reference-data", "MTGJSON Set Reference"],
        ["mtgjson:mtg:single-card:reference-data", "MTGJSON Card Reference"],
        ["scryfall:mtg:single-card:reference-data", "Scryfall"],
      ],
    ],
    [
      "lorcana",
      [
        ["lorcanajson:lorcana:set:reference-data", "LorcanaJSON Set Reference"],
        ["lorcast:lorcana:single-card:reference-data", "Lorcast"],
      ],
    ],
  ] as const)("offers a %s set every unit it can sync, not only its set reference", (productDomain, units) => {
    const sync = setPage(productDomain, units);

    expect(sync.scope.productForm).toBeNull();
    expect(sync.action.blockers).not.toContain("import-scope-required");
    expect(catalogSyncScopeFromReadModel(sync)).toMatchObject({
      productDomain,
      languageCode: "en",
      reference: { kind: "expansion", scopeRecordId: "ref_set" },
    });
    expect(catalogSyncScopeFromReadModel(sync)).not.toHaveProperty("productForm");
  });

  it("keeps the product form of a set whose first unit is a card unit", () => {
    const sync = setPage("pokemon", [
      ["tcgdex:pokemon:single-card:source-observation-import", "TCGdex"],
      ["tcgplayer:pokemon:sealed-product:source-observation-import", "TCGplayer"],
    ]);

    expect(catalogSyncScopeFromReadModel(sync)?.productForm).toBe("single-card");
  });

  it("recalculates the aggregate estimate and metered-provider callout after opt-out", () => {
    const preview = {
      estimate: {
        totalEstimatedRequestCount: 3,
        estimateState: "estimated" as const,
        estimateReason: null,
        creditConsumingProviders: [
          { providerKey: "scrydex", displayName: "Scrydex", unitKeys: ["scrydex:one-piece:card:import"] },
        ],
      },
      units: [
        unit({
          providerKey: "tcgdex",
          unitKey: "tcgdex:one-piece:card:import",
          estimatedRequestCount: 1,
        }),
        unit({
          providerKey: "scrydex",
          unitKey: "scrydex:one-piece:card:import",
          estimatedRequestCount: 2,
        }),
      ],
    } satisfies Pick<CatalogPrimaryWorkbenchCatalogSyncReadModel["preview"], "estimate" | "units">;

    expect(catalogSyncEstimateForSelection(preview, new Set(["tcgdex:one-piece:card:import"]))).toEqual({
      totalEstimatedRequestCount: 1,
      estimateState: "estimated",
      estimateReason: null,
      creditConsumingProviders: [],
    });
  });
});

function unit(input: {
  providerKey: string;
  unitKey: string;
  estimatedRequestCount: number | null;
}): CatalogPrimaryWorkbenchCatalogSyncReadModel["preview"]["units"][number] {
  return {
    providerKey: input.providerKey,
    unitKey: input.unitKey,
    displayName: input.providerKey,
    profileVersion: "2026.07.01",
    productDomain: "one-piece",
    productForm: "card",
    role: "supplementary",
    requirement: "optional",
    selected: true,
    eligibility: "eligible",
    childExecutionScope: {},
    estimate: {
      estimateState: input.estimatedRequestCount === null ? "estimate-unavailable" : "estimated",
      estimatedRequestCount: input.estimatedRequestCount,
      estimateReason: input.estimatedRequestCount === null ? "Provider did not estimate." : null,
    },
    blockers: [],
  };
}
