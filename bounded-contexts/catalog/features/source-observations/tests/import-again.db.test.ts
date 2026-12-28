import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProjectionAwarePool, drainLocalProjectionHandlerSets } from "@chase-sets/bounded-context-runtime";
import { createTestDatabaseSnapshot } from "@chase-sets/bounded-context-runtime/test-support";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createCatalogServices, type CatalogServices } from "../../../support/authoring-support/services";
import { catalogFixtureTransports } from "../api/providers/catalog-fixture-transports";
import { catalogMergeCandidateTargetId } from "../api/promotion/catalog-merge-candidate-application";
import { catalogMergeCandidateStreamId } from "../api/source-observation-stream-identity";
import { usePromotionPictures } from "./promotion-picture-fixture";
import { useSeededCatalogDatabase } from "./seeded-catalog-database";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}

const context = {
  tenantId: "tnt_identity",
  audit: { performedByUserId: "usr_catalog_operator", forAccountId: "acc_identity_system" },
} as EventStoreContext;
const secondSliver = {
  uuid: "13fd9d47-9aa7-5f7c-8f47-second-sliver",
  scryfallId: "0000579f-7b35-4ed3-b44c-db2a538066ff",
};

(databaseBaseUrl ? describe : describe.skip)("importing a settled set again (db)", () => {
  let pool: PgTransactionalPool;
  let services: CatalogServices;
  let store: ReturnType<typeof createPostgresEventStore>;
  let scopeRecordId: string;
  let selection: { mode: "ids"; scopeRecordIds: string[] };
  let asked: string[];
  let withSecondCard: boolean;
  const pictures = usePromotionPictures();

  useSeededCatalogDatabase(
    (prepare) => createTestDatabaseSnapshot(databaseBaseUrl!, "catalog", "catalog_import_again", prepare),
    (fresh) => {
      pool = fresh.pool;
      services = createCatalogServices(createProjectionAwarePool(pool), { catalogAssetStorage: pictures.storage });
      store = createPostgresEventStore({ pool });
    },
  );

  beforeEach(async () => {
    asked = [];
    withSecondCard = false;
    const seeded = await pool.query<{ scope_record_id: string }>(
      "SELECT scope_record_id FROM catalog_scope_records WHERE product_domain = 'magic' AND name = 'Time Spiral'",
    );
    scopeRecordId = seeded.rows[0]!.scope_record_id;
    selection = { mode: "ids", scopeRecordIds: [scopeRecordId] };
    for (const [unitKey, setId] of [
      ["mtgjson:mtg:set:reference-data", "TSP"],
      ["mtgjson:mtg:single-card:reference-data", "TSP"],
      ["scryfall:mtg:single-card:reference-data", "tsp"],
    ] as const) {
      await pool.query(
        `INSERT INTO catalog_provider_scope_mappings
           (mapping_id, scope_record_id, provider_key, unit_key, set_id, set_name, confidence, review_status, policy_version)
         VALUES ($1, $2, $3, $4, $5, 'Time Spiral', 'exact', 'accepted', 'v1')`,
        [`mapping_${unitKey}`, scopeRecordId, unitKey.split(":")[0], unitKey, setId],
      );
    }
    await pictures.serve("#884422");
    const picture = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const { hostname } = new URL(String(input));
      if (hostname === "mtgjson.com") {
        asked.push(hostname);
        const body = await (await catalogFixtureTransports.mtgjson(input)).json();
        const card = { ...body.data.cards[0], finishes: ["nonfoil"] };
        body.data.cards = [
          card,
          ...(withSecondCard
            ? [
                {
                  ...card,
                  uuid: secondSliver.uuid,
                  name: "Second Sliver",
                  number: "158",
                  identifiers: { scryfallId: secondSliver.scryfallId },
                },
              ]
            : []),
        ];
        return Response.json(body);
      }
      if (hostname === "api.scryfall.com") {
        asked.push(hostname);
        const body = await (await catalogFixtureTransports.scryfall(input)).json();
        const card = { ...body.data[0], finishes: ["nonfoil"] };
        body.data = [
          card,
          ...(withSecondCard
            ? [
                {
                  ...card,
                  id: secondSliver.scryfallId,
                  oracle_id: "44623693-51d6-49ad-8cd7-140505caf030",
                  name: "Second Sliver",
                  collector_number: "158",
                  tcgplayer_id: 14241,
                },
              ]
            : []),
        ];
        return Response.json(body);
      }
      return picture(input);
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  const project = () => drainLocalProjectionHandlerSets("catalog", pool, services.projectors);

  async function work<T extends { status: string }>(read: () => Promise<T | null>, turn: () => Promise<unknown>) {
    let latest: T | null = null;
    await expect
      .poll(
        async () => {
          latest = await read();
          if (latest && !["queued", "running"].includes(latest.status)) return latest.status;
          await turn();
          await project();
          return latest?.status;
        },
        { interval: 100, timeout: 30_000 },
      )
      .toBe("completed");
    return latest! as T;
  }

  const preview = (input: { importAgain?: boolean; maxScopesPerTurn?: number } = {}) =>
    services.scopeSyncBatches.preview({ ...request(input), context });
  const request = ({ importAgain, maxScopesPerTurn = 1 }: { importAgain?: boolean; maxScopesPerTurn?: number }) => ({
    selection,
    budget: { maxScopesPerTurn },
    importAgain,
  });

  async function sync(input: { importAgain?: boolean; maxScopesPerTurn?: number } = {}) {
    asked.length = 0;
    const { planFingerprint, blockers } = await preview(input);
    expect(blockers).toEqual([]);
    const { batchId } = await services.scopeSyncBatches.confirm({ ...request(input), planFingerprint, context });
    return work(
      () => services.scopeSyncBatches.get({ batchId, context }),
      () =>
        services.sourceObservations.processNextIntegrationJob({
          claimOwnerId: "import-again-worker",
          // A batch unit whose providers are still importing is looked at again when its claim runs out.
          claimTtlMs: 1_000,
        }),
    );
  }

  async function promoteAll() {
    const { jobId } = await services.sourceObservations.enqueueCatalogMergeCandidateBulkJob({
      kind: "merge-candidate-promote",
      scopeRecordId,
      context,
    });
    return work(
      () => services.sourceObservations.getCatalogMergeCandidateBulkJob(jobId, context),
      () =>
        services.sourceObservations.processNextBulkReviewJob({
          claimOwnerId: "import-again-promoter",
          claimTtlMs: 30_000,
        }),
    );
  }

  const candidates = async () =>
    (
      await pool.query<{ candidate_id: string; status: string; name: string }>(
        `SELECT candidate_id, status, proposed_catalog_item_facts_json->>'name' AS name
           FROM catalog_merge_candidates WHERE scope_record_id = $1 ORDER BY name`,
        [scopeRecordId],
      )
    ).rows;
  const itemsCreated = async () =>
    (
      await pool.query<{ stream_id: string }>(
        "SELECT stream_id FROM event_store_events WHERE event_type = 'catalog.catalog-item.created' ORDER BY stream_id",
      )
    ).rows.map((row) => row.stream_id);
  const history = (streamId: string) => readCompleteStream(store, { streamId });

  it("asks the providers again only when chosen, and leaves the Items it already made as they are", async () => {
    expect(await preview()).toMatchObject({ status: "ready", alreadyImportedScopes: 0 });
    const seeded = await itemsCreated();

    const first = await sync();
    expect([...new Set(asked)].sort()).toEqual(["api.scryfall.com", "mtgjson.com"]);
    expect(first.units).toMatchObject([{ providerUnitCount: 3, skippedProviderUnitCount: 0 }]);
    // The card, and the set itself, which a bulk promotion of cards leaves alone.
    expect(await candidates()).toMatchObject([
      { name: "Fury Sliver", status: "ready" },
      { name: "Time Spiral", status: "ready" },
    ]);
    const [promoted] = await candidates();
    expect((await promoteAll()).result).toMatchObject({
      requested: 2,
      promoted: 1,
      skippedNotEligible: 1,
      failed: 0,
    });
    const decided = await candidates();
    expect(decided.map((candidate) => candidate.status)).toEqual(["promoted", "ready"]);
    const itemStream = `catalog.item-${catalogMergeCandidateTargetId(promoted!.candidate_id)}`;
    const created = await itemsCreated();
    expect(created).toEqual([...seeded, itemStream].sort());
    const itemHistory = await history(itemStream);
    const candidateHistory = await history(catalogMergeCandidateStreamId(promoted!.candidate_id));

    // Unchosen, the same request is answered by the settled batch, and another plan skips the set and says so.
    expect(await preview()).toMatchObject({ alreadyImportedScopes: 1 });
    expect(await sync()).toMatchObject({ batchId: first.batchId });
    expect(asked).toEqual([]);
    const skipped = await sync({ maxScopesPerTurn: 2 });
    expect(asked).toEqual([]);
    expect(skipped.batchId).not.toBe(first.batchId);
    expect(skipped.units).toMatchObject([{ state: "completed", providerUnitCount: 3, skippedProviderUnitCount: 3 }]);

    // Chosen, both providers are asked. The same data changes nothing.
    expect(await preview({ importAgain: true })).toMatchObject({ importAgain: true, alreadyImportedScopes: 1 });
    const again = await sync({ importAgain: true });
    expect([...new Set(asked)].sort()).toEqual(["api.scryfall.com", "mtgjson.com"]);
    expect(again.units).toMatchObject([{ providerUnitCount: 3, skippedProviderUnitCount: 0 }]);
    expect(await candidates()).toEqual(decided);
    expect(await itemsCreated()).toEqual(created);
    expect(await history(itemStream)).toEqual(itemHistory);
    expect(await history(catalogMergeCandidateStreamId(promoted!.candidate_id))).toEqual(candidateHistory);

    // A card the providers list by then gets a candidate of its own, because the import runs in a batch.
    withSecondCard = true;
    const third = await sync({ importAgain: true });
    expect(third.batchId).not.toBe(again.batchId);
    expect(await candidates()).toMatchObject([
      { candidate_id: promoted!.candidate_id, status: "promoted" },
      { name: "Second Sliver", status: "ready" },
      { name: "Time Spiral", status: "ready" },
    ]);
    expect(await itemsCreated()).toEqual(created);
    expect(await history(itemStream)).toEqual(itemHistory);

    // The new import settles the set again.
    await sync({ maxScopesPerTurn: 3 });
    expect(asked).toEqual([]);
  }, 120_000);

  it("answers a repeated confirm with the batch that is under way", async () => {
    await sync();
    const input = request({ importAgain: true });
    const { planFingerprint } = await preview({ importAgain: true });
    const confirm = () => services.scopeSyncBatches.confirm({ ...input, planFingerprint, context });
    const batch = await confirm();
    expect((await confirm()).batchId).toBe(batch.batchId);
  }, 60_000);

  it("starts a run of its own on one set, also while an ordinary run that skips is under way", async () => {
    await sync();
    const start = (importAgainSince?: string) =>
      services.sourceObservations.enqueueCatalogSyncRun({
        scope: {
          scopeVersion: "catalog-sync-scope-v2",
          productDomain: "magic",
          productForm: null,
          languageCode: null,
          reference: { kind: "set", scopeRecordId },
          providerParticipation: null,
        },
        context,
        importAgainSince,
      });
    const links = (run: Awaited<ReturnType<typeof start>>) => run.childJobs.map((child) => child.syncRunLinkState);
    // The first run without the choice settles every unit a run selects by itself.
    const settling = await start();
    await work(
      () => services.sourceObservations.getCatalogSyncRun({ syncRunId: settling.syncRunId, context }),
      () =>
        services.sourceObservations.processNextIntegrationJob({
          claimOwnerId: "import-again-worker",
          claimTtlMs: 1_000,
        }),
    );

    expect(new Set(links(await start()))).toEqual(new Set(["reused-settled-child-job"]));

    // An ordinary run that skips two units and still has one to import.
    await pool.query(
      "UPDATE catalog_scope_sync_state SET state = 'stale' WHERE scope_record_id = $1 AND unit_key = $2",
      [scopeRecordId, "mtgjson:mtg:set:reference-data"],
    );
    const ordinary = await start();
    expect(links(ordinary).filter((link) => link === "reused-settled-child-job")).toHaveLength(2);
    const again = await start(new Date().toISOString());
    expect(again.syncRunId).not.toBe(ordinary.syncRunId);
    expect(links(again)).not.toContain("reused-settled-child-job");
  }, 60_000);
});
