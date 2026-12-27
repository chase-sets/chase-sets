import { describe, expect, it } from "vitest";
import { createEventStoreError } from "@chase-sets/event-core/event-store";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createInMemoryObservationStore } from "../../operator-session/tests/set-name-observation-fixture";
import {
  createCatalogIntegrationRolloutControlPolicy,
  type CatalogIntegrationRolloutControlConfig,
} from "../../source-observations/api/governance/catalog-integration-rollout-controls";
import type { CatalogProviderOptionQueryPage } from "../../source-observations/api/provider-option-query-cache";
import {
  catalogProviderIntegrationProfileVersions,
  type CatalogProviderIntegrationProfileVersionRecord,
} from "../../source-observations/api/provider-integration-profiles";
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

    await expect(harness.refresh()).resolves.toMatchObject({
      status: "failed",
      observationCount: 25,
      newObservationCount: 25,
      mappingsProposed: 25,
    });
    expect(harness.store.runs.at(-1)).toMatchObject({ status: "failed", observationCount: 25 });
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

  it("writes a provider's product lines together, however many there are", async () => {
    // Only TCGplayer's profiles list product lines, and the server never asks TCGplayer for them.
    const profiles = catalogProviderIntegrationProfileVersions
      .filter((version) => version.providerKey === "tcgplayer")
      .map((version) => ({
        ...version,
        profile: {
          ...version.profile,
          capabilities: [...version.profile.capabilities, "provider-option-query" as const],
        },
      }));
    const harness = refreshHarness(60, "tcgplayer", {}, profiles);

    await expect(harness.refresh()).resolves.toMatchObject({ status: "succeeded" });

    const batches: string[][] = [];
    for (const { sql, params } of harness.store.statements) {
      if (sql === "BEGIN") batches.push([]);
      if (sql.includes("INSERT INTO catalog_provider_scope_observations")) batches.at(-1)!.push(String(params[2]));
    }
    const productLines = batches.filter((batch) => batch.includes("product-line"));
    expect(productLines.length).toBeGreaterThan(0);
    expect(productLines.every((batch) => batch.length === 60)).toBe(true);
  });
});

describe("a provider refresh whose outcome cannot be recorded", () => {
  it("ends as failed instead of stopping the providers after it", async () => {
    const harness = refreshHarness(2);
    const query = harness.store.db.query.bind(harness.store.db);
    Object.assign(harness.store.db, {
      query: async (sql: string, params?: readonly unknown[]) => {
        if (sql.includes("SET last_run_completed_at")) throw new Error("connection lost");
        return query(sql, params);
      },
    });

    await expect(harness.refresh()).resolves.toMatchObject({
      status: "failed",
      observationCount: 2,
      errorMessage: "The refresh could not be recorded: connection lost",
    });
  });
});

describe("a provider refresh that meets another writer", () => {
  const deadlock = Object.assign(new Error("deadlock detected"), { code: "40P01" });
  const refusedAppend = createEventStoreError("concurrency_conflict", "Retryable Postgres conflict.", {
    postgresCode: "40001",
  });

  it.each([
    ["the database's own error", deadlock],
    ["the event store's error", refusedAppend],
  ])("writes the batch again after %s", async (_name, error) => {
    const harness = refreshHarness(30);
    harness.failMappingAt(27, error);

    await expect(harness.refresh()).resolves.toMatchObject({
      status: "succeeded",
      observationCount: 30,
      newObservationCount: 30,
      mappingsProposed: 30,
    });
    expect(harness.observedSets()).toHaveLength(30);
    expect(new Set(harness.mappedSets()).size).toBe(30);
  });

  it("gives up after the third attempt", async () => {
    const harness = refreshHarness(1);
    harness.failMappingAt("always", deadlock);

    await expect(harness.refresh()).resolves.toMatchObject({
      status: "failed",
      observationCount: 0,
      errorMessage: "deadlock detected",
    });
    expect(harness.store.statements.filter(({ sql }) => sql === "BEGIN")).toHaveLength(3);
    expect(harness.observedSets()).toEqual([]);
  });

  it("does not repeat a batch that was refused for another reason", async () => {
    const harness = refreshHarness(1);
    harness.failMappingAt("always");

    await expect(harness.refresh()).resolves.toMatchObject({ status: "failed" });
    expect(harness.store.statements.filter(({ sql }) => sql === "BEGIN")).toHaveLength(1);
  });
});

describe("a provider refresh while an ingestion unit is stopped", () => {
  const observedUnits = (harness: ReturnType<typeof refreshHarness>) =>
    new Set(harness.store.observations().map(({ unitKey }) => unitKey));

  it.each(["mtgjson", "lorcanajson", "lorcast"])(
    "refreshes the other units of %s and names the stopped one",
    async (providerKey) => {
      const open = refreshHarness(2, providerKey);
      await expect(open.refresh()).resolves.toMatchObject({ status: "succeeded" });
      const units = [...observedUnits(open)];
      expect(units.length).toBeGreaterThan(1);

      for (const stopped of units) {
        const harness = refreshHarness(2, providerKey, { providerApiEmergencyStopUnits: [stopped] });

        const result = await harness.refresh();

        expect(result).toMatchObject({ status: "failed", observationCount: (units.length - 1) * 2 });
        expect(result.errorMessage).toMatch(new RegExp(`Not refreshed: ${stopped}\\.$`));
        expect(observedUnits(harness)).toEqual(new Set(units.filter((unit) => unit !== stopped)));
        expect(harness.store.runs).toEqual([
          expect.objectContaining({
            status: "failed",
            observationCount: result.observationCount,
            error: result.errorMessage,
          }),
        ]);
      }
    },
  );

  it("writes nothing while the whole provider is stopped", async () => {
    const harness = refreshHarness(2, "lorcast", { providerApiEmergencyStop: ["lorcast"] });

    await expect(harness.refresh()).resolves.toMatchObject({
      status: "failed",
      observationCount: 0,
      errorMessage: expect.stringContaining("Not refreshed: "),
    });
    expect(harness.store.observations()).toEqual([]);
  });
});

function refreshHarness(
  setCount: number,
  providerKey = "scryfall",
  controls: CatalogIntegrationRolloutControlConfig = {},
  profiles: readonly CatalogProviderIntegrationProfileVersionRecord[] = catalogProviderIntegrationProfileVersions.filter(
    (version) => version.providerKey === providerKey,
  ),
) {
  const policy = createCatalogIntegrationRolloutControlPolicy(controls);
  const store = createInMemoryObservationStore();
  const mapped: string[] = [];
  let mappings = 0;
  let failAt: number | "always" | null = null;
  let failure = new Error("mapping refused");
  let askedInTransaction = false;

  const ports: Partial<ProviderScopeDiscoveryPorts> = {
    listProfileVersions: async () => profiles,
    queryIntegrationOptions: async (query) => {
      const boundaries = store.statements.filter(({ sql }) => ["BEGIN", "COMMIT", "ROLLBACK"].includes(sql));
      askedInTransaction ||= boundaries.at(-1)?.sql === "BEGIN";
      policy.assertAllowed({
        capability: "provider-option-query",
        providerKey: query.providerKey,
        unitKey: query.ingestionUnitKey,
      });
      return optionPage(query.providerKey, query.queryKind, setCount);
    },
    providerScopeMappingCommandHandler: async ({ command }) => {
      mappings += 1;
      if (failAt === "always" || mappings === failAt) throw failure;
      if (command.type === "ProposeProviderScopeMapping") mapped.push(String(command.candidate.evidence.externalId));
      return { state: {} as never, version: 1, newEvents: [{} as never], storedEvents: [] };
    },
  };
  Object.assign(store.ports, ports);

  return {
    store,
    refresh: () => store.runtime.runProviderRefreshNow({ providerKey, context: TEST_CONTEXT }),
    failMappingAt(position: number | "always" | null, error = new Error("mapping refused")) {
      mappings = 0;
      failAt = position;
      failure = error;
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
