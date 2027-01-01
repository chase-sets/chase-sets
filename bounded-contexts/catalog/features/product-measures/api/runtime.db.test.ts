import { composeModuleSchemaSql } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import { createPgPool, createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { syntheticPublication } from "@chase-sets/event-core-postgres/measure-publication-test-support";
import type { JsonObject } from "@chase-sets/primitives/json";
import {
  productMeasurePublicationCompleted,
  productMeasurePublicationPartRecorded,
  type ProductMeasureSnapshot,
} from "@chase-sets/product-measures";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { module as catalogModule } from "../../../index";
import { saveTestProfile } from "../read-model/profile-rows.test-support";
import { createProductMeasureRuntime } from "./runtime";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for Product Measure database tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const resolvedType = "catalog.catalog-item.product-measures-resolved";
const context = {
  tenantId: "tnt_product_measures" as never,
  audit: { performedByUserId: "usr_product_measures" as never, forAccountId: "acc_product_measures" as never },
};

describeDb("sweeping the measures of a Blueprint's items", () => {
  let pool: PgTransactionalPool;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["catalog"], "catalog_product_measures_runtime");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pool = createPgPool(urls.catalog, { max: 2 });
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas({ catalog: pool });
    await pool.query(composeModuleSchemaSql(catalogModule));
  });

  afterAll(async () => closeMultiContextTestPools({ catalog: pool }));

  // 120 items span three pages. Item 60 has so many Products that an earlier release stored its publication in parts.
  async function setup(items = 120) {
    const eventStore = createPostgresEventStore({ pool });
    const services = createProductMeasureRuntime({
      db: pool,
      eventStore,
      checkpointStore: { loadCheckpoint: async () => ZERO_GLOBAL_POSITION, saveCheckpoint: async () => undefined },
    });
    const form = (options: number) =>
      JSON.stringify([
        {
          dimensionId: "form",
          required: true,
          allowedOptionIds: Array.from({ length: options }, (_, index) => `option-${index}`),
        },
      ]);
    await pool.query(
      `INSERT INTO catalog_blueprints (blueprint_id, key, name, status, dimension_rules, canonical_dimension_order)
       VALUES ('bp_card', 'card', 'Card', 'active', $1, '["form"]'), ('bp_large', 'large', 'Large', 'active', $2, '["form"]')`,
      [form(2), form(255)],
    );
    await pool.query(
      `INSERT INTO catalog_items (catalog_item_id, status, blueprint_id)
       SELECT 'cat_' || lpad(number::text, 4, '0'), 'active', CASE number WHEN 60 THEN 'bp_large' ELSE 'bp_card' END
       FROM generate_series(1, $1::int) AS number`,
      [items],
    );
    const saveProfile = (unitWeightOunces: number) =>
      saveTestProfile(pool, {
        profileId: "p_card",
        key: "card",
        name: "Card",
        unitLengthInches: 3.5,
        unitWidthInches: 2.5,
        unitHeightInches: 0.012,
        unitWeightOunces,
        physicalFlags: ["bendable"],
        stackBehavior: "stackable-thickness",
        confidence: "measured",
      });
    await saveProfile(0.064);
    return { eventStore, services, saveProfile };
  }

  async function newestPublications() {
    const result = await pool.query<{
      item: string;
      event_type: string;
      stream_version: number;
      weight: string | null;
    }>(
      `SELECT DISTINCT ON (stream_id) replace(stream_id, 'catalog.product-measures-', '') AS item, event_type,
         stream_version::int, payload -> 'products' -> 0 ->> 'unitWeightOunces' AS weight
       FROM event_store_events ORDER BY stream_id, stream_version DESC`,
    );
    return new Map(result.rows.map((row) => [row.item, row]));
  }

  async function sweeps() {
    const result = await pool.query<{ blueprint_id: string }>(
      `SELECT blueprint_id, after_item_id, failed_items, last_error, completed_at IS NOT NULL AS completed
       FROM catalog_product_measure_sweeps ORDER BY blueprint_id`,
    );
    return Object.fromEntries(result.rows.map(({ blueprint_id, ...row }) => [blueprint_id, row]));
  }

  /** What an operator does who allows one more Option on an active Blueprint. */
  async function allowOption(blueprintId: string, optionId: string) {
    await pool.query(
      `UPDATE catalog_blueprints
       SET dimension_rules = jsonb_insert(dimension_rules, '{0,allowedOptionIds,-1}', to_jsonb($2::text), true)
       WHERE blueprint_id = $1`,
      [blueprintId, optionId],
    );
  }

  /** What the Dimension projection stores when an operator changes only when an Option applies. */
  async function setAppliesWhen(dimensionId: string, optionId: string, appliesWhen: unknown) {
    await pool.query(
      "INSERT INTO catalog_dimensions (dimension_id, key, name) VALUES ($1, $1, $1) ON CONFLICT DO NOTHING",
      [dimensionId],
    );
    await pool.query(
      `INSERT INTO catalog_dimension_options (dimension_id, option_id, code, applies_when) VALUES ($1, $2, $2, $3)
       ON CONFLICT (dimension_id, option_id) DO UPDATE SET applies_when = EXCLUDED.applies_when`,
      [dimensionId, optionId, JSON.stringify(appliesWhen)],
    );
  }

  async function publishedProducts(item: string) {
    const result = await pool.query<{ ids: string[] }>(
      `SELECT ARRAY(SELECT product ->> 'productId' FROM jsonb_array_elements(payload -> 'products') AS product) AS ids
       FROM event_store_events WHERE stream_id = 'catalog.product-measures-' || $1
       ORDER BY stream_version DESC LIMIT 1`,
      [item],
    );
    return result.rows[0]?.ids;
  }

  async function eventCount() {
    return (await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM event_store_events")).rows[0]!
      .count;
  }

  it("publishes every item once, then checks no item until a Blueprint or a profile changes", async () => {
    const { services, saveProfile } = await setup();
    await expect(services.sweepProductMeasures(context)).resolves.toEqual({
      checked: 120,
      resolved: 120,
      failed: 0,
      lastError: null,
    });

    const published = await newestPublications();
    expect(published.size).toBe(120);
    expect(published.get("cat_0060")).toMatchObject({ event_type: resolvedType, stream_version: 1, weight: "0.064" });
    expect(published.get("cat_0001")).toMatchObject({ event_type: resolvedType, stream_version: 1, weight: "0.064" });
    const events = await eventCount();

    // The seed writes its profiles again every time, with the same measures.
    await saveProfile(0.064);
    const query = vi.spyOn(pool, "query");
    await expect(services.sweepProductMeasures(context)).resolves.toMatchObject({ checked: 0 });
    // The profiles, and the Blueprints with their positions.
    const statements = query.mock.calls.length;
    query.mockRestore();
    expect(statements).toBe(2);
    expect(await eventCount()).toBe(events);
  });

  it("publishes the new Products of every item when a Blueprint in use allows one more Option", async () => {
    const { services } = await setup();
    await services.sweepProductMeasures(context);
    const events = await eventCount();

    await allowOption("bp_card", "option-new");
    await expect(services.sweepProductMeasures(context)).resolves.toMatchObject({ checked: 119, resolved: 119 });

    for (const item of ["cat_0001", "cat_0061", "cat_0120"])
      expect(await publishedProducts(item), item).toEqual(
        ["option-0", "option-1", "option-new"].map((option) => `${item}::form:${option}`),
      );
    expect(await eventCount()).toBe(events + 119);
  });

  it("publishes again for the items of a Blueprint when only the clauses of an Option it uses change", async () => {
    const { services } = await setup(4);
    const company = [{ dimensionId: "company", required: true, allowedOptionIds: ["psa", "bgs"] }];
    await pool.query(
      `UPDATE catalog_blueprints SET dimension_rules = dimension_rules || $1::jsonb,
         canonical_dimension_order = '["form", "company"]' WHERE blueprint_id = 'bp_card'`,
      [JSON.stringify(company)],
    );
    await pool.query(
      `INSERT INTO catalog_blueprints (blueprint_id, key, name, status, dimension_rules, canonical_dimension_order)
       VALUES ('bp_other', 'other', 'Other', 'active', $1, '["company"]')`,
      [JSON.stringify(company)],
    );
    await pool.query(
      "INSERT INTO catalog_items (catalog_item_id, status, blueprint_id) VALUES ('cat_other', 'active', 'bp_other')",
    );
    await expect(services.sweepProductMeasures(context)).resolves.toMatchObject({ checked: 5, resolved: 5 });
    const products = (...ids: string[]) => ids.map((id) => `cat_0001::form:${id}`);
    const every = products(
      "option-0|company:psa",
      "option-0|company:bgs",
      "option-1|company:psa",
      "option-1|company:bgs",
    );
    expect(await publishedProducts("cat_0001")).toEqual(every);

    for (const [companies, expected] of [
      [["bgs"], [every[0], every[1], every[3]]],
      [["psa"], [every[0], every[1], every[2]]],
      [null, every],
    ] as const) {
      const events = await eventCount();
      await setAppliesWhen("form", "option-1", companies ? [{ dimensionId: "company", optionIds: companies }] : []);
      await expect(services.sweepProductMeasures(context)).resolves.toMatchObject({ checked: 4, resolved: 4 });
      expect(await publishedProducts("cat_0001")).toEqual(expected);
      expect(await eventCount()).toBe(events + 4);
      await expect(services.sweepProductMeasures(context)).resolves.toMatchObject({ checked: 0 });
    }
    expect((await newestPublications()).get("cat_other")).toMatchObject({ stream_version: 1 });
  });

  it("does not check a Blueprint again whose Options always apply", async () => {
    const { services } = await setup(4);
    await setAppliesWhen("form", "option-0", []);
    await setAppliesWhen("company", "bgs", [{ dimensionId: "form", optionIds: ["option-0"] }]);
    await services.sweepProductMeasures(context);

    // What a release that did not read the Options saved for these rules and this profile.
    const saved = await pool.query<{ fingerprint: string }>(
      "SELECT fingerprint FROM catalog_product_measure_sweeps WHERE blueprint_id = 'bp_card'",
    );
    expect(saved.rows).toEqual([{ fingerprint: "5230571b45e6d4ed55c1c28f814d8eea00b42ac82da1e40022a26c4402157a4a" }]);
  });

  it("goes on from its saved position after it stopped, and publishes nothing twice", async () => {
    const { services } = await setup();
    // No time at all still checks one item, so every pass moves on.
    for (const item of ["cat_0001", "cat_0002"]) {
      await expect(services.sweepProductMeasures(context, { maxDurationMs: 0 })).resolves.toMatchObject({ checked: 1 });
      expect(await sweeps()).toEqual({
        bp_card: { after_item_id: item, failed_items: 0, last_error: null, completed: false },
      });
    }

    await expect(services.sweepProductMeasures(context)).resolves.toMatchObject({ checked: 118, resolved: 118 });

    expect(await sweeps()).toMatchObject({
      bp_card: { after_item_id: "cat_0120", completed: true },
      bp_large: { after_item_id: "cat_0060", completed: true },
    });
    const published = await newestPublications();
    expect(published.size).toBe(120);
    for (const [item, publication] of published) expect(publication, item).toMatchObject({ stream_version: 1 });
  });

  it("starts a Blueprint's items again when its rules change halfway", async () => {
    const { services } = await setup(10);
    await services.sweepProductMeasures(context, { maxDurationMs: 0 });

    await allowOption("bp_card", "option-new");
    await expect(services.sweepProductMeasures(context)).resolves.toMatchObject({ checked: 10, resolved: 10 });

    expect(await publishedProducts("cat_0001")).toHaveLength(3);
  });

  it("counts an item it cannot publish, finishes the others and tries it again after an hour", async () => {
    const { eventStore, services } = await setup(10);
    const append = eventStore.appendToStream;
    const failing = vi.spyOn(eventStore, "appendToStream").mockImplementation(async (input) => {
      if (input.streamId.endsWith("cat_0003")) throw new Error("refused");
      return append(input);
    });
    const outcome = { failed: 1, lastError: "cat_0003: refused" };
    await expect(services.sweepProductMeasures(context)).resolves.toEqual({ checked: 10, resolved: 9, ...outcome });
    expect(await sweeps()).toMatchObject({
      bp_card: { after_item_id: "cat_0010", failed_items: 1, last_error: outcome.lastError, completed: true },
    });
    failing.mockRestore();

    await expect(services.sweepProductMeasures(context)).resolves.toMatchObject({ checked: 0 });
    await pool.query("UPDATE catalog_product_measure_sweeps SET completed_at = completed_at - interval '61 minutes'");
    await expect(services.sweepProductMeasures(context)).resolves.toMatchObject({
      checked: 10,
      resolved: 1,
      failed: 0,
    });
    expect(await sweeps()).toMatchObject({ bp_card: { failed_items: 0, last_error: null, completed: true } });
  });

  it("never replaces a publication another writer made from newer rows", async () => {
    const { eventStore, services } = await setup(1);
    const append = eventStore.appendToStream;
    let raced = false;
    const racing = vi.spyOn(eventStore, "appendToStream").mockImplementation(async (input) => {
      if (!raced) {
        raced = true;
        await allowOption("bp_card", "option-new");
        await services.resolveCatalogItemMeasures("cat_0001", context);
      }
      return append(input);
    });

    await services.sweepProductMeasures(context);
    racing.mockRestore();

    expect(raced).toBe(true);
    expect(await publishedProducts("cat_0001")).toHaveLength(3);
    expect(await eventCount()).toBe(1);
  });

  it("leaves items that are not active, draft Blueprints and a Catalog without profiles alone", async () => {
    const { services } = await setup(4);
    await pool.query("UPDATE catalog_items SET status = 'draft' WHERE catalog_item_id = 'cat_0001'");
    await pool.query("UPDATE catalog_items SET status = 'archived' WHERE catalog_item_id = 'cat_0002'");
    await pool.query("UPDATE catalog_items SET blueprint_id = NULL WHERE catalog_item_id = 'cat_0003'");
    await expect(services.sweepProductMeasures(context)).resolves.toMatchObject({ checked: 1, resolved: 1 });
    expect([...(await newestPublications()).keys()]).toEqual(["cat_0004"]);

    await allowOption("bp_card", "option-new");
    await pool.query("UPDATE catalog_blueprints SET status = 'draft'");
    await expect(services.sweepProductMeasures(context)).resolves.toMatchObject({ checked: 0 });
    await pool.query("UPDATE catalog_blueprints SET status = 'active'");
    const profiles = await pool.query("DELETE FROM catalog_product_measure_profiles");
    expect(profiles.rowCount).toBe(1);
    await expect(services.sweepProductMeasures(context)).resolves.toMatchObject({ checked: 0 });
  });

  it("checks nothing while the rows it reads are not current", async () => {
    const { services } = await setup(4);
    const answers = [true, false];
    const sourcesAreCurrent = vi.fn(async () => answers.shift() ?? false);

    await expect(services.sweepProductMeasures(context, { sourcesAreCurrent })).resolves.toMatchObject({ checked: 4 });

    // Asked again before the next page.
    expect(sourcesAreCurrent).toHaveBeenCalledTimes(2);
  });

  it("publishes again for every item a changed profile reaches", async () => {
    const { services, saveProfile } = await setup();
    await services.sweepProductMeasures(context);

    await saveProfile(0.07);
    await services.sweepProductMeasures(context);

    const after = await newestPublications();
    expect(after.size).toBe(120);
    for (const [item, publication] of after)
      expect(publication, item).toMatchObject({ event_type: resolvedType, stream_version: 2, weight: "0.07" });
  });

  it("corrects items whose form changed in events that no release read, and only those", async () => {
    const { services } = await setup(5);
    const profile = (form: string, unitWeightOunces: number) =>
      saveTestProfile(pool, {
        profileId: `p_${form}`,
        key: form,
        name: form,
        matchBlueprintId: "bp_sealed",
        matchFieldValues: [{ fieldId: "fld_form", value: form }],
        unitLengthInches: 5,
        unitWidthInches: 5,
        unitHeightInches: 3,
        unitWeightOunces,
        physicalFlags: ["rigid"],
        stackBehavior: "stackable-thickness",
        confidence: "measured",
      });
    await pool.query("DELETE FROM catalog_product_measure_profiles");
    await profile("booster-pack", 0.9);
    await profile("booster-box", 27);
    await pool.query(
      `INSERT INTO catalog_blueprints (blueprint_id, key, name, status, dimension_rules, canonical_dimension_order)
       VALUES ('bp_sealed', 'sealed', 'Sealed', 'active', '[]', '[]')`,
    );
    await pool.query("UPDATE catalog_items SET blueprint_id = 'bp_sealed'");
    const recordForm = (item: string, form: string) =>
      pool.query("UPDATE catalog_items SET field_values = $2 WHERE catalog_item_id = $1", [
        item,
        JSON.stringify([{ fieldId: "fld_form", value: form }]),
      ]);
    const forms = ["sealed-product", "booster-pack", "booster-pack", "booster-box", "sealed-product"];
    for (const [index, form] of forms.entries()) await recordForm(`cat_000${index + 1}`, form);
    // What the reaction published when each item was published.
    for (let item = 1; item <= 5; item += 1) await services.resolveCatalogItemMeasures(`cat_000${item}`, context);

    // Corrected afterwards, and nothing published for it: recorded late, from pack to box, and a pack that is several.
    await recordForm("cat_0001", "booster-box");
    await recordForm("cat_0002", "booster-box");
    await recordForm("cat_0003", "sealed-product");
    await expect(services.sweepProductMeasures(context)).resolves.toEqual({
      checked: 5,
      resolved: 3,
      failed: 0,
      lastError: null,
    });

    const newest = [...(await newestPublications()).values()].map(({ item, stream_version, weight }) => [
      item,
      stream_version,
      weight,
    ]);
    expect(newest).toEqual([
      ["cat_0001", 2, "27"],
      ["cat_0002", 2, "27"],
      ["cat_0003", 2, null],
      ["cat_0004", 1, "27"],
      ["cat_0005", 1, null],
    ]);
    await expect(services.sweepProductMeasures(context)).resolves.toMatchObject({ checked: 0 });
  });

  it("publishes again when only the precedence decides that another profile matches first", async () => {
    const { services } = await setup(3);
    await pool.query(
      `INSERT INTO catalog_product_measure_profiles
       SELECT (jsonb_populate_record(profile, jsonb_build_object(
         'profile_id', 'p_heavy', 'key', 'heavy', 'precedence', 200,
         'measure_snapshot', profile.measure_snapshot || '{"unitWeightOunces": 0.07}'::jsonb))).*
       FROM catalog_product_measure_profiles AS profile WHERE profile_id = 'p_card'`,
    );
    await services.sweepProductMeasures(context);
    expect((await newestPublications()).get("cat_0001")).toMatchObject({ stream_version: 1, weight: "0.064" });

    await pool.query("UPDATE catalog_product_measure_profiles SET precedence = 50 WHERE profile_id = 'p_heavy'");
    await expect(services.sweepProductMeasures(context)).resolves.toMatchObject({ checked: 3, resolved: 3 });
    expect((await newestPublications()).get("cat_0001")).toMatchObject({ stream_version: 2, weight: "0.07" });
  });

  it("starts again when a profile changes during the pass, so the pages before it get the change too", async () => {
    const { services, saveProfile } = await setup();
    const original = pool.query.bind(pool) as (...args: unknown[]) => Promise<unknown>;
    let pages = 0;
    const query = vi.spyOn(pool, "query").mockImplementation((async (...args: unknown[]) => {
      if (String(args[0]).includes("ORDER BY item.catalog_item_id") && ++pages === 2) await saveProfile(0.07);
      return original(...args);
    }) as never);
    await services.sweepProductMeasures(context);
    query.mockRestore();

    const after = await newestPublications();
    expect(after.get("cat_0050")).toMatchObject({ stream_version: 2, weight: "0.07" });
    expect(after.get("cat_0051")).toMatchObject({ stream_version: 1, weight: "0.07" });
    expect(after.get("cat_0120")).toMatchObject({ stream_version: 1, weight: "0.07" });
  });

  it("repairs only the items whose newest event is not a complete publication", async () => {
    const { eventStore, services } = await setup();
    await services.sweepProductMeasures(context);
    const large = await pool.query<{ products: ProductMeasureSnapshot[] }>(
      "SELECT payload -> 'products' AS products FROM event_store_events WHERE stream_id = 'catalog.product-measures-cat_0060'",
    );
    const inParts = await syntheticPublication(large.rows[0]!.products, 2, "cat_0060");
    await eventStore.appendToStream({
      streamId: "catalog.product-measures-cat_0060",
      expectedVersion: 1,
      context,
      events: [...inParts.parts, inParts.completion].map(({ type, data }) => ({
        eventType: type,
        payload: data as JsonObject,
      })),
    });
    await pool.query("DELETE FROM event_store_streams WHERE stream_id = 'catalog.product-measures-cat_0001'");
    await eventStore.appendToStream({
      streamId: "catalog.product-measures-cat_0002",
      expectedVersion: 1,
      context,
      events: [
        {
          eventType: productMeasurePublicationPartRecorded,
          payload: { catalogItemId: "cat_0002", partIndex: 0, products: [] },
        },
      ],
    });
    await eventStore.appendToStream({
      streamId: "catalog.product-measures-cat_0003",
      expectedVersion: 1,
      context,
      events: [
        {
          eventType: productMeasurePublicationCompleted,
          payload: { catalogItemId: "cat_0003", partCount: 1e30, productCount: 1, productsDigest: "0".repeat(64) },
        },
      ],
    });
    const events = await eventCount();

    // As a raised sweep version does: every item is checked once more.
    await pool.query("DELETE FROM catalog_product_measure_sweeps");
    await expect(services.sweepProductMeasures(context)).resolves.toMatchObject({ checked: 120, resolved: 3 });

    const repaired = await newestPublications();
    expect(repaired.get("cat_0001")).toMatchObject({ event_type: resolvedType, stream_version: 1 });
    expect(repaired.get("cat_0002")).toMatchObject({ event_type: resolvedType, stream_version: 3 });
    expect(repaired.get("cat_0003")).toMatchObject({ event_type: resolvedType, stream_version: 3 });
    expect(repaired.get("cat_0060")).toMatchObject({ event_type: productMeasurePublicationCompleted });
    expect(await eventCount()).toBe(events + 3);
  });

  it("finishes on an empty Catalog and on one that ends exactly at a page", async () => {
    const { services } = await setup(50);
    await services.sweepProductMeasures(context);
    expect(await eventCount()).toBe(50);
    expect(await sweeps()).toMatchObject({ bp_card: { after_item_id: "cat_0050", completed: true } });

    await pool.query("DELETE FROM catalog_items");
    await pool.query("DELETE FROM catalog_product_measure_sweeps");
    await expect(services.sweepProductMeasures(context)).resolves.toMatchObject({ checked: 0 });
    expect(await sweeps()).toMatchObject({ bp_card: { completed: true }, bp_large: { completed: true } });
  });
});
