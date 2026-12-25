import { describe, expect, it } from "vitest";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createInMemoryObservationStore } from "../../operator-session/tests/set-name-observation-fixture";
import type { CatalogProviderOptionQueryPage } from "../../source-observations/api/provider-option-query-cache";
import { catalogProviderIntegrationProfileVersions } from "../../source-observations/api/provider-integration-profiles";
import type { ProviderScopeDiscoveryPorts } from "./runtime";

const TEST_CONTEXT = {
  tenantId: "tnt_identity",
  audit: { performedByUserId: "usr_identity_system", forAccountId: "acc_identity_system" },
} as unknown as EventStoreContext;

describe("what a provider refresh keeps when it fails part way", () => {
  it("proposes a set again on the next run when its mapping could not be written", async () => {
    const harness = refreshHarness(1);
    harness.failMappingAt(1);

    await expect(harness.refresh()).resolves.toMatchObject({ status: "failed", errorMessage: "mapping refused" });
    expect(harness.observedSets()).toEqual([]);
    expect(harness.store.proposals()).toEqual([]);

    harness.failMappingAt(null);
    await expect(harness.refresh()).resolves.toMatchObject({ status: "succeeded", mappingsProposed: 1 });
    expect(harness.observedSets()).toEqual(["S1"]);

    // Nothing changed at the provider, so a third run has nothing to propose.
    await expect(harness.refresh()).resolves.toMatchObject({ status: "succeeded", mappingsProposed: 0 });
    expect(harness.store.runs.map(({ status }) => status)).toEqual(["failed", "succeeded", "succeeded"]);
  });

  it("keeps the sets written before the failure and proposes only the rest later", async () => {
    const harness = refreshHarness(60);
    harness.failMappingAt(26);

    await expect(harness.refresh()).resolves.toMatchObject({ status: "failed" });
    expect(harness.observedSets()).toHaveLength(25);
    expect(harness.mappedSets()).toEqual(harness.observedSets());

    harness.failMappingAt(null);
    await expect(harness.refresh()).resolves.toMatchObject({
      status: "succeeded",
      observationCount: 60,
      newObservationCount: 35,
      mappingsProposed: 35,
    });
    expect(harness.observedSets()).toHaveLength(60);
    expect(new Set(harness.mappedSets()).size).toBe(60);
  });

  it("writes each observation on the transaction that writes its mapping, and asks the provider outside one", async () => {
    const harness = refreshHarness(30);

    await harness.refresh();

    const marks = harness.store.statements.flatMap(({ sql }) =>
      sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK"
        ? [sql]
        : sql.includes("INSERT INTO catalog_provider_scope_observations")
          ? ["observation"]
          : [],
    );
    expect(marks.filter((mark) => mark !== "observation")).toEqual(["BEGIN", "COMMIT", "BEGIN", "COMMIT"]);
    expect(marks[0]).toBe("BEGIN");
    expect(marks.at(-1)).toBe("COMMIT");
    expect(harness.askedInTransaction()).toBe(false);
  });
});

function refreshHarness(setCount: number) {
  const store = createInMemoryObservationStore();
  const mapped: string[] = [];
  let mappings = 0;
  let failAt: number | null = null;
  let askedInTransaction = false;

  const ports: Partial<ProviderScopeDiscoveryPorts> = {
    listProfileVersions: async () =>
      catalogProviderIntegrationProfileVersions.filter((version) => version.providerKey === "scryfall"),
    queryIntegrationOptions: async (query) => {
      const boundaries = store.statements.filter(({ sql }) => ["BEGIN", "COMMIT", "ROLLBACK"].includes(sql));
      askedInTransaction ||= boundaries.at(-1)?.sql === "BEGIN";
      return optionPage(query.providerKey, query.queryKind, setCount);
    },
    providerScopeMappingCommandHandler: async ({ command }) => {
      mappings += 1;
      if (mappings === failAt) throw new Error("mapping refused");
      if (command.type === "ProposeProviderScopeMapping") mapped.push(String(command.candidate.evidence.externalId));
      return { state: {} as never, version: 1, newEvents: [{} as never], storedEvents: [] };
    },
  };
  Object.assign(store.ports, ports);

  return {
    store,
    refresh: () => store.runtime.runProviderRefreshNow({ providerKey: "scryfall", context: TEST_CONTEXT }),
    failMappingAt(position: number | null) {
      mappings = 0;
      failAt = position;
    },
    observedSets: () => store.observations().map(({ externalId }) => externalId),
    mappedSets: () => mapped,
    askedInTransaction: () => askedInTransaction,
  };
}

function optionPage(providerKey: string, queryKind: string, setCount: number): CatalogProviderOptionQueryPage {
  const items = Array.from({ length: setCount }, (_, index) => ({
    providerKey,
    queryKind,
    value: `S${index + 1}`,
    label: `Set number ${index + 1}`,
    description: null,
    parentValue: null,
    imageUrl: null,
    aliases: [],
    metadata: { setCode: `S${index + 1}` },
  }));
  return {
    items,
    total: items.length,
    count: items.length,
    page: { cursor: null, nextCursor: null, limit: items.length, hasMore: false },
    cache: { degraded: false, cacheOnly: false, diagnostics: [] } as unknown as CatalogProviderOptionQueryPage["cache"],
  };
}
