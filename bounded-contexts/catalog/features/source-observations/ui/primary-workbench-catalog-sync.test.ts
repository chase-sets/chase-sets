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

  it.each([
    [
      "one-piece",
      [
        ["scrydex:one-piece:sealed-product:source-observation-import", "Scrydex One Piece Sealed Products"],
        ["scrydex:one-piece:single-card:source-observation-import", "Scrydex One Piece Single Cards"],
        ["tcgplayer:one-piece:single-card:source-observation-import", "TCGplayer One Piece Single Cards"],
      ],
    ],
    [
      "pokemon",
      [
        ["tcgdex:pokemon:single-card:source-observation-import", "TCGdex"],
        ["tcgplayer:pokemon:sealed-product:source-observation-import", "TCGplayer Pokemon Sealed Products"],
      ],
    ],
  ] as const)("names no product form for a %s set that imports cards and sealed products", (productDomain, units) => {
    for (const listed of [units, [...units].reverse()]) {
      const sync = setPage(productDomain, listed);

      expect(sync.scope.productDomain).toBe(productDomain);
      expect(catalogSyncScopeFromReadModel(sync)).not.toHaveProperty("productForm");
    }
  });

  it("keeps the card form of a Yu-Gi-Oh! set, whose sealed products and sets are reference data", () => {
    const sync = setPage("yugioh", [
      ["tcgplayer:yugioh:single-card:source-observation-import", "TCGplayer Yu-Gi-Oh Single Cards"],
      ["ygojson:yugioh:sealed-product:reference-data", "YGOJSON Sealed Products"],
      ["ygojson:yugioh:set:reference-data", "YGOJSON"],
      ["ygoprodeck:yugioh:single-card:reference-data", "YGOPRODeck"],
    ]);

    expect(catalogSyncScopeFromReadModel(sync)?.productForm).toBe("single-card");
  });
  describe("a unit that spends credits", () => {
    const scrydex = "scrydex:one-piece:single-card:source-observation-import";
    const tcgdex = "tcgdex:one-piece:single-card:source-observation-import";
    const planned = (unitKeys: readonly string[], creditLimitUnitKeys: readonly string[]) =>
      catalogSyncFor({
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
          units: [{ productDomain: "one-piece", productForm: "single-card" }],
        },
        creditLimitUnitKeys,
        catalogSyncPreview: {
          status: "ready",
          startAllowed: true,
          explanation: "Ready.",
          blockers: [],
          estimate: {
            totalEstimatedRequestCount: 5,
            estimateState: "estimated",
            estimateReason: null,
            creditConsumingProviders: [{ providerKey: "scrydex", displayName: "Scrydex", unitKeys: [scrydex] }],
          },
          units: unitKeys.map((unitKey) => ({
            providerKey: unitKey.split(":")[0],
            unitKey,
            displayName: unitKey,
            role: "primary-source-observation",
            requirement: "optional",
            selected: true,
            eligibility: "eligible",
            childExecutionScope: {},
            estimate: { estimateState: "estimated", estimatedRequestCount: unitKey === scrydex ? 4 : 1 },
            blockers: [],
          })),
        },
      } as unknown as Parameters<typeof catalogSyncFor>[0]);
    const boxes = (sync: ReturnType<typeof planned>) =>
      sync.preview.units.map((entry) => [entry.unitKey, entry.selected, entry.needsCreditLimit]);

    it("starts unselected, with its reason, when the sync would be refused for it", () => {
      const sync = planned([tcgdex, scrydex], [scrydex]);

      expect(boxes(sync)).toEqual([
        [tcgdex, true, false],
        [scrydex, false, true],
      ]);
      // What Start would send, and what the page says it costs, leave the unit out too.
      expect(catalogSyncScopeFromReadModel(sync)?.providerParticipation).toEqual({
        requiredUnitKeys: [],
        selectedUnitKeys: [tcgdex],
        excludedUnitKeys: [scrydex],
      });
      expect(sync.preview.estimate).toMatchObject({ totalEstimatedRequestCount: 1, creditConsumingProviders: [] });
      expect(sync.preview.startAllowed).toBe(true);
      expect(sync.action.state).toBe("available");
    });

    it("stays selected when it is already imported", () => {
      const sync = planned([tcgdex, scrydex], []);

      expect(boxes(sync)).toEqual([
        [tcgdex, true, false],
        [scrydex, true, false],
      ]);
      expect(sync.preview.estimate.totalEstimatedRequestCount).toBe(5);
    });

    it("leaves nothing to start when it is the set's only unit", () => {
      const sync = planned([scrydex], [scrydex]);

      expect(boxes(sync)).toEqual([[scrydex, false, true]]);
      expect(sync.preview.startAllowed).toBe(false);
      expect(sync.action).toMatchObject({ state: "blocked", blockers: ["unit-selection-required"] });
    });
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
    needsCreditLimit: false,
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
