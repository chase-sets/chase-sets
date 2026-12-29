import type { CatalogSyncProviderParticipationPreview } from "../api/catalog-sync-scope-planner";
import {
  createCatalogIntegrationRolloutControlPolicy,
  type CatalogIntegrationRolloutControlConfig,
} from "../api/governance/catalog-integration-rollout-controls";
import type { CatalogIntegrationRolloutControl } from "./contracts";
import {
  buildCatalogPrimaryWorkbenchReadModel,
  controlPlaneOverview,
  describe,
  expect,
  it,
  profileReview,
  sourceObservationScope,
  validateCatalogPrimaryWorkbenchReadModelContract,
} from "./primary-workbench-read-model-test-support";

const pokemon = "tcgdex:pokemon:single-card:source-observation-import";
const magic = "scryfall:mtg:single-card:reference-data";
const lorcast = "lorcast:lorcana:single-card:reference-data";
const lorcanaJson = "lorcanajson:lorcana:single-card:reference-data";
const lorcanaScrydex = "scrydex:lorcana:single-card:source-observation-import";
const yugiohSet = "ygojson:yugioh:set:reference-data";
const yugiohSealed = "ygojson:yugioh:sealed-product:reference-data";
const allUnits = [pokemon, magic, lorcast, lorcanaJson, lorcanaScrydex, yugiohSet, yugiohSealed];

// Production's stops: every one of them names the units it covers.
const stoppedUnits = [lorcast, lorcanaJson, lorcanaScrydex, yugiohSealed];
const production: CatalogIntegrationRolloutControlConfig = {
  disabledImportUnits: stoppedUnits,
  disabledPromotionUnits: stoppedUnits,
  lorcanaProductionSignoffReference: null,
};

function page(
  config: CatalogIntegrationRolloutControlConfig,
  selected: Readonly<{ unitKey?: string; providerKey?: string; units?: readonly string[] }>,
  planned: readonly string[] | null = null,
) {
  const policy = createCatalogIntegrationRolloutControlPolicy(config);
  const overview = controlPlaneOverview();
  const providerKey = selected.providerKey ?? selected.unitKey?.split(":")[0];
  const query = new URLSearchParams({
    languageCode: "en",
    expansionId: "set1",
    expansionName: "Set One",
    ...(providerKey ? { providerKey } : {}),
    ...(selected.unitKey ? { unitKey: selected.unitKey } : {}),
  });
  const model = buildCatalogPrimaryWorkbenchReadModel({
    requestUrl: `https://admin.example/catalog/integrations?${query}`,
    scopes: {
      items: providerKey
        ? [
            sourceObservationScope({
              provider_key: providerKey,
              expansion_id: "set1",
              expansion_name: "Set One",
              series_id: "",
              series_name: "",
              product_line_id: "",
              product_line_name: "",
            }),
          ]
        : [],
      total: 1,
      count: 1,
    },
    profileReviews: {
      items: (selected.units ?? allUnits).map((unitKey) =>
        profileReview({
          providerKey: unitKey.split(":")[0]!,
          profileKey: unitKey,
          ingestionUnitKey: unitKey,
          displayName: unitKey,
          active: true,
          lifecycle: "active",
        }),
      ),
      total: allUnits.length,
      count: allUnits.length,
    },
    controlPlaneOverview: {
      ...overview,
      activeJobs: { items: [], completeness: "complete" },
      unitActivity: { ...overview.unitActivity, units: [] },
      readiness: {
        ...overview.readiness,
        units: [],
        rolloutControls: {
          generatedAt: overview.generatedAt,
          controls: policy.snapshot().controls as unknown as CatalogIntegrationRolloutControl[],
        },
      },
    },
    catalogSyncPreview: planned ? plannedSync(planned) : null,
    canManageCatalog: true,
  });
  validateCatalogPrimaryWorkbenchReadModelContract(model);
  return { model, policy };
}

// What the API's planned preview answers on the page: it does not ask the rollout controls.
function plannedSync(unitKeys: readonly string[]) {
  return {
    status: "ready",
    startAllowed: true,
    explanation: "Eligible provider units are ready.",
    blockers: [],
    estimate: {
      totalEstimatedRequestCount: unitKeys.length,
      estimateState: "estimated",
      estimateReason: null,
      creditConsumingProviders: [],
    },
    units: unitKeys.map((unitKey) => ({
      providerKey: unitKey.split(":")[0],
      unitKey,
      displayName: unitKey,
      profileVersion: "1",
      role: "primary-source-observation",
      requirement: "optional",
      selected: true,
      eligibility: "eligible",
      childExecutionScope: {},
      estimate: { estimateState: "estimated", estimatedRequestCount: 1, estimateReason: null },
      blockers: [],
    })),
  } as unknown as CatalogSyncProviderParticipationPreview;
}

type Model = ReturnType<typeof page>["model"];
const isStop = (blocker: string) => blocker === "rollout-disabled" || blocker === "kill-switch-active";
const actionStops = (model: Model) =>
  model.actions.filter((action) => action.blockers.some(isStop)).map((action) => action.key);
const row = (model: Model, unitKey: string) =>
  model.sourceScopeWorkset.units.find((unit) => unit.unitKey === unitKey)!;
const rowStops = (model: Model, unitKey: string) => {
  const { actions } = row(model, unitKey);
  return [actions.import, actions.previewPromotion, actions.reapply].map((action) => action.blockers.some(isStop));
};
const runSync = (model: Model) => model.flow.stages.find((stage) => stage.key === "run-sync")!.state;

describe("Rollout stops on a workbench page", () => {
  it.each([
    ["Pokemon", pokemon],
    ["Magic", magic],
    ["the Yu-Gi-Oh! set list", yugiohSet],
  ])("leaves %s open while production stops other units", (_name, unitKey) => {
    const { model } = page(production, { unitKey }, [unitKey]);

    expect(model.readiness.blockers).toEqual([]);
    expect(model.readiness.rolloutEnabled).toBe(true);
    expect(model.importJobs.selectedScope?.readiness.rolloutEnabled).toBe(true);
    expect(model.dailyStatus.governance).toBeNull();
    expect(runSync(model)).not.toBe("blocked");
    expect(actionStops(model)).toEqual([]);
    expect(rowStops(model, unitKey)).toEqual([false, false, false]);
    expect(model.sourceOptions.status).not.toBe("blocked");
    expect(model.promotionPreview.blockers.some(isStop)).toBe(false);
    expect(model.catalogSync).toMatchObject({
      status: "ready",
      preview: { startAllowed: true, units: [{ unitKey, selected: true, eligibility: "eligible" }] },
      action: { state: "available", blockers: [] },
    });
    // The stops are still listed for the whole system, without calling this page or the workers stopped.
    expect(model.governanceControls).toMatchObject({
      summary: { activeRolloutStops: expect.any(Number) },
      rolloutMode: { state: "degraded", workerState: "running", rolloutEnabled: true, importKillSwitchActive: false },
    });
    expect(model.governanceControls.summary.activeRolloutStops).toBeGreaterThan(0);
  });

  it.each([lorcast, lorcanaJson, lorcanaScrydex, yugiohSealed])("keeps %s stopped everywhere", (unitKey) => {
    const { model } = page(production, { unitKey }, [unitKey]);

    expect(model.readiness.blockers).toContain("rollout-disabled");
    expect(model.readiness.rolloutEnabled).toBe(false);
    expect(model.dailyStatus.governance).toBe("stopped");
    expect(runSync(model)).toBe("blocked");
    expect(actionStops(model)).toEqual(
      expect.arrayContaining(["scope.sync", "scope.import", "observation.promote"]),
    );
    expect(rowStops(model, unitKey)).toEqual([true, true, true]);
    expect(model.sourceOptions.status).toBe("blocked");
    expect(model.catalogSync).toMatchObject({
      status: "blocked",
      preview: { startAllowed: false, units: [{ unitKey, selected: false, eligibility: "blocked" }] },
      action: { state: "blocked" },
    });
    expect(model.catalogSync.preview.explanation).not.toContain("ready");
    expect(model.governanceControls.rolloutMode).toMatchObject({ state: "stopped", workerState: "paused" });
  });

  it.each([
    ["the open unit", yugiohSet],
    ["the stopped unit", yugiohSealed],
  ])("blocks only the stopped unit of a plan, with %s selected", (_name, unitKey) => {
    const { model, policy } = page(production, { unitKey }, [yugiohSet, yugiohSealed]);

    expect(model.catalogSync.preview.units).toMatchObject([
      { unitKey: yugiohSet, selected: true, eligibility: "eligible", blockers: [] },
      {
        unitKey: yugiohSealed,
        selected: false,
        eligibility: "blocked",
        blockers: [
          {
            code: "provider-rollout-blocked",
            message: policy.decide({ capability: "import", providerKey: "ygojson", unitKey: yugiohSealed }).message,
          },
          { code: "provider-rollout-blocked" },
        ],
      },
    ]);
    expect(model.catalogSync).toMatchObject({
      status: "degraded",
      preview: { startAllowed: true, estimate: { totalEstimatedRequestCount: 1 } },
      action: { state: "degraded", blockers: [] },
    });
    expect(runSync(model)).not.toBe("blocked");
    expect(rowStops(model, yugiohSet)).toEqual([false, false, false]);
    expect(rowStops(model, yugiohSealed)).toEqual([true, true, true]);
  });

  it.each<[string, CatalogIntegrationRolloutControlConfig]>([
    ["a stop on every import", { disabledImports: "all" }],
    ["a read-only control plane", { controlPlaneMode: "read-only" }],
    ["a stop on the provider", { disabledImports: ["tcgdex"] }],
  ])("blocks a unit for %s, which names no unit", (_name, config) => {
    const { model } = page(config, { unitKey: pokemon }, [pokemon]);

    expect(model.readiness.blockers).toContain("rollout-disabled");
    expect(model.dailyStatus.governance).toBe("stopped");
    expect(rowStops(model, pokemon)).toEqual([true, true, true]);
    expect(model.catalogSync.action.blockers).toContain("rollout-disabled");
    expect(model.catalogSync.preview.startAllowed).toBe(false);
  });

  it("agrees with the API's own import decision for every unit", () => {
    for (const unitKey of allUnits) {
      const { model, policy } = page(production, { unitKey }, [unitKey]);
      const { allowed } = policy.decide({ capability: "import", providerKey: unitKey.split(":")[0], unitKey });
      expect([unitKey, model.catalogSync.preview.startAllowed]).toEqual([unitKey, allowed]);
    }
  });

  it("matches a unit key whatever its letter case, and a list that names everything", () => {
    const controls = (unitKeys: string[]): CatalogIntegrationRolloutControlConfig => ({ disabledImportUnits: unitKeys });

    expect(page(controls([pokemon.toUpperCase()]), { unitKey: pokemon }).model.readiness.rolloutEnabled).toBe(false);
    expect(page({ disabledImportUnits: "all" }, { unitKey: magic }).model.readiness.rolloutEnabled).toBe(false);
  });
});
