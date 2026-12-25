import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { catalogSeedIds } from "@chase-sets/catalog-seed";
import type { JsonObject } from "@chase-sets/primitives/json";
import {
  bootstrapContextDatabase,
  createProjectionAwarePool,
  createSubscriptionRunner,
  drainLocalProjectionHandlerSets,
} from "@chase-sets/bounded-context-runtime";
import type { ProjectorHandler } from "@chase-sets/event-core/projector";
import {
  createTestDatabaseSnapshot,
  type TestDatabaseSnapshot,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as catalogModule } from "../../../../index";
import { createCatalogServices } from "../../../../support/authoring-support/services";
import { seedCatalogDatabase } from "../../../../support/authoring-support/seed";
import { seedContext } from "../../../../support/seed-support/context";
import { localizedTextMapFromEnglish } from "../../../../support/runtime-support/common";
import type { BlueprintId, CatalogItemId, CategoryId, DisplayTemplateId, FieldId } from "../../../../ids";
import { seedCatalogItems } from "../../../catalog-items/api/seed";
import { readChannelItemSets, readChannelPickProducts } from "../../../product-measures/read-model/pick-products";
import { tcgplayerOnePieceSingleCardProofDetail } from "../providers/tcgplayer/adapter";
import { seedReferenceData } from "../../../reference-data/api/seed";
import {
  decideSourceObservation,
  evolveSourceObservation,
  initialSourceObservationState,
  type SourceObservationCommand,
  type SourceObservationEvent,
  type SourceObservationState,
} from "../../domain/domain";
import {
  buildCatalogBrowserE2eChangedObservationSeedEvidence,
  buildCatalogBrowserE2ePromotedObservationSeedEvidence,
  catalogBrowserE2eChangedObservation,
  catalogBrowserE2ePromotedObservation,
  diagnoseSeedStateDivergence,
  seedChangedSourceObservationScenario,
  seedPromotedSourceObservationScenario,
} from "./seed";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for Source Observation seed database tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const observationStreamId = `catalog.source-observation-${catalogBrowserE2ePromotedObservation.observationId}`;
const changedObservationStreamId = `catalog.source-observation-${catalogBrowserE2eChangedObservation.observationId}`;
const changedSeedLifecycle = [
  "catalog.source-observation.recorded",
  "catalog.source-observation.promoted",
  "catalog.source-observation.changed",
];

type StoredEventInput = Readonly<{ eventType: string; payload: JsonObject }>;

describeDb("promoted Source Observation scenario seed database lifecycle", () => {
  let snapshot: TestDatabaseSnapshot | undefined;
  let pool: PgTransactionalPool;
  const servicesForProjection = () => createCatalogServices(createProjectionAwarePool(pool));

  beforeAll(async () => {
    snapshot = await createTestDatabaseSnapshot(
      databaseBaseUrl!,
      "catalog",
      "catalog_scenario_observation_seed",
      (fresh) => bootstrapContextDatabase(catalogModule, fresh),
    );
  });

  beforeEach(async () => {
    pool = await snapshot!.restore();
  });

  afterAll(async () => snapshot?.close());

  it("matches the shipped One Piece raw SKU to its promoted printing and language, never item defaults", async () => {
    await seedCatalogDatabase(pool, undefined, { enabledDataProfiles: ["scenario-seed"] });
    const catalogItemId = catalogSeedIds.items.onePieceLuffyRomanceDawn;
    await servicesForProjection().productMeasures.resolveCatalogItemMeasures(catalogItemId);
    const fixture = tcgplayerOnePieceSingleCardProofDetail;
    const sku = String(fixture.skus[0]!.sku);
    const result = await pool.query<{ product_id: string }>(
      `SELECT product.product_id FROM catalog_resolved_product_measures product
       JOIN catalog_external_product_references ref ON ref.catalog_item_id=product.catalog_item_id
         AND ref.selected_options @> product.selected_options AND product.selected_options @> ref.selected_options
       WHERE product.catalog_item_id=$1 AND ref.provider_key='tcgplayer' AND ref.external_key=$2`,
      [catalogItemId, "sku:" + sku],
    );
    expect(result.rows).toHaveLength(1);
    const product = { catalogItemId, productId: result.rows[0]!.product_id, providerKey: "tcgplayer", sku };
    const read = () =>
      readChannelPickProducts(pool, [product, { ...product, sku: "other" }, { ...product, productId: "other" }]);
    expect(await read()).toMatchObject([{ ...product, condition: "Near Mint", printing: null, language: null }]);
    await pool.query(
      `INSERT INTO catalog_source_observations
      (observation_id,provider_key,external_key,source_url,language_code,source_record_hash,observed_at,
       source_profile_key,source_profile_version,source_mapping_fingerprint,normalized,source_payload,status,promoted_catalog_item_id)
      VALUES ('pick-proof','tcgplayer',$1,'offline','en','proof',now(),'proof','v1','proof','{}',$2::jsonb,'promoted',$3)`,
      ["product:" + fixture.productId, JSON.stringify(fixture), catalogItemId],
    );
    expect(await read()).toMatchObject([
      { ...product, condition: "Near Mint", printing: "Normal", language: "English" },
    ]);
    await pool.query("UPDATE catalog_source_observations SET status='changed' WHERE observation_id='pick-proof'");
    expect(await read()).toMatchObject([{ ...product, printing: null, language: null }]);
    const playedOptions = [
      {
        dimensionId: catalogSeedIds.dimensions.form.dimensionId,
        optionId: catalogSeedIds.dimensions.form.optionIds.raw,
      },
      {
        dimensionId: catalogSeedIds.dimensions.condition.dimensionId,
        optionId: catalogSeedIds.dimensions.condition.optionIds.excellent,
      },
    ];
    const played = await pool.query<{ product_id: string }>(
      `SELECT product_id FROM catalog_resolved_product_measures
       WHERE catalog_item_id=$1 AND selected_options @> $2::jsonb AND $2::jsonb @> selected_options`,
      [catalogItemId, JSON.stringify(playedOptions)],
    );
    expect(played.rows).toHaveLength(1);
    await pool.query(
      `INSERT INTO catalog_external_product_references (provider_key, external_key, catalog_item_id, selected_options)
       VALUES ('tcgplayer','sku:900987651',$1,$2::jsonb)`,
      [catalogItemId, JSON.stringify(playedOptions)],
    );
    await pool.query(
      `UPDATE catalog_source_observations SET status='promoted',source_payload=$1::jsonb WHERE observation_id='pick-proof'`,
      [JSON.stringify({ ...fixture, skus: [{ ...fixture.skus[0], sku: 900987651, condition: "Lightly Played" }] })],
    );
    expect(
      await readChannelPickProducts(pool, [{ ...product, productId: played.rows[0]!.product_id, sku: "900987651" }]),
    ).toMatchObject([{ condition: "Excellent", printing: "Normal", language: "English" }]);
    // A channel that sells the seller's own listing names the exact Product, so its own labels are enough.
    const listed = { ...product, providerKey: "ebay", sku: "", productId: played.rows[0]!.product_id };
    expect(await readChannelPickProducts(pool, [listed, { ...listed, productId: "other" }])).toEqual([
      {
        ...listed,
        condition: "Excellent",
        printing: "Standard Art",
        language: "English",
        setName: "Romance Dawn",
        number: "OP01-003",
        imageUrl: null,
        evidenceVersion: null,
      },
    ]);
    await pool.query("UPDATE catalog_items SET field_values='[]' WHERE catalog_item_id=$1", [catalogItemId]);
    expect(await readChannelPickProducts(pool, [listed])).toMatchObject([
      { condition: "Excellent", printing: "", setName: null, number: null },
    ]);
  });

  it("labels a TCGplayer SKU from the seller's own link when Catalog has no reference to it", async () => {
    await seedCatalogDatabase(pool, undefined, { enabledDataProfiles: ["scenario-seed"] });
    const { form, condition, gradingCompany, grade } = catalogSeedIds.dimensions;
    const productOf = async (
      catalogItemId: string,
      options: readonly Readonly<{ dimensionId: string; optionId: string }>[],
    ) => {
      await servicesForProjection().productMeasures.resolveCatalogItemMeasures(catalogItemId);
      const found = await pool.query<{ product_id: string }>(
        `SELECT product_id FROM catalog_resolved_product_measures
         WHERE catalog_item_id=$1 AND selected_options @> $2::jsonb AND $2::jsonb @> selected_options`,
        [catalogItemId, JSON.stringify(options)],
      );
      expect(found.rows).toHaveLength(1);
      return { providerKey: "tcgplayer", catalogItemId, productId: found.rows[0]!.product_id };
    };
    const luffy = catalogSeedIds.items.onePieceLuffyRomanceDawn;
    const raw = {
      ...(await productOf(luffy, [
        { dimensionId: form.dimensionId, optionId: form.optionIds.raw },
        { dimensionId: condition.dimensionId, optionId: condition.optionIds.excellent },
      ])),
      sku: "910001",
    };
    const slab = {
      ...(await productOf(catalogSeedIds.items.charizardBaseSet, [
        { dimensionId: form.dimensionId, optionId: form.optionIds.graded },
        { dimensionId: gradingCompany.dimensionId, optionId: gradingCompany.optionIds.psa },
        { dimensionId: grade.dimensionId, optionId: grade.optionIds.gemMint10 },
      ])),
      sku: "910002",
    };
    const box = { ...(await productOf(catalogSeedIds.items.onePieceRomanceDawnBoosterBox, [])), sku: "910003" };
    const link = ({ sku, productId }: typeof raw, printing: string, language = "English") => ({
      sku,
      productId,
      printing,
      language,
    });
    expect(await readChannelPickProducts(pool, [raw, slab, box])).toEqual([]);
    const labeled = await readChannelPickProducts(
      pool,
      [raw, slab, box],
      [link(raw, "Foil", "Japanese"), link(slab, "Normal"), link(box, "Normal")],
    );
    expect(new Map(labeled.map((row) => [row.sku, row]))).toEqual(
      new Map([
        [
          "910001",
          expect.objectContaining({
            ...raw,
            condition: "Excellent",
            printing: "Foil",
            language: "Japanese",
            setName: "Romance Dawn",
            number: "OP01-003",
          }),
        ],
        [
          "910002",
          expect.objectContaining({
            ...slab,
            condition: "PSA Gem Mint 10",
            printing: "Normal",
            language: "English",
            setName: "Base Set",
            number: "4",
          }),
        ],
        [
          "910003",
          expect.objectContaining({
            ...box,
            condition: "",
            printing: "",
            language: "English",
            setName: "Romance Dawn",
            number: null,
          }),
        ],
      ]),
    );
    // A SKU linked to another Product since the sale says nothing about the one that sold.
    expect(await readChannelPickProducts(pool, [raw], [{ ...link(raw, "Foil"), productId: slab.productId }])).toEqual(
      [],
    );
    // Another channel's own listing is never read as a TCGplayer SKU.
    expect(await readChannelPickProducts(pool, [{ ...raw, providerKey: "ebay" }], [link(raw, "Foil")])).toMatchObject([
      { printing: "Standard Art" },
    ]);
    // Nor does a variant kept for a sealed box say anything about it, whichever channel sold it.
    await pool.query("UPDATE catalog_items SET field_values=field_values||$2::jsonb WHERE catalog_item_id=$1", [
      box.catalogItemId,
      JSON.stringify([{ fieldId: catalogSeedIds.fields.cardVariant, value: "booster-box" }]),
    ]);
    expect(await readChannelPickProducts(pool, [{ ...box, providerKey: "ebay", sku: "" }])).toMatchObject([
      { condition: "", printing: "", setName: "Romance Dawn", number: null },
    ]);
    // An item's set and number need no SKU, and an accepted English name leads the set's own.
    const added = await pool.query(
      `INSERT INTO catalog_reference_record_aliases (
         alias_hash, reference_record_id, type_key, alias_text, normalized_alias_text, alias_language_code, alias_type,
         confidence, review_status, provider_key, source_category, source_profile_key, source_profile_version,
         mapping_fingerprint, policy_version
       ) SELECT 'alias-' || status || reference_record_id, reference_record_id, 'expansion', status || ' name',
           status || ' name', 'en', 'set-equivalent', 'exact', status, 'tcgdex', 'provider-observation', 'test', 'test',
           'test', 'test'
         FROM catalog_reference_records CROSS JOIN unnest(ARRAY['pending','accepted','auto-accepted']) AS status
         WHERE name='Base Set'`,
    );
    expect(added.rowCount).toBeGreaterThan(0);
    expect(await readChannelItemSets(pool, [slab.catalogItemId, "missing"])).toEqual([
      { catalogItemId: slab.catalogItemId, setName: "accepted name (Base Set)", number: "4" },
    ]);
  });

  async function historicalMigrationFixture() {
    await seedCatalogDatabase(pool, undefined, { enabledDataProfiles: ["catalog-integration-bootstrap"] });
    const services = servicesForProjection();
    const blueprints = await pool.query<{ key: string; blueprint_id: BlueprintId }>(
      "SELECT key, blueprint_id FROM catalog_blueprints",
    );
    const fields = await pool.query<{ key: string; field_id: FieldId }>("SELECT key, field_id FROM catalog_fields");
    const categories = await pool.query<{ key: string; category_id: CategoryId }>(
      "SELECT key, category_id FROM catalog_categories",
    );
    await seedCatalogItems(
      services,
      Object.fromEntries(blueprints.rows.map((row) => [row.key, row.blueprint_id])),
      Object.fromEntries(fields.rows.map((row) => [row.key, row.field_id])),
      Object.fromEntries(categories.rows.map((row) => [row.key, row.category_id])),
      await seedReferenceData(services),
      {
        catalogItemIds: [catalogSeedIds.items.pikachuJungle as CatalogItemId],
        beforePublication: async () => {
          await drainLocalProjectionHandlerSets("catalog", pool, services.projectors);
        },
      },
    );
    await drainLocalProjectionHandlerSets("catalog", pool, services.projectors);
    const evidence = await buildCatalogBrowserE2ePromotedObservationSeedEvidence(pool);
    expect(evidence.promotionPlan.planFingerprint).toBe(
      "9ec3a12b68c7f1945da0089934ddc97ccc956d5a799c98d2cb8d9c61614ad90c",
    );
    const record = commandEvents(evidence.recordCommand);
    const promotion = commandEvents(
      {
        ...evidence.promotionCommand,
        promotionPlanFingerprint: "f0d75b34e937923016ba19fad5b9b611e101d8e31b8cbe2176e26aadaf4de599",
      },
      record.state,
    );
    await appendObservationHistory(pool, [...record.events, ...promotion.events]);
    await drainLocalProjectionHandlerSets("catalog", pool, services.sourceObservations.projectors);
    return { services, evidence };
  }

  async function completeEventRows(streamId: string) {
    return (
      await pool.query<{ row_json: string }>(
        "SELECT row_to_json(t)::text AS row_json FROM event_store_events t WHERE stream_id=$1 ORDER BY stream_version",
        [streamId],
      )
    ).rows;
  }

  it("migrates historical plan evidence once and resumes after append committed before projection", async () => {
    const { services } = await historicalMigrationFixture();
    const original = await completeEventRows(observationStreamId);
    const targetStream = `catalog.item-${catalogSeedIds.items.pikachuJungle}`;
    const targetBefore = await completeEventRows(targetStream);
    const summaryBefore = (await pool.query("SELECT * FROM catalog_source_observation_integration_scope_summaries"))
      .rows;
    const commandHandler = services.sourceObservations.commandHandler;
    const interrupted = {
      ...services,
      sourceObservations: {
        ...services.sourceObservations,
        commandHandler: async (input: Parameters<typeof commandHandler>[0]) => {
          expect(input.expectedVersion).toBe(2);
          await commandHandler(input);
          throw new Error("synthetic lost acknowledgement after commit");
        },
      },
    };
    await expect(seedPromotedSourceObservationScenario(interrupted)).rejects.toThrow(
      "synthetic lost acknowledgement after commit",
    );
    expect(await observationEventCount(pool)).toBe(3);
    expect((await projectedObservation(pool))?.promotion_plan_fingerprint).toBe(
      "f0d75b34e937923016ba19fad5b9b611e101d8e31b8cbe2176e26aadaf4de599",
    );
    await seedPromotedSourceObservationScenario(services);
    await drainLocalProjectionHandlerSets("catalog", pool, services.sourceObservations.projectors);
    await seedPromotedSourceObservationScenario(services);
    await drainLocalProjectionHandlerSets("catalog", pool, services.sourceObservations.projectors);
    const after = await completeEventRows(observationStreamId);
    expect(after).toHaveLength(3);
    expect(after.slice(0, 2)).toEqual(original);
    expect(JSON.parse(after[2]!.row_json).event_type).toBe("catalog.source-observation.promotion-plan-recorded");
    expect(await completeEventRows(targetStream)).toEqual(targetBefore);
    expect(await projectedObservation(pool)).toMatchObject({
      status: "promoted",
      promotion_plan_fingerprint: "9ec3a12b68c7f1945da0089934ddc97ccc956d5a799c98d2cb8d9c61614ad90c",
    });
    expect((await pool.query("SELECT * FROM catalog_source_observation_integration_scope_summaries")).rows).toEqual(
      summaryBefore,
    );
    expect(
      (await pool.query("SELECT * FROM event_projection_poison_events WHERE stream_id=$1", [observationStreamId])).rows,
    ).toEqual([]);
    expect(
      (await pool.query("SELECT * FROM event_projection_blocked_streams WHERE stream_id=$1", [observationStreamId]))
        .rows,
    ).toEqual([]);
    const applications = await pool.query<{ count: string; distinct_events: string }>(
      "SELECT count(*)::text AS count, count(DISTINCT event_id)::text AS distinct_events FROM event_subscription_applications WHERE stream_id=$1",
      [observationStreamId],
    );
    expect(applications.rows).toEqual([{ count: "3", distinct_events: "3" }]);
    const orphans = await pool.query(
      "SELECT a.event_id FROM event_subscription_applications a LEFT JOIN event_store_events e ON e.event_id=a.event_id WHERE a.stream_id=$1 AND e.event_id IS NULL",
      [observationStreamId],
    );
    expect(orphans.rows).toEqual([]);
    const outbox = await pool.query<{ count: string; distinct_positions: string }>(
      `SELECT count(*)::text AS count, count(DISTINCT source_global_position)::text AS distinct_positions
       FROM realtime_projection_outbox
       WHERE projection_name='catalog-source-observation-projection'
       AND source_global_position IN (SELECT global_position FROM event_store_events WHERE stream_id=$1)`,
      [observationStreamId],
    );
    expect(outbox.rows).toEqual([{ count: "3", distinct_positions: "3" }]);
    const promoted = await pool.query<{ promoted_at: string }>(
      "SELECT promoted_at FROM catalog_source_observations WHERE observation_id=$1",
      [catalogBrowserE2ePromotedObservation.observationId],
    );
    expect(new Date(promoted.rows[0]!.promoted_at).toISOString()).toBe("2026-06-03T00:01:00.000Z");
    await seedCatalogDatabase(pool, undefined, { enabledDataProfiles: ["scenario-seed"] });
    expect(await completeEventRows(observationStreamId)).toEqual(after);
    expect(await completeEventRows(targetStream)).toEqual(targetBefore);
  });

  it("keeps the historical stream on append failure and completes through normal seed re-entry", async () => {
    const { services } = await historicalMigrationFixture();
    const before = await completeEventRows(observationStreamId);
    await pool.query(`ALTER TABLE event_store_events ADD CONSTRAINT synthetic_migration_append_failure
      CHECK (event_type <> 'catalog.source-observation.promotion-plan-recorded')`);
    await expect(seedPromotedSourceObservationScenario(services)).rejects.toMatchObject({
      code: "infrastructure_failure",
      details: { cause: expect.stringContaining("synthetic_migration_append_failure") },
    });
    expect(await completeEventRows(observationStreamId)).toEqual(before);
    expect(
      (
        await pool.query<{ current_version: string }>(
          "SELECT current_version::text FROM event_store_streams WHERE stream_id=$1",
          [observationStreamId],
        )
      ).rows,
    ).toEqual([{ current_version: "2" }]);
    await pool.query("ALTER TABLE event_store_events DROP CONSTRAINT synthetic_migration_append_failure");
    await seedCatalogDatabase(pool, undefined, { enabledDataProfiles: ["scenario-seed"] });
    const after = await completeEventRows(observationStreamId);
    expect(after).toHaveLength(3);
    expect(after.slice(0, 2)).toEqual(before);
  });

  it("refuses a concurrent append between predecessor proof and command commit", async () => {
    const { services, evidence } = await historicalMigrationFixture();
    const commandHandler = services.sourceObservations.commandHandler;
    const original = await completeEventRows(observationStreamId);
    const competingCommand: SourceObservationCommand = {
      ...evidence.promotionCommand,
      type: "RecordSourceObservationPromotionPlan",
      promotionPlanFingerprint: "synthetic-competing-plan",
    };
    const competing = {
      ...services,
      sourceObservations: {
        ...services.sourceObservations,
        commandHandler: async (input: Parameters<typeof commandHandler>[0]) => {
          await commandHandler({ ...input, command: competingCommand, expectedVersion: 2 });
          return commandHandler(input);
        },
      },
    };
    await expect(seedPromotedSourceObservationScenario(competing)).rejects.toMatchObject({
      code: "concurrency_conflict",
    });
    const after = await completeEventRows(observationStreamId);
    expect(after).toHaveLength(3);
    expect(after.slice(0, 2)).toEqual(original);
    expect(JSON.parse(after[2]!.row_json).payload.promotionPlanFingerprint).toBe("synthetic-competing-plan");
    await expect(seedPromotedSourceObservationScenario(services)).rejects.toThrow();
    expect(await completeEventRows(observationStreamId)).toEqual(after);
  });

  it.each([
    {
      profile: "catalog-integration-bootstrap",
      expectedStreamId: `catalog.display-template-${catalogSeedIds.displayTemplates.pokemonSingleCardDefault}`,
      expectedEventType: "catalog.display-template.published",
    },
    {
      profile: "scenario-seed",
      expectedStreamId: `catalog.item-${catalogSeedIds.items.pikachuJungle}`,
      expectedEventType: "catalog.catalog-item.published",
    },
    {
      profile: "representative-commerce-state",
      expectedStreamId: `catalog.item-${catalogSeedIds.items.pikachuPrismaticEvolutions}`,
      expectedEventType: "catalog.catalog-item.published",
    },
  ] as const)(
    "exercises the seedCatalogDatabase $profile path through its expected durable stream",
    async ({ profile, expectedStreamId, expectedEventType }) => {
      await seedCatalogDatabase(pool, undefined, { enabledDataProfiles: [profile] });

      const events = await pool.query<{ event_type: string }>(
        `SELECT event_type FROM event_store_events WHERE stream_id = $1 ORDER BY stream_version ASC`,
        [expectedStreamId],
      );
      expect(events.rows.map((row) => row.event_type)).toContain(expectedEventType);
    },
  );

  for (const initialHistory of ["empty", "recorded-only"] as const) {
    it(`converges ${initialHistory} history and preserves one record plus one promotion across repeats`, async () => {
      const services = servicesForProjection();
      await appendCatalogItemLifecycle(pool, services, catalogSeedIds.items.pikachuJungle);
      const evidence = await buildCatalogBrowserE2ePromotedObservationSeedEvidence(pool);
      if (initialHistory === "recorded-only") {
        await appendObservationHistory(pool, commandEvents(evidence.recordCommand).events);
      }

      await seedPromotedSourceObservationScenario(services);
      await seedPromotedSourceObservationScenario(services);
      await drainLocalProjectionHandlerSets("catalog", pool, services.sourceObservations.projectors);

      const events = await pool.query<{ event_type: string }>(
        `SELECT event_type FROM event_store_events WHERE stream_id = $1 ORDER BY stream_version ASC`,
        [observationStreamId],
      );
      expect(events.rows.map((row) => row.event_type)).toEqual([
        "catalog.source-observation.recorded",
        "catalog.source-observation.promoted",
      ]);
      const row = await projectedObservation(pool);
      expect(row).toMatchObject({
        observation_id: catalogBrowserE2ePromotedObservation.observationId,
        status: "promoted",
        promoted_catalog_item_id: catalogSeedIds.items.pikachuJungle,
        source_record_hash: "33176435566a66d6f02e6d9a2e61716cc1d7d3dc51d945e5a4a2a708365065c4",
        promotion_plan_fingerprint: evidence.promotionCommand.promotionPlanFingerprint,
      });
    });
  }

  const poisonCases = [
    "promoted-only",
    "terminal",
    "unexpected",
    "mismatched-identity",
    "mismatched-facts",
    "mismatched-target",
    "mismatched-profile",
    "mismatched-fingerprint",
  ] as const;

  for (const poisonCase of poisonCases) {
    it(`fails deterministically for ${poisonCase} history and does not append a repair promotion`, async () => {
      const services = servicesForProjection();
      await appendCatalogItemLifecycle(pool, services, catalogSeedIds.items.pikachuJungle);
      const evidence = await buildCatalogBrowserE2ePromotedObservationSeedEvidence(pool);
      const history = poisonedHistory(poisonCase, evidence.recordCommand, evidence.promotionCommand);
      await appendObservationHistory(pool, history);
      const countBefore = await observationEventCount(pool);

      await expect(seedPromotedSourceObservationScenario(services)).rejects.toThrow(
        /cannot reconcile lifecycle|cannot rehydrate|mismatched identity, facts, target, profile, terminal state, or fingerprint|unexpected event/,
      );
      expect(await observationEventCount(pool)).toBe(countBefore);

      await drainLocalProjectionHandlerSets("catalog", pool, services.sourceObservations.projectors);
      const row = await projectedObservation(pool);
      switch (poisonCase) {
        case "promoted-only":
          expect(row).toBeUndefined();
          break;
        case "mismatched-target":
          expect(row).toMatchObject({ status: "promoted", promoted_catalog_item_id: "cat_seed_missing_target" });
          break;
        case "mismatched-fingerprint":
          expect(row).toMatchObject({
            status: "promoted",
            promoted_catalog_item_id: catalogSeedIds.items.pikachuJungle,
            promotion_plan_fingerprint: "f".repeat(64),
          });
          break;
        case "terminal":
          expect(row).toMatchObject({ status: "rejected", promoted_catalog_item_id: null });
          break;
        default:
          expect(row).toMatchObject({ status: "observed", promoted_catalog_item_id: null });
      }
    });
  }

  describe("blocked Source Observation projection retries across seeded histories", () => {
    it.each([
      { case: "empty", history: "empty", ledger: [], projected: undefined, converges: true },
      {
        case: "recorded-only",
        history: "recorded-only",
        ledger: ["applied"],
        projected: { status: "observed", promoted_catalog_item_id: null },
        converges: true,
      },
      {
        case: "promoted-only",
        history: "promoted-only",
        ledger: ["applied"],
        projected: undefined,
        converges: false,
      },
      {
        case: "terminal",
        history: "terminal",
        ledger: ["applied", "applied"],
        projected: { status: "rejected", promoted_catalog_item_id: null },
        converges: false,
      },
      {
        case: "unexpected",
        history: "unexpected",
        ledger: ["applied", null],
        projected: { status: "observed", promoted_catalog_item_id: null },
        converges: false,
      },
      {
        case: "identity",
        history: "mismatched-identity",
        ledger: ["applied"],
        projected: { status: "observed", promoted_catalog_item_id: null },
        converges: false,
      },
      {
        case: "facts",
        history: "mismatched-facts",
        ledger: ["applied"],
        projected: { status: "observed", promoted_catalog_item_id: null },
        converges: false,
      },
      {
        case: "target",
        history: "mismatched-target",
        ledger: ["applied", "applied"],
        projected: { status: "promoted", promoted_catalog_item_id: "cat_seed_missing_target" },
        converges: false,
      },
      {
        case: "profile",
        history: "mismatched-profile",
        ledger: ["applied"],
        projected: { status: "observed", promoted_catalog_item_id: null },
        converges: false,
      },
      {
        case: "fingerprint",
        history: "mismatched-fingerprint",
        ledger: ["applied", "applied"],
        projected: {
          status: "promoted",
          promoted_catalog_item_id: catalogSeedIds.items.pikachuJungle,
          promotion_plan_fingerprint: "f".repeat(64),
        },
        converges: false,
      },
      {
        case: "repeated",
        history: "recorded-only",
        ledger: ["applied"],
        projected: { status: "observed", promoted_catalog_item_id: null },
        converges: true,
      },
    ] as const)("retries $case history before probing the seed", async (scenario) => {
      const services = servicesForProjection();
      await appendCatalogItemLifecycle(pool, services, catalogSeedIds.items.pikachuJungle);
      const evidence = await buildCatalogBrowserE2ePromotedObservationSeedEvidence(pool);
      const history =
        scenario.history === "empty"
          ? []
          : scenario.history === "recorded-only"
            ? commandEvents(evidence.recordCommand).events
            : poisonedHistory(scenario.history, evidence.recordCommand, evidence.promotionCommand);
      await appendObservationHistory(pool, history);

      const projection = services.sourceObservations.projectors[0]!;
      expect(projection.projectionName).toBe("catalog-source-observation-projection");
      let firstPass = true;
      let firstPassCalls = 0;
      let retryCalls = 0;
      const handlers = Object.fromEntries(
        Object.entries(projection.handlers).map(([eventType, handler]) => {
          const wrapped: ProjectorHandler = async (event, context) => {
            if (event.streamId === observationStreamId) {
              if (firstPass) {
                firstPassCalls += 1;
                if (event.streamVersion === 1) {
                  throw new Error("synthetic first-apply poison");
                }
              } else {
                retryCalls += 1;
              }
            }
            await handler(event, context);
          };
          return [eventType, wrapped];
        }),
      );
      const projectionKey = "catalog-source-observation-projection:catalog:v1";
      const runner = createSubscriptionRunner("catalog", pool, pool, {
        subscriptionName: "catalog.catalog-source-observation-projection",
        handlerKind: "projection",
        sourceContextName: "catalog",
        projectionName: projection.projectionName,
        subscriptionVersion: 1,
        handlers,
        inlineApply: projection.inlineApply === true,
        eventTypes: projection.eventTypes,
        streamPrefixes: projection.streamPrefixes ?? ["catalog."],
        errorPolicy: projection.errorPolicy,
        batchSize: projection.batchSize,
        checkpointBatchSize: projection.checkpointBatchSize,
        order: 0,
      });
      async function recoveryState() {
        const applications = await pool.query<{ status: string | null }>(
          `SELECT application.status
             FROM event_store_events AS event
             LEFT JOIN event_subscription_applications AS application
               ON application.event_id = event.event_id AND application.projection_key = $1
             WHERE event.stream_id = $2 ORDER BY event.stream_version`,
          [projectionKey, observationStreamId],
        );
        const blocked = await pool.query<{ state: string }>(
          "SELECT state FROM event_projection_blocked_streams WHERE projection_key = $1 AND stream_id = $2",
          [projectionKey, observationStreamId],
        );
        const poison = await pool.query<{ stream_version: number; state: string }>(
          `SELECT stream_version::integer, state FROM event_projection_poison_events
             WHERE projection_key = $1 AND stream_id = $2 ORDER BY stream_version`,
          [projectionKey, observationStreamId],
        );
        return { ledger: applications.rows.map((row) => row.status), blocked: blocked.rows, poison: poison.rows };
      }

      await runner.runOnce();
      expect(firstPassCalls).toBe(history.length === 0 ? 0 : 1);
      expect(await recoveryState()).toEqual({
        ledger: history.map((_, index) => (index === 0 ? "poison" : null)),
        blocked: history.length === 0 ? [] : [{ state: "blocked" }],
        poison: history.length === 0 ? [] : [{ stream_version: 1, state: "blocked" }],
      });
      firstPass = false;

      const retry = await runner.retryBlockedStream(observationStreamId);
      expect(retry.state).toBe(scenario.case === "empty" ? "already-resolved" : "resolved");
      const expectedRecovery = {
        ledger: scenario.ledger,
        blocked: scenario.case === "empty" ? [] : [{ state: "resolved" }],
        poison: scenario.case === "empty" ? [] : [{ stream_version: 1, state: "resolved" }],
      };
      expect(await recoveryState()).toEqual(expectedRecovery);
      const row = await projectedObservation(pool);
      if (scenario.projected === undefined) {
        expect(row).toBeUndefined();
      } else {
        expect(row).toMatchObject(scenario.projected);
      }
      if (scenario.case === "repeated") {
        expect(retryCalls).toBe(1);
        expect((await runner.retryBlockedStream(observationStreamId)).state).toBe("already-resolved");
        expect(retryCalls).toBe(1);
        expect(await recoveryState()).toEqual(expectedRecovery);
        expect(await projectedObservation(pool)).toEqual(row);
      }

      const countBefore = await observationEventCount(pool);
      if (scenario.converges) {
        await seedPromotedSourceObservationScenario(services);
        if (scenario.case === "repeated") {
          await seedPromotedSourceObservationScenario(services);
        }
        const events = await pool.query<{ event_type: string }>(
          "SELECT event_type FROM event_store_events WHERE stream_id = $1 ORDER BY stream_version",
          [observationStreamId],
        );
        expect(events.rows.map((event) => event.event_type)).toEqual([
          "catalog.source-observation.recorded",
          "catalog.source-observation.promoted",
        ]);
      } else {
        await expect(seedPromotedSourceObservationScenario(services)).rejects.toThrow(
          /cannot reconcile lifecycle|cannot rehydrate|mismatched identity, facts, target, profile, terminal state, or fingerprint|unexpected event/,
        );
        expect(await observationEventCount(pool)).toBe(countBefore);
      }
    });
  });

  it("older-revision promoted stream reconciles or refuses naming the differing field path", async () => {
    const services = servicesForProjection();
    await appendCatalogItemLifecycle(pool, services, catalogSeedIds.items.pikachuJungle);
    const evidence = await buildCatalogBrowserE2ePromotedObservationSeedEvidence(pool);
    const recorded = commandEvents(evidence.recordCommand);
    const record = recorded.events[0]!;
    const promoted = commandEvents(evidence.promotionCommand, recorded.state).events[0]!;

    // An older fixture revision wrote the same source revision tuple with stale normalized facts, so
    // replaying the fixture's record command emits one refresh that carries the promotion forward.
    await appendObservationHistory(pool, [
      mutateEvent(record, { normalized: { ...(record.payload.normalized as JsonObject), name: "Raichu" } }),
      promoted,
    ]);

    await seedPromotedSourceObservationScenario(services);
    await seedPromotedSourceObservationScenario(services);
    await drainLocalProjectionHandlerSets("catalog", pool, services.sourceObservations.projectors);

    const reconciled = await pool.query<{ event_type: string }>(
      `SELECT event_type FROM event_store_events WHERE stream_id = $1 ORDER BY stream_version ASC`,
      [observationStreamId],
    );
    expect(reconciled.rows.map((row) => row.event_type)).toEqual([
      "catalog.source-observation.recorded",
      "catalog.source-observation.promoted",
      "catalog.source-observation.refreshed",
    ]);
    expect(await projectedObservation(pool)).toMatchObject({
      status: "promoted",
      promoted_catalog_item_id: catalogSeedIds.items.pikachuJungle,
      promotion_plan_fingerprint: evidence.promotionCommand.promotionPlanFingerprint,
    });

    // Promotion-side drift cannot be reconciled without promoting twice, so it is refused by name.
    pool = await snapshot!.restore();
    const refusingServices = servicesForProjection();
    await appendCatalogItemLifecycle(pool, refusingServices, catalogSeedIds.items.pikachuJungle);
    await appendObservationHistory(pool, [record, mutateEvent(promoted, { promotionPlanFingerprint: "f".repeat(64) })]);
    const countBefore = await observationEventCount(pool);

    await expect(seedPromotedSourceObservationScenario(refusingServices)).rejects.toThrow(
      "at field path 'promotionPlanFingerprint'",
    );
    expect(await observationEventCount(pool)).toBe(countBefore);
  });

  it("promotion fingerprint refusal names expected and actual bounded scalar values", async () => {
    const services = servicesForProjection();
    await appendCatalogItemLifecycle(pool, services, catalogSeedIds.items.pikachuJungle);
    const evidence = await buildCatalogBrowserE2ePromotedObservationSeedEvidence(pool);
    const recorded = commandEvents(evidence.recordCommand);
    const promoted = commandEvents(evidence.promotionCommand, recorded.state).events[0]!;
    const recordedFingerprint = "f".repeat(64);
    await appendObservationHistory(pool, [
      recorded.events[0]!,
      mutateEvent(promoted, { promotionPlanFingerprint: recordedFingerprint }),
    ]);
    const countBefore = await observationEventCount(pool);

    await expect(seedPromotedSourceObservationScenario(services)).rejects.toThrow(
      `at field path 'promotionPlanFingerprint' (expected ${JSON.stringify(evidence.promotionCommand.promotionPlanFingerprint)}, actual ${JSON.stringify(recordedFingerprint)})`,
    );
    expect(await observationEventCount(pool)).toBe(countBefore);
  });

  it("promotion fingerprint refusal marks a truncated scalar without printing the full value", async () => {
    const services = servicesForProjection();
    await appendCatalogItemLifecycle(pool, services, catalogSeedIds.items.pikachuJungle);
    const evidence = await buildCatalogBrowserE2ePromotedObservationSeedEvidence(pool);
    const recorded = commandEvents(evidence.recordCommand);
    const promoted = commandEvents(evidence.promotionCommand, recorded.state).events[0]!;
    const longFingerprint = "f".repeat(128);
    await appendObservationHistory(pool, [
      recorded.events[0]!,
      mutateEvent(promoted, { promotionPlanFingerprint: longFingerprint }),
    ]);
    const countBefore = await observationEventCount(pool);

    await expect(seedPromotedSourceObservationScenario(services)).rejects.toThrow(
      `at field path 'promotionPlanFingerprint' (expected ${JSON.stringify(evidence.promotionCommand.promotionPlanFingerprint)}, actual ${JSON.stringify("f".repeat(96))}[truncated])`,
    );
    expect(await observationEventCount(pool)).toBe(countBefore);
  });

  it("requireSeedState mutant that accepts any state fails the poison matrix", async () => {
    const services = servicesForProjection();
    await appendCatalogItemLifecycle(pool, services, catalogSeedIds.items.pikachuJungle);
    const evidence = await buildCatalogBrowserE2ePromotedObservationSeedEvidence(pool);
    const expectedRecordedState = commandEvents(evidence.recordCommand).state;
    const expectedPromotedState = commandEvents(evidence.promotionCommand, expectedRecordedState).state;
    // The mutation the matrix has to kill: a state guard that accepts every rehydrated history.
    const acceptAnySeedState = (): string | null => null;
    const expectedFieldPaths: Record<string, string> = {
      "mismatched-identity": "externalKey",
      "mismatched-facts": "normalized.name",
      "mismatched-target": "promotedCatalogItemId",
      "mismatched-profile": "sourceProfileVersion",
      "mismatched-fingerprint": "promotionPlanFingerprint",
    };

    const heldOnlyByStateGuard: string[] = [];
    for (const poisonCase of poisonCases) {
      const history = poisonedHistory(poisonCase, evidence.recordCommand, evidence.promotionCommand);
      const lifecycle = history.map((event) => event.eventType);
      const recordedOnly = isSeedLifecycle(lifecycle, ["catalog.source-observation.recorded"]);
      const promotedLifecycle = isSeedLifecycle(lifecycle, [
        "catalog.source-observation.recorded",
        "catalog.source-observation.promoted",
      ]);
      if (!recordedOnly && !promotedLifecycle) {
        continue;
      }

      heldOnlyByStateGuard.push(poisonCase);
      const expectedState = recordedOnly ? expectedRecordedState : expectedPromotedState;
      expect(diagnoseSeedStateDivergence(replayStoredEvents(history), expectedState)).toBe(
        expectedFieldPaths[poisonCase],
      );
      expect(acceptAnySeedState()).toBeNull();
    }

    // Every one of these lifecycles is legal, so only the state guard rejects them; the mutant above
    // would take each poisoned history as the seeded state and turn these matrix rows green on poison.
    expect(heldOnlyByStateGuard).toEqual([
      "mismatched-identity",
      "mismatched-facts",
      "mismatched-target",
      "mismatched-profile",
      "mismatched-fingerprint",
    ]);

    await appendObservationHistory(
      pool,
      poisonedHistory("mismatched-target", evidence.recordCommand, evidence.promotionCommand),
    );
    await expect(seedPromotedSourceObservationScenario(services)).rejects.toThrow(
      "at field path 'promotedCatalogItemId'",
    );
  });

  it("fails before observation append when another Catalog Item exists but the exact target is absent", async () => {
    const services = servicesForProjection();
    await appendCatalogItemLifecycle(pool, services, "cat_seed_other_item");

    await expect(seedPromotedSourceObservationScenario(services)).rejects.toThrow(
      `requires active Catalog Item '${catalogSeedIds.items.pikachuJungle}' in its exact event stream and projection`,
    );
    expect(await observationEventCount(pool)).toBe(0);
  });

  it("repairs the exact target through the sibling scenario seed even when another Catalog Item already exists", async () => {
    const services = servicesForProjection();
    await appendCatalogItemLifecycle(pool, services, "cat_seed_other_item");

    await seedCatalogDatabase(pool, undefined, { enabledDataProfiles: ["scenario-seed"] });
    const refreshedServices = servicesForProjection();
    await drainLocalProjectionHandlerSets("catalog", pool, refreshedServices.sourceObservations.projectors);

    const target = await pool.query<{ status: string }>("SELECT status FROM catalog_items WHERE catalog_item_id = $1", [
      catalogSeedIds.items.pikachuJungle,
    ]);
    expect(target.rows).toEqual([{ status: "active" }]);
    expect(await projectedObservation(pool)).toMatchObject({
      status: "promoted",
      promoted_catalog_item_id: catalogSeedIds.items.pikachuJungle,
    });
  });

  it("scenario bootstraps author exactly one changed tcgdex observation and repeat boots append nothing", async () => {
    await seedCatalogDatabase(pool, undefined, { enabledDataProfiles: ["scenario-seed"] });
    const firstBoot = await completeEventRows(changedObservationStreamId);
    await seedCatalogDatabase(pool, undefined, { enabledDataProfiles: ["scenario-seed"] });
    expect(await completeEventRows(changedObservationStreamId)).toEqual(firstBoot);

    const history = await pool.query<{ event_type: string; payload: JsonObject }>(
      "SELECT event_type, payload FROM event_store_events WHERE stream_id = $1 ORDER BY stream_version",
      [changedObservationStreamId],
    );
    expect(history.rows.map((row) => row.event_type)).toEqual(changedSeedLifecycle);
    expect(
      replayStoredEvents(history.rows.map((row) => ({ eventType: row.event_type, payload: row.payload }))),
    ).toMatchObject({
      id: catalogBrowserE2eChangedObservation.observationId,
      status: "changed",
      promotedCatalogItemId: catalogSeedIds.items.pikachuJungle,
    });
    await drainLocalProjectionHandlerSets("catalog", pool, servicesForProjection().sourceObservations.projectors);
    expect(await projectedObservation(pool, catalogBrowserE2eChangedObservation.observationId)).toMatchObject({
      status: "changed",
      promoted_catalog_item_id: catalogSeedIds.items.pikachuJungle,
    });
    const tcgdexStreams = await pool.query<{ count: number }>(
      "SELECT count(*)::integer AS count FROM event_store_streams WHERE starts_with(stream_id, 'catalog.source-observation-tcgdex_')",
    );
    expect(tcgdexStreams.rows).toEqual([{ count: 2 }]);
  });

  it("resumes a changed seed whose append committed before its acknowledgement was lost", async () => {
    const services = servicesForProjection();
    await appendCatalogItemLifecycle(pool, services, catalogSeedIds.items.pikachuJungle);
    const commandHandler = services.sourceObservations.commandHandler;
    const interrupted = {
      ...services,
      sourceObservations: {
        ...services.sourceObservations,
        commandHandler: async (input: Parameters<typeof commandHandler>[0]) => {
          expect(input.expectedVersion).toBe(0);
          await commandHandler(input);
          throw new Error("synthetic lost acknowledgement after commit");
        },
      },
    };

    await expect(seedChangedSourceObservationScenario(interrupted)).rejects.toThrow(
      "synthetic lost acknowledgement after commit",
    );
    expect(await observationEventCount(pool, changedObservationStreamId)).toBe(1);
    await seedChangedSourceObservationScenario(services);
    await seedChangedSourceObservationScenario(services);

    const lifecycle = (await completeEventRows(changedObservationStreamId)).map(
      (row) => JSON.parse(row.row_json).event_type,
    );
    expect(lifecycle).toEqual(changedSeedLifecycle);
  });

  it("refuses a concurrent append between the changed seed's prefix proof and its command commit", async () => {
    const services = servicesForProjection();
    await appendCatalogItemLifecycle(pool, services, catalogSeedIds.items.pikachuJungle);
    const commandHandler = services.sourceObservations.commandHandler;
    const competing = {
      ...services,
      sourceObservations: {
        ...services.sourceObservations,
        commandHandler: async (input: Parameters<typeof commandHandler>[0]) => {
          if (input.expectedVersion === 1) {
            await commandHandler({
              ...input,
              command: {
                type: "DeferSourceObservation",
                reason: "synthetic competing review",
                deferredAt: "2026-06-04T00:00:00.000Z",
              },
            });
          }
          return commandHandler(input);
        },
      },
    };

    await expect(seedChangedSourceObservationScenario(competing)).rejects.toMatchObject({
      code: "concurrency_conflict",
    });
    const raced = await completeEventRows(changedObservationStreamId);
    expect(raced.map((row) => JSON.parse(row.row_json).event_type)).toEqual([
      "catalog.source-observation.recorded",
      "catalog.source-observation.deferred",
    ]);
    await expect(seedChangedSourceObservationScenario(services)).rejects.toThrow(
      "requires the exact event at version 2.",
    );
    expect(await completeEventRows(changedObservationStreamId)).toEqual(raced);
  });

  it("refuses a malformed partial changed history without appending a repair", async () => {
    const services = servicesForProjection();
    await appendCatalogItemLifecycle(pool, services, catalogSeedIds.items.pikachuJungle);
    const evidence = await buildCatalogBrowserE2eChangedObservationSeedEvidence(pool);
    const recorded = commandEvents(evidence.recordCommand).events[0]!;
    await appendObservationHistory(
      pool,
      [mutateEvent(recorded, { normalized: { ...(recorded.payload.normalized as JsonObject), name: "Raichu" } })],
      changedObservationStreamId,
    );

    await expect(seedChangedSourceObservationScenario(services)).rejects.toThrow(
      "requires the exact event at version 1 (field path 'normalized.name')",
    );
    expect(await observationEventCount(pool, changedObservationStreamId)).toBe(1);
  });
});

function poisonedHistory(
  poisonCase:
    | "promoted-only"
    | "terminal"
    | "unexpected"
    | "mismatched-identity"
    | "mismatched-facts"
    | "mismatched-target"
    | "mismatched-profile"
    | "mismatched-fingerprint",
  recordCommand: Extract<SourceObservationCommand, { type: "RecordSourceObservation" }>,
  promotionCommand: Extract<SourceObservationCommand, { type: "PromoteSourceObservation" }>,
): readonly StoredEventInput[] {
  const recorded = commandEvents(recordCommand);
  const promoted = commandEvents(promotionCommand, recorded.state).events[0]!;
  const record = recorded.events[0]!;

  switch (poisonCase) {
    case "promoted-only":
      return [promoted];
    case "terminal":
      return [
        record,
        ...commandEvents({ type: "RejectSourceObservation", reason: "terminal negative control" }, recorded.state)
          .events,
      ];
    case "unexpected":
      return [record, { eventType: "catalog.source-observation.unexpected", payload: { reason: "negative control" } }];
    case "mismatched-identity":
      return [mutateEvent(record, { externalKey: "legacy-key" })];
    case "mismatched-facts":
      return [
        mutateEvent(record, {
          normalized: { ...(record.payload.normalized as JsonObject), name: "Raichu" },
        }),
      ];
    case "mismatched-target":
      return [record, mutateEvent(promoted, { catalogItemId: "cat_seed_missing_target" })];
    case "mismatched-profile":
      return [mutateEvent(record, { sourceProfileVersion: "2026.05.legacy" })];
    case "mismatched-fingerprint":
      return [record, mutateEvent(promoted, { promotionPlanFingerprint: "f".repeat(64) })];
  }
}

function commandEvents(
  command: SourceObservationCommand,
  initial: SourceObservationState = initialSourceObservationState,
) {
  const domainEvents = decideSourceObservation(initial, command);
  let state = initial;
  const events = domainEvents.map((event) => {
    state = evolveSourceObservation(state, event);
    return { eventType: event.type, payload: event.data as JsonObject };
  });
  return { events, state };
}

function mutateEvent(event: StoredEventInput, patch: JsonObject): StoredEventInput {
  return { ...event, payload: { ...event.payload, ...patch } };
}

async function appendObservationHistory(
  pool: PgTransactionalPool,
  events: readonly StoredEventInput[],
  streamId = observationStreamId,
): Promise<void> {
  if (events.length === 0) {
    return;
  }
  await createPostgresEventStore({ pool }).appendToStream({
    streamId,
    expectedVersion: "no_stream",
    context: seedContext,
    events,
  });
}

async function appendCatalogItemLifecycle(
  pool: PgTransactionalPool,
  services: ReturnType<typeof createCatalogServices>,
  catalogItemId: string,
): Promise<void> {
  await createPostgresEventStore({ pool }).appendToStream({
    streamId: `catalog.item-${catalogItemId}`,
    expectedVersion: "no_stream",
    context: seedContext,
    events: [
      {
        eventType: "catalog.catalog-item.created",
        payload: {
          itemId: catalogItemId,
          languageCode: "en",
          title: { defaultLocale: "en", values: { en: catalogItemId } },
          subtitle: { defaultLocale: "en", values: { en: "" } },
          description: { defaultLocale: "en", values: { en: "" } },
        },
      },
      { eventType: "catalog.catalog-item.published", payload: {} },
    ],
  });
  await drainLocalProjectionHandlerSets("catalog", pool, services.items.projectors);
  await publishGlobalTitleDisplayTemplate(pool, services);
}

// The exact identity prerequisite the promotion seed now validates: the bare
// lifecycle item resolves through a published global title template. Without
// it the seed's refresh plan is blocked as `display-identity-unresolvable`.
async function publishGlobalTitleDisplayTemplate(
  pool: PgTransactionalPool,
  services: ReturnType<typeof createCatalogServices>,
): Promise<void> {
  const displayTemplateId = "dtp_01SEEDDBTESTGLOBALTITLE0000" as DisplayTemplateId;
  const streamId = `catalog.display-template-${displayTemplateId}`;
  const existing = await pool.query("SELECT 1 FROM event_store_events WHERE stream_id = $1 LIMIT 1", [streamId]);
  if ((existing.rowCount ?? 0) === 0) {
    await services.displayTemplates.commandHandler({
      streamId,
      command: {
        type: "CreateDisplayTemplate",
        displayTemplateId,
        key: "seed-db-test-global-title",
        name: localizedTextMapFromEnglish("Seed DB test global title"),
        description: localizedTextMapFromEnglish(""),
        target: { kind: "global" },
        priority: 0,
        titleTemplate: "{item.title}",
        subtitleTemplate: null,
      },
      context: seedContext,
    });
    await services.displayTemplates.commandHandler({
      streamId,
      command: { type: "PublishDisplayTemplate" },
      context: seedContext,
    });
  }
  await drainLocalProjectionHandlerSets("catalog", pool, services.displayTemplates.projectors);
}

async function projectedObservation(
  pool: PgTransactionalPool,
  observationId: string = catalogBrowserE2ePromotedObservation.observationId,
) {
  const result = await pool.query<{
    observation_id: string;
    status: string;
    promoted_catalog_item_id: string | null;
    source_record_hash: string;
    promotion_plan_fingerprint: string | null;
  }>(
    `SELECT observation_id, status, promoted_catalog_item_id, source_record_hash, promotion_plan_fingerprint
       FROM catalog_source_observations
       WHERE observation_id = $1`,
    [observationId],
  );
  return result.rows[0];
}

async function observationEventCount(pool: PgTransactionalPool, streamId = observationStreamId): Promise<number> {
  const result = await pool.query<{ count: string }>(
    "SELECT COUNT(*) AS count FROM event_store_events WHERE stream_id = $1",
    [streamId],
  );
  return Number(result.rows[0]?.count ?? 0);
}

function isSeedLifecycle(lifecycle: readonly string[], expected: readonly string[]): boolean {
  return lifecycle.length === expected.length && lifecycle.every((eventType, index) => eventType === expected[index]);
}

function replayStoredEvents(events: readonly StoredEventInput[]): SourceObservationState {
  return events.reduce<SourceObservationState>(
    (state, event) =>
      evolveSourceObservation(state, { type: event.eventType, data: event.payload } as SourceObservationEvent),
    initialSourceObservationState,
  );
}
