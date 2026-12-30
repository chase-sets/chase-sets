import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderAdapterRegistry } from "../../features/source-observations/api/provider-adapters/registry";
import { context, mutableProfileStore } from "../../features/source-observations/api/route-modules/route-test-harness";
import {
  NOW,
  providerActor,
  refreshSchedule,
  surfacePath,
  surfaceServices,
} from "../../features/source-observations/tests/primary-workbench-surface-fixtures";
import type { CatalogServices } from "../../support/authoring-support/services";
import { buildCatalogAuthoringTestApp } from "../../support/authoring-support/test-support";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("Catalog authoring workbench composition", () => {
  it("binds the real schedule service through buildCatalogAuthoringApi exactly once", async () => {
    const listRefreshSchedules = vi.fn(async () => [refreshSchedule("tcgdex"), refreshSchedule("tcgplayer")]);
    const services = {
      operatorSession: {} as never,
      dimensions: {} as never,
      displayTemplates: {} as never,
      fields: {} as never,
      referenceData: {} as never,
      components: {} as never,
      blueprints: {} as never,
      categories: {} as never,
      items: {} as never,
      productContents: {} as never,
      productMeasures: {} as never,
      productMeasureProfiles: {} as never,
      scopeRegistry: {} as never,
      providerScopeMappings: {} as never,
      countCapture: null,
      providerScopeDiscovery: {
        listRefreshSchedules,
        recordExtensionScopeObservations: async () => {
          throw new Error("Unexpected observation post");
        },
        processScheduledRefresh: async () => {
          throw new Error("Unexpected refresh");
        },
        runProviderRefreshNow: async () => {
          throw new Error("Unexpected refresh");
        },
        setRefreshPaused: async () => {
          throw new Error("Unexpected command");
        },
        listScopeObservations: async () => [],
        listCanonicalScopeRecordProposals: async () => ({ items: [], total: 0 }),
        acceptCanonicalScopeRecordProposal: async () => {
          throw new Error("Unexpected command");
        },
        createScopesFromProposals: async () => {
          throw new Error("Unexpected command");
        },
      },
      providerIntegrationProfiles: mutableProfileStore(),
      sourceObservations: {
        ...surfaceServices(),
        getProviderSendWindow: async () => ({ state: "unarmed" as const }),
        commandHandler: async () => {
          throw new Error("Unexpected source observation command");
        },
        providerAdapterRegistry: new ProviderAdapterRegistry([]),
        pruneSourceObservationJobRetention: async () => {
          throw new Error("Unexpected retention command");
        },
        projectors: [],
      },
      scopeSyncBatches: {} as never,
      catalogAliases: {} as never,
      attentionQueue: {} as never,
      authoringBulkJobs: {} as never,
      projectors: [],
      pool: {} as never,
      db: {} as never,
    } satisfies CatalogServices;
    const app = buildCatalogAuthoringTestApp(services, context, providerActor());
    const response = await app.request(`/api/catalog${surfacePath("health", "/catalog/providers/tcgdex")}`);
    expect(response.status).toBe(200);
    expect((await response.json()).providerRefreshSchedules).toEqual([refreshSchedule("tcgdex")]);
    expect(listRefreshSchedules).toHaveBeenCalledTimes(1);
  });
});
