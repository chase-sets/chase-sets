import { createHash } from "node:crypto";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import { expect, it } from "vitest";
import { proposeProviderScopeMapping } from "../../provider-scope-mapping/api/route";
import { CATALOG_PROVIDER_SCOPE_MAPPING_STREAM_PREFIX } from "../../provider-scope-mapping/domain/domain";
import { buildProviderScopeMappingProjectionHandlers } from "../../provider-scope-mapping/read-model/projection";
import { linkTcgplayerCardProducts } from "../../source-observations/api/extension-tcgplayer-card-products";
import { operatorSessionPublicRoutes } from "../api/route";
import { operatorOrigins } from "../domain/extension/protocol";
import { sealedPartHeader } from "../domain/extension/sealed-products/answer-contract";
import { setNameRequestHeader } from "../domain/extension/set-names/request";
import { describeDb, useOperatorSessionDatabase } from "./db-fixture";
import { composeSealedProducts } from "./sealed-product-db-fixture";
import { sealedPost, sealedRoutePath } from "./sealed-product-observation-fixture";
import {
  grantBearer,
  observedAt,
  routePath,
  setNameEntry,
  setNamePost,
  testContext,
} from "./set-name-observation-fixture";

const unitKey = "tcgplayer:one-piece:single-card:source-observation-import";
const scopeId = "scope-card-request";
const set = { productLineId: 68, setId: 3188, setName: "Romance Dawn" };
const origin = operatorOrigins.staging;
const cards = (...products: { productId: number; productName: string; number?: string }[]) =>
  JSON.stringify({ contractVersion: 1, kind: "card-products", observedAt, ...set, products });

describeDb("a set's TCGplayer card request", () => {
  const db = useOperatorSessionDatabase("card_request");

  it("links the product id of each exact printing, names the rest, and can be asked again", async () => {
    const pool = db();
    const { services, store } = await composeSealedProducts(pool);
    // The cards' own source is not mapped here, so it must not hold the sync up.
    await pool.query(
      "UPDATE catalog_provider_integration_profile_versions SET active = false, lifecycle = 'deprecated' WHERE provider_key = 'scrydex'",
    );
    const app = operatorSessionPublicRoutes(services.operatorSession);
    const headers = { Authorization: `Bearer ${grantBearer}`, "Content-Type": "application/json" };
    await pool.query(
      `INSERT INTO catalog_scope_records (scope_record_id, product_domain, scope_kind, reference_type_key,
        reference_record_id, reference_record_key, name, lifecycle_status)
        VALUES ($1, 'one-piece', 'set', 'set', $1, $1, 'Romance Dawn', 'active')`,
      [scopeId],
    );
    const map = (setName: string) =>
      proposeProviderScopeMapping(
        services.providerScopeMappings,
        {
          scopeRecordId: scopeId,
          providerKey: "tcgplayer",
          unitKey,
          // As the admin's form for a mapping sends it: without the product line.
          coordinates: { setName },
          autoAccept: true,
        },
        testContext,
      );
    // The accepted name is an old one, which the operator then corrects.
    expect(await map("Romance Dawn Pre-Release")).toMatchObject({ changed: true, replaced: false });
    const { mappingId, ...corrected } = await map(set.setName);
    expect(corrected).toEqual({
      reviewStatus: "accepted",
      version: 4,
      changed: true,
      replaced: true,
      itemsWithProductId: 0,
    });
    expect(await map(set.setName)).toMatchObject({ changed: false, replaced: false, version: 4 });
    const handlers = buildProviderScopeMappingProjectionHandlers(pool);
    for (const event of await store.readStream({
      streamId: `${CATALOG_PROVIDER_SCOPE_MAPPING_STREAM_PREFIX}${mappingId}`,
    }))
      await handlers[event.eventType]!(toTransportEvent(event));
    const names = await app.request(origin + routePath, {
      method: "POST",
      headers,
      body: JSON.stringify(setNamePost(68, [setNameEntry(68, set.setId, { name: set.setName })])),
    });
    expect(names.status).toBe(200);

    async function promoted(
      itemId: string,
      name: string,
      number: string,
      variantKey: string | null,
      status = "active",
    ) {
      await services.items.commandHandler({
        streamId: `catalog.item-${itemId}`,
        command: {
          type: "CreateCatalogItem",
          itemId: itemId as never,
          title: { defaultLocale: "en", values: { en: name } } as never,
        },
        context: testContext,
      });
      await pool.query("INSERT INTO catalog_items (catalog_item_id, title, status) VALUES ($1, $2, $3)", [
        itemId,
        name,
        status,
      ]);
      await pool.query(
        `INSERT INTO catalog_merge_candidates (candidate_id, scope_record_id, identity_fingerprint, status,
          identity_json, proposed_catalog_item_facts_json, promotion_intent, applied_catalog_item_id)
         VALUES ($1, $2, $1, 'promoted', $3, $4, 'create-catalog-item', $5)`,
        [
          `cand_${itemId}`,
          scopeId,
          JSON.stringify({
            productForm: "one-piece-card-print",
            languageCode: "en",
            collectorNumber: number,
            variantKey,
          }),
          JSON.stringify({ name }),
          itemId,
        ],
      );
    }
    await promoted("itm_zoro", "Roronoa Zoro", "OP01-025", null);
    await promoted("itm_zoro_alt", "Roronoa Zoro", "OP01-025", "altArt", "draft");
    await promoted("itm_yamato", "Yamato", "OP01-121", null, "archived");
    // Archived on its stream, which the read model has not reached yet.
    await promoted("itm_nami", "Nami", "OP01-016", null);
    await services.items.commandHandler({
      streamId: "catalog.item-itm_nami",
      command: { type: "RemoveDraftCatalogItem" },
      context: testContext,
    });

    await pool.query(
      `INSERT INTO catalog_external_catalog_item_references (provider_key, external_key, catalog_item_id)
       VALUES ('tcgplayer', 'product:1', 'itm_zoro'), ('tcgplayer', 'product:1:foil', 'itm_zoro'),
              ('cardmarket', 'product:2', 'itm_zoro_alt')`,
    );
    expect(await services.providerScopeMappings.countItemsWithProductId(scopeId, "tcgplayer")).toBe(1);
    await pool.query("DELETE FROM catalog_external_catalog_item_references");

    const linked = async () =>
      (
        await pool.query(
          `SELECT stream_id, payload->>'externalKey' AS key FROM event_store_events
            WHERE event_type = 'catalog.catalog-item.external-catalog-item-reference-linked' ORDER BY global_position`,
        )
      ).rows;
    async function startBatch() {
      const batchInput = {
        context: testContext,
        selection: { mode: "ids" as const, scopeRecordIds: [scopeId] },
        budget: { maxScopesPerTurn: 1 },
      };
      const plan = await services.scopeSyncBatches.preview(batchInput);
      expect(plan).toMatchObject({ status: "ready", providerUnitTotals: { tcgplayer: 1 } });
      const { batchId } = await services.scopeSyncBatches.confirm({
        ...batchInput,
        planFingerprint: plan.planFingerprint,
      });
      return async () => (await services.scopeSyncBatches.get({ batchId, context: testContext }))?.status;
    }
    // A set's own page names it as an expansion, whichever of the two its record is.
    async function startFromPage() {
      const run = await services.sourceObservations.enqueueCatalogSyncRun({
        scope: {
          scopeVersion: "catalog-sync-scope-v2",
          productDomain: "one-piece",
          languageCode: "en",
          reference: { kind: "expansion", scopeRecordId: scopeId },
          providerParticipation: { requiredUnitKeys: [], selectedUnitKeys: [unitKey], excludedUnitKeys: [] },
        },
        context: testContext,
      });
      return async () =>
        (
          await pool.query(
            `SELECT status FROM catalog_source_observation_integration_durable_jobs
              WHERE job_kind = 'extension-sealed-products' AND payload->>'syncRunId' = $1`,
            [run.syncRunId],
          )
        ).rows[0]?.status;
    }
    async function ask(products: string, start: () => Promise<() => Promise<unknown>> = startBatch) {
      const status = await start();
      let request: { requestId: string } | null = null;
      await expect
        .poll(
          async () => {
            await services.sourceObservations.processNextIntegrationJob({
              claimOwnerId: "synthetic-card-worker",
              claimTtlMs: 1_000,
            });
            const polled = await app.request(origin + "/observation-requests/current?version=2", { headers });
            request = (await polled.json()).request;
            return request;
          },
          { interval: 250, timeout: 15_000 },
        )
        .toMatchObject({
          kind: "card-products",
          productLineId: 68,
          setNameId: set.setId,
          searchName: set.setName,
        });
      const send = (body: string, partIndex?: number) =>
        app.request(origin + sealedRoutePath, {
          method: "POST",
          body,
          headers: {
            ...headers,
            [setNameRequestHeader]: request!.requestId,
            ...(partIndex === undefined ? {} : { [sealedPartHeader]: String(partIndex) }),
          },
        });
      // Neither another set's cards nor sealed products answer a card request.
      expect((await send(products.replace("3188", "3189"), 0)).status).toBe(409);
      expect((await send(JSON.stringify(sealedPost()), 0)).status).toBe(409);
      expect((await send(products, 0)).status).toBe(200);
      const answer = await send(
        JSON.stringify({
          kind: "complete",
          partDigests: [createHash("sha256").update(products).digest("hex")],
          productCount: JSON.parse(products).products.length,
          verifiedEmpty: false,
        }),
      );
      expect(answer.status).toBe(200);
      // The next sync of an unchanged set meets a completed batch, which must not answer for it.
      await expect
        .poll(
          async () => {
            await services.sourceObservations.processNextIntegrationJob({
              claimOwnerId: "synthetic-card-worker",
              claimTtlMs: 1_000,
            });
            return status();
          },
          { interval: 250, timeout: 15_000 },
        )
        .toBe("completed");
      return answer.json();
    }

    const zoro = { productId: 453505, productName: "Roronoa Zoro (025)", number: "OP01-025" };
    const alt = { productId: 453506, productName: "Roronoa Zoro (025) (Parallel)", number: "OP01-025" };
    const yamato = { productId: 453601, productName: "Yamato (121)", number: "OP01-121" };
    const nami = { productId: 453701, productName: "Nami (016)", number: "OP01-016" };
    const first = await ask(cards(zoro, alt, yamato, nami));
    expect(first).toMatchObject({ kind: "complete", recorded: 2, unchanged: 0, candidateCount: 0 });
    const unlinked = [
      { productId: 453601, code: "catalog-item-missing", label: "OP01-121 / Yamato (121)" },
      { productId: 453701, code: "catalog-item-refused", label: "OP01-016 / Nami (016)" },
    ];
    expect(first.exclusions).toEqual(unlinked);
    const links = [
      { stream_id: "catalog.item-itm_zoro", key: "product:453505" },
      { stream_id: "catalog.item-itm_zoro_alt", key: "product:453506" },
    ];
    expect(await linked()).toEqual(links);
    const { rows: results } = await pool.query(
      "SELECT status, result->'outcomes' AS outcomes FROM catalog_source_observation_integration_durable_jobs WHERE job_kind = 'extension-sealed-products'",
    );
    expect(results).toEqual([
      { status: "completed", outcomes: [expect.objectContaining({ observed: 4, unlinkedProducts: unlinked })] },
    ]);
    // It adds an id to Items that exist: no observation, candidate or Item comes from it.
    const { rows: others } = await pool.query(
      "SELECT event_type FROM event_store_events WHERE event_type IN ('catalog.source-observation.recorded', 'catalog.merge-candidate.created')",
    );
    expect(others).toEqual([]);

    expect(await ask(cards(zoro, alt))).toMatchObject({ recorded: 0, unchanged: 2, exclusions: [] });
    expect(await ask(cards(zoro), startFromPage)).toMatchObject({ recorded: 0, unchanged: 1, exclusions: [] });
    expect(await linked()).toEqual(links);
  });

  it("asks for a set's sealed products and its cards in one sync, and ends only once both are answered", async () => {
    const pool = db();
    const units = {
      sealed: "tcgplayer:pokemon:sealed-product:source-observation-import",
      cards: "tcgplayer:pokemon:single-card:source-observation-import",
    };
    const { services, store } = await composeSealedProducts(pool);
    await pool.query(
      "UPDATE catalog_provider_integration_profile_versions SET active = false, lifecycle = 'deprecated' WHERE provider_key <> 'tcgplayer'",
    );
    const app = operatorSessionPublicRoutes(services.operatorSession);
    const headers = { Authorization: `Bearer ${grantBearer}`, "Content-Type": "application/json" };
    await pool.query(
      `INSERT INTO catalog_scope_records (scope_record_id, product_domain, scope_kind, reference_type_key,
        reference_record_id, reference_record_key, name, lifecycle_status)
        VALUES ($1, 'pokemon', 'set', 'set', $1, $1, 'Dragon Frontiers', 'active')`,
      [scopeId],
    );
    const handlers = buildProviderScopeMappingProjectionHandlers(pool);
    for (const mappedUnitKey of [units.sealed, units.cards]) {
      const { mappingId } = await proposeProviderScopeMapping(
        services.providerScopeMappings,
        {
          scopeRecordId: scopeId,
          providerKey: "tcgplayer",
          unitKey: mappedUnitKey,
          coordinates: { productLineId: "3", setName: "Dragon Frontiers" },
          autoAccept: true,
        },
        testContext,
      );
      for (const event of await store.readStream({
        streamId: `${CATALOG_PROVIDER_SCOPE_MAPPING_STREAM_PREFIX}${mappingId}`,
      }))
        await handlers[event.eventType]!(toTransportEvent(event));
    }
    const names = await app.request(origin + routePath, {
      method: "POST",
      headers,
      body: JSON.stringify(setNamePost(3, [setNameEntry(3, 1411, { name: "Dragon Frontiers" })])),
    });
    expect(names.status).toBe(200);

    const start = (dispatchKey: string) =>
      services.sourceObservations.enqueueCatalogSyncRun({
        scope: {
          scopeVersion: "catalog-sync-scope-v2",
          productDomain: "pokemon",
          languageCode: "en",
          reference: { kind: "expansion", scopeRecordId: scopeId },
          providerParticipation: {
            requiredUnitKeys: [],
            selectedUnitKeys: [units.sealed, units.cards],
            excludedUnitKeys: [],
          },
        },
        context: testContext,
        dispatchKey,
      });
    const jobs = async () =>
      (
        await pool.query<{ job_id: string; unit_key: string }>(
          `SELECT job_id, payload->'scope'->>'ingestionUnitKey' AS unit_key
             FROM catalog_source_observation_integration_durable_jobs
            WHERE job_kind = 'extension-sealed-products' ORDER BY unit_key`,
        )
      ).rows;
    const run = await start("one");
    const asked = await jobs();
    expect(asked.map((job) => job.unit_key)).toEqual([units.sealed, units.cards]);
    const ownJobs = asked.map((job) => ({ unitKey: job.unit_key, childJobId: job.job_id }));
    expect(run.childJobs).toMatchObject(ownJobs);

    // A start that stopped before its links were kept goes on with the requests it made.
    const interrupt = () =>
      pool.query(
        "UPDATE catalog_source_observation_integration_durable_jobs SET status = 'queued', result = NULL, completed_at = NULL WHERE job_id = $1",
        [run.syncRunId],
      );
    await interrupt();
    expect(await start("one")).toMatchObject({ syncRunId: run.syncRunId, childJobs: ownJobs });
    // So does one that a release before this one stopped after its first request.
    await pool.query("DELETE FROM catalog_sealed_request_run_links WHERE child_job_id = $1", [asked[1]!.job_id]);
    await interrupt();
    expect(await start("one")).toMatchObject({ syncRunId: run.syncRunId, childJobs: ownJobs });
    expect(await jobs()).toEqual(asked);

    async function answerNext() {
      await services.sourceObservations.processNextIntegrationJob({
        claimOwnerId: "synthetic-card-worker",
        claimTtlMs: 1_000,
      });
      const polled = await app.request(origin + "/observation-requests/current?version=2", { headers });
      const { request } = await polled.json();
      const answer = await app.request(origin + sealedRoutePath, {
        method: "POST",
        body: JSON.stringify({ kind: "complete", partDigests: [], productCount: 0, verifiedEmpty: true }),
        headers: { ...headers, [setNameRequestHeader]: request.requestId },
      });
      expect(answer.status).toBe(200);
      const current = await services.sourceObservations.getCatalogSyncRun({
        syncRunId: run.syncRunId,
        context: testContext,
      });
      return { kind: request.kind, status: current!.status, units: current!.childJobs.map((child) => child.status) };
    }
    expect(await answerNext()).toEqual({
      kind: "sealed-products",
      status: "running",
      units: ["completed", "queued"],
    });
    expect(await answerNext()).toEqual({
      kind: "card-products",
      status: "completed",
      units: ["completed", "completed"],
    });

    // A run kept before each unit had its own request names one job for both.
    await pool.query(
      `UPDATE catalog_source_observation_integration_durable_jobs
          SET result = jsonb_set(result, '{childJobs,1,childJobId}', to_jsonb($2::text)) WHERE job_id = $1`,
      [run.syncRunId, asked[0]!.job_id],
    );
    expect(
      await services.sourceObservations.getCatalogSyncRun({ syncRunId: run.syncRunId, context: testContext }),
    ).toMatchObject({
      status: "partial",
      childJobs: [
        { unitKey: units.sealed, status: "completed" },
        {
          unitKey: units.cards,
          status: "failed",
          job: null,
          errorMessage: "This unit was not asked for. Sync it again.",
        },
      ],
    });
  });

  it("gives every finish of a Pokemon card its key and leaves a card that has one as it is", async () => {
    const pool = db();
    const { services, store } = await composeSealedProducts(pool);
    for (const [itemId, name, number, variantKey] of [
      ["itm_fearow", "Fearow \u03b4", "18", "standard"],
      ["itm_fearow_reverse", "Fearow \u03b4", "18", "reverse-holo"],
      ["itm_mew", "Mew", "7", "holofoil"],
      ["itm_ralts", "Ralts", "60", "standard"],
      ["itm_gulpin", "Gulpin", "46", "reverse-holo"],
      ["itm_natu", "Natu", "22", "standard"],
      ["itm_natu_reverse", "Natu", "22", "reverse-holo"],
      ["itm_xatu", "Xatu", "23", "standard"],
    ] as const) {
      await services.items.commandHandler({
        streamId: `catalog.item-${itemId}`,
        command: {
          type: "CreateCatalogItem",
          itemId: itemId as never,
          title: { defaultLocale: "en", values: { en: name } } as never,
        },
        context: testContext,
      });
      await pool.query("INSERT INTO catalog_items (catalog_item_id, title, status) VALUES ($1, $2, 'active')", [
        itemId,
        name,
      ]);
      await pool.query(
        `INSERT INTO catalog_merge_candidates (candidate_id, scope_record_id, identity_fingerprint, status,
          identity_json, proposed_catalog_item_facts_json, promotion_intent, applied_catalog_item_id)
         VALUES ($1, 'scope-pokemon', $1, 'promoted', $2, $3, 'create-catalog-item', $4)`,
        [
          `cand_${itemId}`,
          JSON.stringify({ productForm: "single", languageCode: "en", collectorNumber: number, variantKey }),
          JSON.stringify({ name }),
          itemId,
        ],
      );
    }
    // Linked on its stream, which the read model has not reached yet.
    await services.items.commandHandler({
      streamId: "catalog.item-itm_ralts",
      command: { type: "LinkExternalCatalogItemReference", providerKey: "tcgplayer", externalKey: "product:9" },
      context: testContext,
    });
    // So are these two, on an Item of no set here. One of them was taken back.
    for (const command of [
      {
        type: "CreateCatalogItem" as const,
        itemId: "itm_outside" as never,
        title: { defaultLocale: "en", values: { en: "Natu" } } as never,
      },
      { type: "LinkExternalCatalogItemReference" as const, providerKey: "tcgplayer", externalKey: "product:5" },
      { type: "LinkExternalCatalogItemReference" as const, providerKey: "tcgplayer", externalKey: "product:6" },
      { type: "UnlinkExternalCatalogItemReference" as const, providerKey: "tcgplayer", externalKey: "product:6" },
    ])
      await services.items.commandHandler({ streamId: "catalog.item-itm_outside", command, context: testContext });
    // The ordinary finish of this card still waits for its review.
    await pool.query(
      `INSERT INTO catalog_merge_candidates (candidate_id, scope_record_id, identity_fingerprint, status,
        identity_json, proposed_catalog_item_facts_json, promotion_intent)
       VALUES ('cand_gulpin', 'scope-pokemon', 'cand_gulpin', 'ready', $1, '{"name":"Gulpin"}', 'create-catalog-item')`,
      [JSON.stringify({ productForm: "single", languageCode: "en", collectorNumber: "46", variantKey: "standard" })],
    );
    await pool.query(
      "INSERT INTO catalog_items (catalog_item_id, title, status) VALUES ('itm_elsewhere', 'Mew', 'active')",
    );
    // Another printing's shared key already names this product, on an Item outside the scope.
    await pool.query(
      `INSERT INTO catalog_external_catalog_item_references (provider_key, external_key, catalog_item_id)
       VALUES ('tcgplayer', 'product:2:reverse-holofoil', 'itm_elsewhere')`,
    );
    const answer = await linkTcgplayerCardProducts({
      post: {
        contractVersion: 1,
        kind: "card-products",
        observedAt,
        productLineId: 3,
        setId: 1,
        setName: "EX Dragon Frontiers",
        products: [
          { productId: 1, productName: "Fearow (Delta Species)", number: "018/101" },
          { productId: 2, productName: "Mew", number: "007/101" },
          { productId: 3, productName: "Ralts", number: "060/101" },
          { productId: 4, productName: "Gulpin", number: "046/101" },
          { productId: 5, productName: "Natu", number: "022/101" },
          { productId: 6, productName: "Xatu", number: "023/101" },
        ],
      },
      unitKey: "tcgplayer:pokemon:single-card:source-observation-import",
      scopeRecordId: "scope-pokemon",
      context: testContext,
      db: pool,
      eventStore: store,
    });
    expect(answer).toMatchObject({
      recorded: 4,
      unchanged: 0,
      exclusions: [
        { productId: 2, code: "marketplace-product-on-another-item" },
        { productId: 5, code: "marketplace-product-on-another-item" },
        { productId: 3, code: "catalog-item-refused" },
      ],
    });
    const { rows } = await pool.query(
      `SELECT stream_id, payload->>'externalKey' AS key FROM event_store_events
        WHERE event_type = 'catalog.catalog-item.external-catalog-item-reference-linked' ORDER BY global_position`,
    );
    expect(rows).toEqual([
      { stream_id: "catalog.item-itm_ralts", key: "product:9" },
      { stream_id: "catalog.item-itm_outside", key: "product:5" },
      { stream_id: "catalog.item-itm_outside", key: "product:6" },
      { stream_id: "catalog.item-itm_fearow", key: "product:1" },
      { stream_id: "catalog.item-itm_fearow_reverse", key: "product:1:reverse-holofoil" },
      { stream_id: "catalog.item-itm_gulpin", key: "product:4:reverse-holofoil" },
      { stream_id: "catalog.item-itm_xatu", key: "product:6" },
    ]);
  });

  // Issue: https://github.com/chase-sets/chase-sets/issues/15404
  it("takes in a large set without reading the links of every other Item, and a second time without its own", async () => {
    const pool = db();
    const { services, store } = await composeSealedProducts(pool);
    const count = 340;
    const numbers = Array.from({ length: count }, (_, index) => index + 1);
    for (const number of numbers)
      await services.items.commandHandler({
        streamId: `catalog.item-itm_large_${number}`,
        command: {
          type: "CreateCatalogItem",
          itemId: `itm_large_${number}` as never,
          title: { defaultLocale: "en", values: { en: `Card ${number}` } } as never,
        },
        context: testContext,
      });
    await pool.query(
      `INSERT INTO catalog_items (catalog_item_id, title, status)
       SELECT 'itm_large_' || n, 'Card ' || n, 'active' FROM generate_series(1, $1) n`,
      [count],
    );
    await pool.query(
      `INSERT INTO catalog_merge_candidates (candidate_id, scope_record_id, identity_fingerprint, status,
        identity_json, proposed_catalog_item_facts_json, promotion_intent, applied_catalog_item_id)
       SELECT 'cand_large_' || n, 'scope-large', 'cand_large_' || n, 'promoted',
              jsonb_build_object('productForm', 'single', 'languageCode', 'en', 'collectorNumber', n::text, 'variantKey', 'standard'),
              jsonb_build_object('name', 'Card ' || n), 'create-catalog-item', 'itm_large_' || n
         FROM generate_series(1, $1) n`,
      [count],
    );
    await pool.query(
      `INSERT INTO event_store_streams (stream_id, current_version, updated_at)
       SELECT 'catalog.item-itm_other_' || n, 1, now() FROM generate_series(1, 20000) n`,
    );
    await pool.query(
      `INSERT INTO event_store_events (event_id, stream_id, stream_version, tenant_id, stream_context_name, stream_category,
        event_type, payload, occurred_at, recorded_at, performed_by_user_id, for_account_id)
       SELECT 'evt_other_' || n, 'catalog.item-itm_other_' || n, 1, $1, 'catalog', 'item',
              'catalog.catalog-item.external-catalog-item-reference-linked',
              jsonb_build_object('providerKey', 'tcgplayer', 'externalKey', 'product:' || (1000000 + n)),
              now(), now(), 'usr_other', 'acc_other'
         FROM generate_series(1, 20000) n`,
      [testContext.tenantId],
    );
    await pool.query("ANALYZE event_store_events");

    type Plan = Readonly<{ "Rows Removed by Filter"?: number; "Actual Loops": number; Plans?: readonly Plan[] }>;
    const discarded = (plan: Plan): number =>
      (plan["Rows Removed by Filter"] ?? 0) * plan["Actual Loops"] +
      (plan.Plans ?? []).reduce((sum, part) => sum + discarded(part), 0);
    let discardedLinks = 0;
    let streamReads = 0;
    const link = () =>
      linkTcgplayerCardProducts({
        post: {
          contractVersion: 1,
          kind: "card-products",
          observedAt,
          productLineId: 3,
          setId: 1,
          setName: "Large Set",
          products: numbers.map((number) => ({
            productId: number,
            productName: `Card ${number}`,
            number: `${number}/${count}`,
          })),
        },
        unitKey: "tcgplayer:pokemon:single-card:source-observation-import",
        scopeRecordId: "scope-large",
        context: testContext,
        db: {
          query: async (text: string, values?: readonly unknown[]) => {
            if (text.includes("event_store_events")) {
              const { rows } = await pool.query<{ "QUERY PLAN": readonly [{ Plan: Plan }] }>(
                `EXPLAIN (ANALYZE, FORMAT JSON) ${text}`,
                values,
              );
              discardedLinks += discarded(rows[0]!["QUERY PLAN"][0].Plan);
            }
            return pool.query(text, values) as never;
          },
        },
        eventStore: {
          ...store,
          readStream: (input) => {
            streamReads++;
            return store.readStream(input);
          },
        },
      });

    expect(await link()).toMatchObject({ recorded: count, unchanged: 0, exclusions: [] });
    expect(discardedLinks).toBe(0);
    streamReads = 0;
    expect(await link()).toMatchObject({ recorded: 0, unchanged: count, exclusions: [] });
    expect(streamReads).toBe(0);
  });
});
