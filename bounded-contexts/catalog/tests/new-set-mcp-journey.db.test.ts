import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { eventSubscriptionSchemaSql } from "@chase-sets/bounded-context-runtime";
import { createPostgresEventStore, createPostgresProjectionStore } from "@chase-sets/event-core-postgres";
import { toTransportEvent } from "@chase-sets/event-core";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { ResolvedActor } from "@chase-sets/auth-context";
import { module as catalogModule } from "../index";
import { createCatalogServices } from "../support/authoring-support";
import { createProviderScopeDiscoveryRuntime } from "../features/provider-scope-discovery/api/runtime";
import { createProviderScopeDiscoveryMcpHandlers } from "../features/provider-scope-discovery/api/mcp";
import { createProviderScopeMappingMcpHandlers } from "../features/provider-scope-mapping/api/mcp";
import { createReferenceDataMcpHandlers } from "../features/reference-data/api/mcp";
import { createScopeRegistryMcpHandlers } from "../features/scope-registry/api/mcp";
import { createScopeSyncBatchMcpHandlers } from "../features/scope-sync-batches/api/mcp";
import { createSourceObservationsMcpHandlers } from "../features/source-observations/api/mcp";
import { catalogFixtureTransports } from "../features/source-observations/api/providers/catalog-fixture-transports";
import { catalogProviderIntegrationProfileVersions } from "../features/source-observations/api/providers/registry";
import { catalogProviderProfileVersionIngestionUnitKey } from "../features/source-observations/api/provider-integration-profiles";
import { catalogMergeCandidateStreamId } from "../features/source-observations/api/source-observation-stream-identity";
import {
  decideCatalogMergeCandidate,
  evolveCatalogMergeCandidate,
  initialCatalogMergeCandidateState,
  type CatalogMergeCandidateCommand,
  type CatalogMergeCandidateEvent,
  type CatalogMergeCandidateReviewSnapshot,
} from "../features/source-observations/domain/catalog-merge-candidate";

const actor = {
  sessionId: "sess_new_set",
  tenantId: "tenant_new_set",
  userId: "user_new_set",
  accountId: "account_new_set",
  membershipId: "membership_new_set",
  roleKey: "platform-admin",
  permissions: ["catalog.view", "catalog.manage"],
} satisfies ResolvedActor;

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl) throw new Error("TEST_DATABASE_URL is required for the new-set MCP journey.");

const context = {
  tenantId: actor.tenantId,
  audit: { performedByUserId: actor.userId, forAccountId: actor.accountId },
} as EventStoreContext;
const MTGJSON_SET_UNIT = "mtgjson:mtg:set:reference-data";
const mtgjsonSetProfile = catalogProviderIntegrationProfileVersions.find(
  (version) => version.providerKey === "mtgjson" && version.profileKey === "mtg-set-reference-data",
);
if (!mtgjsonSetProfile) throw new Error(`Missing profile for ${MTGJSON_SET_UNIT}.`);

describe("new set over MCP journey", () => {
  let pool: PgTransactionalPool;
  let projectEvents: () => Promise<void>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl, ["catalog"], "catalog_new_set_mcp_journey");
    await ensureMultiContextTestDatabases(databaseBaseUrl, urls);
    pool = createMultiContextTestPools(urls).catalog;
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas({ catalog: pool });
    await pool.query(eventSubscriptionSchemaSql);
    await pool.query(catalogModule.schemaSql);
    const eventStore = createPostgresEventStore({ pool });
    const services = createCatalogServices(pool);
    // The journey proves one new set unit. Seed only that active profile so the
    // planner's default primary-unit participation cannot add unrelated units.
    await services.providerIntegrationProfiles.seedProfileVersions([mtgjsonSetProfile]);

    await pool.query(
      `INSERT INTO catalog_scope_records
         (scope_record_id, product_domain, scope_kind, reference_type_key, reference_record_id,
          reference_record_key, name, lifecycle_status)
       VALUES ('ref_magic_product_line', 'magic', 'product-line', 'product-line',
               'ref_magic_product_line', 'magic-the-gathering', 'Magic: The Gathering', 'active')`,
    );

    projectEvents = async () => {
      const events = await eventStore.readAll({ tenantId: context.tenantId, limit: 500 });
      for (const event of events) {
        for (const projector of services.projectors) {
          const handler = projector.handlers[event.eventType];
          if (handler) {
            await handler(toTransportEvent(event));
          }
        }
      }
    };
  });

  afterAll(async () => {
    await closeMultiContextTestPools({ catalog: pool });
  });

  it("refreshes, canonicalizes, maps, previews, confirms, and completes a new set unit", async () => {
    const eventStore = createPostgresEventStore({ pool });
    const services = createCatalogServices(pool);
    const discovery = createProviderScopeDiscoveryRuntime(
      { db: pool, eventStore, checkpointStore: createPostgresProjectionStore({ db: pool }) },
      {
        listProfileVersions: () => services.providerIntegrationProfiles.listProfileVersions(),
        queryIntegrationOptions: async ({ providerKey, queryKind, profileKey, ingestionUnitKey }) => ({
          items:
            queryKind === "sets"
              ? [
                  {
                    providerKey,
                    queryKind,
                    value: "TSP",
                    label: "Time Spiral",
                    description: null,
                    parentValue: null,
                    imageUrl: null,
                    aliases: [],
                    metadata: { releaseDate: "2006-10-06" },
                  },
                ]
              : [],
          total: queryKind === "sets" ? 1 : 0,
          count: queryKind === "sets" ? 1 : 0,
          page: { cursor: null, nextCursor: null, limit: 50, hasMore: false },
          cache: {
            status: "bypass",
            source: "live",
            cacheKey: `${providerKey}:${profileKey ?? ""}:${ingestionUnitKey ?? ""}:${queryKind}`,
            fetchedAt: null,
            expiresAt: null,
            staleUntil: null,
            cacheOnly: false,
            forceRefresh: false,
            degraded: false,
            diagnostics: [],
          },
        }),
        providerScopeMappingCommandHandler: services.providerScopeMappings.commandHandler,
        referenceRecordCommandHandler: services.referenceData.referenceRecordCommandHandler,
        readTcgdexSetFacts: async () => {
          throw new Error("unexpected TCGdex set read");
        },
      },
    );
    const discoveryHandlers = createProviderScopeDiscoveryMcpHandlers(discovery).toolHandlers;
    const references = createReferenceDataMcpHandlers(services.referenceData).toolHandlers;
    const registry = createScopeRegistryMcpHandlers(services.scopeRegistry).toolHandlers;
    const mappings = createProviderScopeMappingMcpHandlers(services.providerScopeMappings).toolHandlers;
    const batches = createScopeSyncBatchMcpHandlers(services.scopeSyncBatches).toolHandlers;
    const observations = createSourceObservationsMcpHandlers(services.sourceObservations).toolHandlers;
    const invoke = <T = Record<string, unknown>>(
      handler: ((input: never) => unknown) | undefined,
      args: Record<string, unknown>,
    ) => handler!({ actor, arguments: args } as never) as Promise<T>;

    const originalFetch = globalThis.fetch;
    globalThis.fetch = catalogFixtureTransports.mtgjson;
    try {
      const refresh = await invoke(discoveryHandlers["catalog.run-provider-refresh"], { providerKey: "mtgjson" });
      expect(refresh).toMatchObject({ providerKey: "mtgjson", status: "succeeded", newObservationCount: 1 });
      expect(
        (
          await invoke(discoveryHandlers["catalog.list-scope-observations"], {
            providerKey: "mtgjson",
            unitKey: MTGJSON_SET_UNIT,
          })
        ).items,
      ).toHaveLength(1);
      expect(
        (await invoke(discoveryHandlers["catalog.list-scope-record-proposals"], { productDomain: "magic" })).items,
      ).toHaveLength(1);

      await invoke(references["catalog.create-reference-record"], {
        referenceRecordId: "ref_time_spiral",
        typeKey: "set",
        key: "time-spiral",
        name: { defaultLocale: "en", values: { en: "Time Spiral" } },
        attributes: {
          "product-domain": "magic",
          "release-date": "2006-10-06",
          "official-set-code": "TSP",
          "language-editions": ["en"],
        },
        relationships: [{ relationshipType: "part-of", referenceId: "ref_magic_product_line" }],
      });
      await projectEvents();
      await invoke(references["catalog.publish-reference-record"], { referenceRecordId: "ref_time_spiral" });
      await projectEvents();

      const scopeRecord = await invoke(registry["catalog.get-scope-record"], { scopeRecordId: "ref_time_spiral" });
      expect(scopeRecord).toMatchObject({ scopeRecordId: "ref_time_spiral", lifecycleStatus: "active" });

      const proposed = await invoke(mappings["catalog.propose-scope-mapping"], {
        scopeRecordId: "ref_time_spiral",
        providerKey: "mtgjson",
        unitKey: MTGJSON_SET_UNIT,
        coordinates: { setId: "TSP", setName: "Time Spiral" },
      });
      await projectEvents();
      await invoke(mappings["catalog.review-scope-mappings"], {
        intent: "accept",
        mappingIds: [proposed.mappingId],
      });
      await projectEvents();

      const preview = await invoke(batches["catalog.preview-scope-sync-batch"], {
        selection: { mode: "ids", scopeRecordIds: ["ref_time_spiral"] },
      });
      expect(preview).toMatchObject({ status: "ready", counts: { scopes: 1, providerUnits: 1 } });

      const confirmed = await invoke(batches["catalog.confirm-scope-sync-batch"], {
        selection: { mode: "ids", scopeRecordIds: ["ref_time_spiral"] },
        planFingerprint: preview.planFingerprint,
      });
      expect(confirmed).toMatchObject({ status: "queued", units: [expect.objectContaining({ state: "queued" })] });

      for (let turn = 0; turn < 3; turn += 1) {
        await services.sourceObservations.processNextIntegrationJob({
          claimOwnerId: "journey-worker",
          claimTtlMs: 120_000,
        });
        await projectEvents();
        const current = await invoke(batches["catalog.get-scope-sync-batch"], { batchId: confirmed.batchId });
        if ((current.units as readonly { state: string }[])[0]?.state === "completed") break;
      }

      const settled = await invoke(batches["catalog.get-scope-sync-batch"], { batchId: confirmed.batchId });
      expect(settled).toMatchObject({ units: [expect.objectContaining({ state: "completed" })] });
      const sourceRows = await invoke<{ items: readonly Record<string, unknown>[] }>(
        observations["catalog.list-source-observations"],
        {
          provider: "mtgjson",
          setId: "Time Spiral",
        },
      );
      expect(sourceRows.items.length).toBeGreaterThan(0);
      expect(sourceRows.items[0]).toEqual(expect.objectContaining({ syncRunId: expect.any(String) }));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("asks a settled set's free providers again while it holds a blocked candidate", async () => {
    const eventStore = createPostgresEventStore({ pool });
    const services = createCatalogServices(pool);
    const scopeRecordId = "ref_time_spiral";
    const cardUnits = ["mtgjson", "scryfall"].map((providerKey) => `${providerKey}:mtg:single-card:reference-data`);
    const cardProfiles = catalogProviderIntegrationProfileVersions.filter((version) =>
      cardUnits.includes(catalogProviderProfileVersionIngestionUnitKey(version)),
    );
    expect(cardProfiles).toHaveLength(2);
    await services.providerIntegrationProfiles.seedProfileVersions(cardProfiles);
    await pool.query(
      `INSERT INTO catalog_scope_records
         (scope_record_id, product_domain, scope_kind, reference_type_key, reference_record_id,
          reference_record_key, name, lifecycle_status)
       VALUES ($1, 'magic', 'set', 'set', $1, 'time-spiral', 'Time Spiral', 'active')`,
      [scopeRecordId],
    );
    for (const [providerKey, setId] of [
      ["mtgjson", "TSP"],
      ["scryfall", "tsp"],
    ]) {
      await pool.query(
        `INSERT INTO catalog_provider_scope_mappings
           (mapping_id, scope_record_id, provider_key, unit_key, set_id, set_name, confidence, review_status, policy_version)
         VALUES ($1, $2, $3, $4, $5, 'Time Spiral', 'exact', 'accepted', 'v1')`,
        [`mapping_${providerKey}`, scopeRecordId, providerKey, `${providerKey}:mtg:single-card:reference-data`, setId],
      );
    }

    async function sync() {
      const input = { selection: { mode: "ids" as const, scopeRecordIds: [scopeRecordId] }, context };
      const plan = await services.scopeSyncBatches.preview(input);
      expect(plan).toMatchObject({ status: "ready", counts: { scopes: 1, providerUnits: 2 } });
      const { batchId } = await services.scopeSyncBatches.confirm({ ...input, planFingerprint: plan.planFingerprint });
      await expect
        .poll(
          async () => {
            const batch = await services.scopeSyncBatches.get({ batchId, context });
            if (batch?.status === "completed") return batch.status;
            await services.sourceObservations.processNextIntegrationJob({
              claimOwnerId: "recheck-worker",
              // A batch unit whose providers are still importing is looked at again when its claim runs out.
              claimTtlMs: 1_000,
            });
            await projectEvents();
            return batch?.status;
          },
          { interval: 100, timeout: 20_000 },
        )
        .toBe("completed");
      return batchId;
    }
    const candidates = async () =>
      (
        await pool.query<{ candidate_id: string; status: string; name: string; release_date: string }>(
          `SELECT candidate_id, status, proposed_catalog_item_facts_json->>'name' AS name,
                  proposed_catalog_item_facts_json->>'releaseDate' AS release_date
             FROM catalog_merge_candidates WHERE scope_record_id = $1 ORDER BY name`,
          [scopeRecordId],
        )
      ).rows;
    const history = (candidateId: string) =>
      eventStore.readStream({ streamId: catalogMergeCandidateStreamId(candidateId) });
    async function decide(
      candidateId: string,
      command: (snapshot: CatalogMergeCandidateReviewSnapshot) => CatalogMergeCandidateCommand,
    ) {
      const stored = await history(candidateId);
      const state = stored.reduce(
        (current, event) =>
          evolveCatalogMergeCandidate(current, {
            type: event.eventType,
            data: event.payload,
          } as CatalogMergeCandidateEvent),
        initialCatalogMergeCandidateState,
      );
      await eventStore.appendToStream({
        streamId: catalogMergeCandidateStreamId(candidateId),
        expectedVersion: stored.length,
        context,
        events: decideCatalogMergeCandidate(state, command(state.snapshot!)).map((event) => ({
          eventType: event.type,
          payload: event.data,
        })),
      });
      await projectEvents();
    }

    const originalFetch = globalThis.fetch;
    const asked: string[] = [];
    // Scryfall dates the first card later than its set; the second card came out with the set.
    globalThis.fetch = async (input) => {
      const { hostname } = new URL(String(input));
      asked.push(hostname);
      if (hostname === "mtgjson.com") {
        const body = await (await catalogFixtureTransports.mtgjson(input)).json();
        const card = { ...body.data.cards[0], finishes: ["nonfoil"] };
        body.data.cards = [
          card,
          {
            ...card,
            uuid: "13fd9d47-9aa7-5f7c-8f47-second-sliver",
            name: "Second Sliver",
            number: "158",
            identifiers: { scryfallId: "0000579f-7b35-4ed3-b44c-db2a538066ff" },
          },
        ];
        return Response.json(body);
      }
      const body = await (await catalogFixtureTransports.scryfall(input)).json();
      const card = { ...body.data[0], finishes: ["nonfoil"] };
      body.data = [
        { ...card, released_at: "2006-12-01" },
        {
          ...card,
          id: "0000579f-7b35-4ed3-b44c-db2a538066ff",
          oracle_id: "44623693-51d6-49ad-8cd7-140505caf030",
          name: "Second Sliver",
          collector_number: "158",
          tcgplayer_id: 14241,
        },
      ];
      return Response.json(body);
    };
    try {
      const firstBatch = await sync();
      expect(await candidates()).toMatchObject([
        { name: "Fury Sliver", status: "ready", release_date: "2006-12-01" },
        { name: "Second Sliver", status: "ready" },
      ]);
      const [held, promoted] = await candidates();
      asked.length = 0;

      // Nothing is held, so the settled batch still answers.
      expect(await sync()).toBe(firstBatch);
      expect(asked).toEqual([]);

      await decide(promoted!.candidate_id, () => ({
        type: "PromoteCatalogMergeCandidate",
        reason: "Reviewed",
        promotedAt: new Date().toISOString(),
        actor: { userId: actor.userId, accountId: actor.accountId },
      }));
      // The snapshot an earlier release stored, when any two different dates were a conflict.
      await decide(held!.candidate_id, (snapshot) => ({
        type: "RefreshCatalogMergeCandidate",
        refreshedAt: new Date().toISOString(),
        snapshot: {
          ...snapshot,
          proposedCatalogItemFacts: { ...snapshot.proposedCatalogItemFacts, releaseDate: "2006-10-06" },
          conflicts: [
            {
              code: "releaseDate-mismatch",
              severity: "blocking",
              message: "Observations disagree on releaseDate.",
              fieldPath: "catalogItem.releaseDate",
              observationIds: snapshot.membership.map((member) => member.observationId),
              existingValue: ["2006-12-01"],
              proposedValue: "2006-10-06",
            },
          ],
        },
      }));
      expect(await candidates()).toMatchObject([
        { name: "Fury Sliver", status: "has-conflicts", release_date: "2006-10-06" },
        { name: "Second Sliver", status: "promoted" },
      ]);
      const promotedHistory = await history(promoted!.candidate_id);

      const secondBatch = await sync();

      expect(secondBatch).not.toBe(firstBatch);
      expect([...new Set(asked)].sort()).toEqual(["api.scryfall.com", "mtgjson.com"]);
      expect(await candidates()).toMatchObject([
        { candidate_id: held!.candidate_id, status: "ready", release_date: "2006-12-01" },
        { candidate_id: promoted!.candidate_id, status: "promoted" },
      ]);
      expect(await history(promoted!.candidate_id)).toEqual(promotedHistory);

      // The set holds nothing any more, so it is settled again.
      asked.length = 0;
      expect(await sync()).toBe(secondBatch);
      expect(asked).toEqual([]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }, 60_000);
});
