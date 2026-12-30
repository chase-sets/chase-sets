import {
  composeModuleSchemaSql,
  createProjectionAwarePool,
  drainLocalProjectionHandlerSets,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import { createPgPool, createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { module as catalogModule } from "../../../index";
import { assertDraftIsUnused } from "../../../support/authoring-support/draft-archive";
import type { ProductMeasureProfileInput } from "../domain/profile";
import { createProductMeasureProfileRuntime, type ProductMeasureProfileChange } from "./profiles";
import { createProductMeasureRuntime } from "./runtime";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for Product Measure Profile database tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const context = {
  tenantId: "tnt_product_measures" as never,
  audit: { performedByUserId: "usr_operator" as never, forAccountId: "acc_operator" as never },
};

/** Not a card, and nothing in code knows it. */
const shirt: ProductMeasureProfileInput = {
  profileId: "pmp_shirt",
  key: "shirt",
  name: "Shirt",
  matchBlueprintId: "bpr_shirt",
  unitLengthInches: 12,
  unitWidthInches: 10,
  unitHeightInches: 1,
  unitWeightOunces: 6,
  physicalFlags: ["bendable"],
  stackBehavior: "stackable-height",
  confidence: "measured",
};
const mediumShirt: ProductMeasureProfileInput = {
  ...shirt,
  profileId: "pmp_shirt_medium",
  key: "shirt-medium",
  name: "Medium shirt",
  matchSelectedOptions: [{ dimensionId: "dim_size", optionId: "chc_m" }],
  precedence: 50,
  unitWeightOunces: 8,
};
const create = (profile: ProductMeasureProfileInput, acceptedProfileIds?: string[]): ProductMeasureProfileChange => ({
  profileId: profile.profileId,
  command: { type: "CreateProductMeasureProfile", profile },
  acceptedProfileIds,
});
const revise = (changes: Partial<ProductMeasureProfileInput>): ProductMeasureProfileChange => ({
  profileId: "pmp_shirt",
  command: { type: "ReviseProductMeasureProfile", changes },
});
const archive = (profileId = "pmp_shirt"): ProductMeasureProfileChange => ({
  profileId,
  command: { type: "ArchiveProductMeasureProfile" },
});

describeDb("Product Measure Profiles that operators manage", () => {
  let pool: PgTransactionalPool;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["catalog"], "catalog_measure_profiles");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pool = createPgPool(urls.catalog, { max: 4 });
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas({ catalog: pool });
    await pool.query(composeModuleSchemaSql(catalogModule));
  });

  afterAll(async () => closeMultiContextTestPools({ catalog: pool }));

  async function setup() {
    await pool.query(
      `INSERT INTO catalog_dimensions (dimension_id, key, name, status) VALUES ('dim_size', 'size', 'Size', 'active')`,
    );
    await pool.query(
      `INSERT INTO catalog_dimension_options (option_id, dimension_id, code)
       VALUES ('chc_s', 'dim_size', 's'), ('chc_m', 'dim_size', 'm')`,
    );
    await pool.query(
      `INSERT INTO catalog_categories (category_id, key, name, status)
       VALUES ('ctg_tops', 'tops', 'Tops', 'active'), ('ctg_old', 'old', 'Old', 'archived')`,
    );
    await pool.query(
      `INSERT INTO catalog_fields (field_id, key, name, status) VALUES ('fld_fabric', 'fabric', 'Fabric', 'active')`,
    );
    await pool.query(
      `INSERT INTO catalog_blueprints (blueprint_id, key, name, status, dimension_rules, canonical_dimension_order)
       VALUES ('bpr_shirt', 'shirt', 'Shirt', 'active', $1, '["dim_size"]'),
         ('bpr_plush', 'plush', 'Plush', 'draft', '[]', '[]')`,
      [JSON.stringify([{ dimensionId: "dim_size", required: true, allowedOptionIds: ["chc_s", "chc_m"] }])],
    );
    await pool.query(
      `INSERT INTO catalog_items (catalog_item_id, status, blueprint_id, category_ids, field_values)
       VALUES ('cat_1', 'active', 'bpr_shirt', '["ctg_tops"]', '[{"fieldId":"fld_fabric","value":"wool"}]'),
         ('cat_2', 'active', 'bpr_shirt', '["ctg_tops"]', '[{"fieldId":"fld_fabric","value":"cotton"}]'),
         ('cat_3', 'active', 'bpr_shirt', '[]', '[]'),
         ('cat_4', 'draft', 'bpr_shirt', '[]', '[]')`,
    );
    const deps = {
      db: pool,
      eventStore: createPostgresEventStore({ pool }),
      checkpointStore: { loadCheckpoint: async () => ZERO_GLOBAL_POSITION, saveCheckpoint: async () => undefined },
    };
    const measures = createProductMeasureRuntime(deps);
    return {
      profiles: createProductMeasureProfileRuntime(deps),
      sweep: async () => (await measures.sweepProductMeasures(context)).checked,
    };
  }

  async function sizes() {
    // What each item's newest event tells the other contexts.
    const { rows } = await pool.query<{ product_id: string; version: string }>(
      `SELECT product ->> 'productId' AS product_id, product ->> 'measureVersion' AS version
       FROM (
         SELECT DISTINCT ON (stream_id) payload FROM event_store_events
         WHERE event_type = 'catalog.catalog-item.product-measures-resolved'
         ORDER BY stream_id, stream_version DESC
       ) AS newest
       CROSS JOIN LATERAL jsonb_array_elements(newest.payload -> 'products') AS product
       ORDER BY product_id`,
    );
    return Object.fromEntries(
      rows.map((row) => [row.product_id.replace("::dim_size:chc_", " "), row.version] as const),
    );
  }
  async function profileRows() {
    const { rows } = await pool.query<{ profile_id: string; name: string; status: string; weight: string }>(
      `SELECT profile_id, name, status, measure_snapshot ->> 'unitWeightOunces' AS weight
       FROM catalog_product_measure_profiles ORDER BY profile_id`,
    );
    return rows;
  }
  async function profileEvents() {
    const { rows } = await pool.query<{ type: string; by: string }>(
      `SELECT replace(event_type, 'catalog.product-measure-profile.', '') AS type, performed_by_user_id AS by
       FROM event_store_events WHERE event_type LIKE 'catalog.product-measure-profile.%' ORDER BY global_position`,
    );
    return rows;
  }

  it("sizes a new kind of product, corrects it and takes the size away again", async () => {
    const { profiles, sweep } = await setup();
    const gained = { matchedItems: 3, itemsGainingMeasure: 3, itemsLosingMeasure: 0, alsoMatchedBy: [], moves: [] };

    await expect(profiles.previewProfile(create(shirt))).resolves.toMatchObject({ version: 0, impact: gained });
    expect(await profileRows()).toEqual([]);
    expect(await profileEvents()).toEqual([]);

    await expect(profiles.changeProfile(create(shirt), context)).resolves.toMatchObject({
      version: 1,
      state: { status: "active", measureRevision: 1 },
      impact: gained,
    });
    await sweep();
    const sized = (version: string) =>
      Object.fromEntries(["1", "2", "3"].flatMap((item) => ["m", "s"].map((size) => [`cat_${item} ${size}`, version])));
    expect(await sizes()).toEqual(sized("shirt:v1"));

    await profiles.changeProfile(revise({ name: "T-shirt" }), context);
    expect(await sweep()).toBe(0);
    await profiles.changeProfile(revise({ unitWeightOunces: 7, confidence: "provider" }), context);
    expect(await sweep()).toBe(3);
    expect(await sizes()).toEqual(sized("shirt:v2"));

    await expect(profiles.changeProfile(archive(), context)).resolves.toMatchObject({
      version: 4,
      impact: { matchedItems: 0, itemsLosingMeasure: 3 },
    });
    expect(await sweep()).toBe(3);
    expect(await sizes()).toEqual({});
    expect(await profileEvents()).toEqual(
      ["created", "revised", "revised", "archived"].map((type) => ({ type, by: "usr_operator" })),
    );
  });

  it("sizes an item of a Blueprint that an operator made for a new kind of product", async () => {
    const services = catalogModule.createServices(createProjectionAwarePool(pool), {});
    const project = () => drainLocalProjectionHandlerSets("catalog", pool, services.projectors);
    const text = (en: string) => ({ defaultLocale: "en" as const, values: { en } });
    const blueprint = { streamId: "catalog.blueprint-bpr_mug", context };
    const template = { streamId: "catalog.display-template-dtp_mug", context };
    const item = { streamId: "catalog.item-cat_mug", context };

    await services.blueprints.commandHandler({
      ...blueprint,
      command: {
        type: "CreateBlueprint",
        blueprintId: "bpr_mug" as never,
        key: "mug",
        name: text("Mug"),
        description: text("A mug"),
      },
    });
    await services.blueprints.commandHandler({ ...blueprint, command: { type: "PublishBlueprint" } });
    await project();
    await services.displayTemplates.commandHandler({
      ...template,
      command: {
        type: "CreateDisplayTemplate",
        displayTemplateId: "dtp_mug" as never,
        key: "mug",
        name: text("Mug"),
        description: text("A mug"),
        target: { kind: "blueprint", id: "bpr_mug" },
        priority: 10,
        titleTemplate: "{item.title}",
        subtitleTemplate: null,
      },
    });
    await services.displayTemplates.commandHandler({ ...template, command: { type: "PublishDisplayTemplate" } });
    await project();
    await services.items.commandHandler({
      ...item,
      command: {
        type: "CreateCatalogItem",
        itemId: "cat_mug" as never,
        title: text("Blue mug"),
        subtitle: null,
        description: text("A blue mug"),
      },
    });
    await services.items.commandHandler({
      ...item,
      command: { type: "AssignBlueprintToCatalogItem", blueprintId: "bpr_mug" as never },
    });
    await project();
    await services.items.commandHandler({ ...item, command: { type: "PublishCatalogItem" } });
    await project();

    await services.productMeasures.sweepProductMeasures(context);
    expect(await sizes()).toEqual({});
    const mug = { ...shirt, profileId: "pmp_mug", key: "mug", name: "Mug", matchBlueprintId: "bpr_mug" };
    await expect(services.productMeasureProfiles.changeProfile(create(mug), context)).resolves.toMatchObject({
      impact: { matchedItems: 1, itemsGainingMeasure: 1 },
    });
    await services.productMeasures.sweepProductMeasures(context);
    expect(Object.values(await sizes())).toEqual(["mug:v1"]);
  });

  it("saves nothing when a change is refused", async () => {
    const { profiles } = await setup();
    await profiles.changeProfile(create(shirt), context);
    const rows = await profileRows();
    await expect(profiles.changeProfile(revise({ unitWeightOunces: 7 }), context)).rejects.toThrow("confidence");
    await expect(profiles.changeProfile(create({ ...shirt, profileId: "pmp_other" }), context)).rejects.toThrow(
      `key "shirt" belongs to "Shirt" (pmp_shirt)`,
    );
    expect(await profileRows()).toEqual(rows);
    expect(await profileEvents()).toHaveLength(1);
  });

  it("moves products to another profile only when the caller names it", async () => {
    const { profiles, sweep } = await setup();
    await profiles.changeProfile(create(shirt), context);

    await expect(profiles.previewProfile(create(mediumShirt))).resolves.toMatchObject({
      impact: {
        matchedItems: 3,
        itemsGainingMeasure: 0,
        alsoMatchedBy: [{ profileId: "pmp_shirt", precedence: 100, items: 3 }],
        moves: [{ from: { profileId: "pmp_shirt" }, to: { profileId: "pmp_shirt_medium" }, items: 3 }],
      },
    });
    await expect(profiles.changeProfile(create(mediumShirt), context)).rejects.toThrow(
      `3 from "Shirt" (pmp_shirt) to "Medium shirt" (pmp_shirt_medium)`,
    );
    expect(await profileRows()).toHaveLength(1);

    await profiles.changeProfile(create(mediumShirt, ["pmp_shirt"]), context);
    await sweep();
    expect(await sizes()).toMatchObject({ "cat_1 m": "shirt-medium:v1", "cat_1 s": "shirt:v1" });

    await expect(profiles.changeProfile(archive("pmp_shirt_medium"), context)).rejects.toThrow("would move items");
    await profiles.changeProfile({ ...archive("pmp_shirt_medium"), acceptedProfileIds: ["pmp_shirt"] }, context);
    await sweep();
    expect(await sizes()).toMatchObject({ "cat_1 m": "shirt:v1", "cat_1 s": "shirt:v1" });
  });

  it("counts the items that have the Field value or the Category", async () => {
    const { profiles } = await setup();
    const matched = async (match: Partial<ProductMeasureProfileInput>) =>
      (await profiles.previewProfile(create({ ...shirt, ...match }))).impact.matchedItems;
    expect(await matched({ matchFieldValues: [{ fieldId: "fld_fabric", value: "wool" }] })).toBe(1);
    expect(await matched({ matchBlueprintId: null, matchCategoryIds: ["ctg_tops"] })).toBe(2);
  });

  it("refuses to name records that do not exist or are archived, but keeps those a profile already names", async () => {
    const { profiles } = await setup();
    await expect(
      profiles.changeProfile(
        create({
          ...shirt,
          matchBlueprintId: "bpr_none",
          matchCategoryIds: ["ctg_tops", "ctg_old"],
          matchFieldValues: [{ fieldId: "fld_none", value: "wool" }],
          matchSelectedOptions: [{ dimensionId: "dim_size", optionId: "chc_none" }],
        }),
        context,
      ),
    ).rejects.toThrow("Blueprint bpr_none, Category ctg_old, Field fld_none, Option chc_none of Dimension dim_size");

    await profiles.changeProfile(create({ ...shirt, matchCategoryIds: ["ctg_tops"] }), context);
    await pool.query("UPDATE catalog_categories SET status = 'archived'");
    await profiles.changeProfile(revise({ name: "T-shirt" }), context);
    await expect(profiles.changeProfile(revise({ matchCategoryIds: ["ctg_old"] }), context)).rejects.toThrow("ctg_old");
  });

  // The database returns the members of a stored profile in its own order.
  const matched: ProductMeasureProfileInput = {
    ...shirt,
    matchSelectedOptions: [{ dimensionId: "dim_size", optionId: "chc_m" }],
    matchFieldValues: [{ fieldId: "fld_fabric", value: "wool" }],
  };

  it.each([
    ["a Blueprint", shirt],
    ["an Option and a Field value", matched],
  ])("stores a profile that names %s once when the same request comes twice", async (_, profile) => {
    const { profiles } = await setup();
    await profiles.changeProfile(create(profile), context);

    await expect(profiles.changeProfile(create(profile), context)).resolves.toMatchObject({ version: 1 });
    await expect(profiles.changeProfile(create({ ...profile, name: "Other" }), context)).rejects.toThrow(
      "already exists with other values",
    );
    expect(await profileEvents()).toEqual([{ type: "created", by: "usr_operator" }]);
  });

  it.each([
    ["a Blueprint", shirt],
    ["an Option and a Field value", matched],
  ])("stores nothing for a change that leaves a profile that names %s as it is", async (_, profile) => {
    const { profiles } = await setup();
    await profiles.changeProfile(create(profile), context);
    const { profileId: _id, key: _key, ...same } = profile;

    await expect(profiles.changeProfile(revise(same), context)).resolves.toMatchObject({
      version: 1,
      state: { measureRevision: 1 },
    });
    expect(await profileEvents()).toEqual([{ type: "created", by: "usr_operator" }]);
  });

  it("renames a profile whose Dimension and Field were archived, but refuses to name another Option of it", async () => {
    const { profiles } = await setup();
    await profiles.changeProfile(create(matched), context);
    await pool.query("UPDATE catalog_dimensions SET status = 'archived'");
    await pool.query("UPDATE catalog_fields SET status = 'archived'");

    await expect(profiles.changeProfile(revise({ name: "T-shirt" }), context)).resolves.toMatchObject({
      version: 2,
      state: { measureRevision: 1, profile: { name: "T-shirt" } },
    });
    await expect(
      profiles.changeProfile(
        revise({ matchSelectedOptions: [{ dimensionId: "dim_size", optionId: "chc_s" }] }),
        context,
      ),
    ).rejects.toThrow("Option chc_s of Dimension dim_size");
  });

  it("lets one of two callers have a key", async () => {
    const { profiles } = await setup();
    const results = await Promise.allSettled(
      ["pmp_a", "pmp_b"].map((profileId) =>
        profiles.changeProfile(create({ ...shirt, profileId }, ["pmp_a", "pmp_b"]), context),
      ),
    );
    expect(results.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await profileRows()).toHaveLength(1);
  });

  it("seeds what never existed and leaves an operator's changes alone", async () => {
    const { profiles } = await setup();
    const seeds = [shirt, { ...mediumShirt, matchBlueprintId: "bpr_later" }];
    await profiles.seedProfiles(seeds, context);
    await profiles.changeProfile(revise({ unitWeightOunces: 7, confidence: "measured" }), context);
    await profiles.changeProfile(archive("pmp_shirt_medium"), context);
    const kept = [
      { profile_id: "pmp_shirt", name: "Shirt", status: "active", weight: "7" },
      { profile_id: "pmp_shirt_medium", name: "Medium shirt", status: "archived", weight: "8" },
    ];

    await profiles.seedProfiles(seeds, context);
    expect(await profileRows()).toEqual(kept);
    expect(await profileEvents()).toHaveLength(4);

    // An older release seeds by writing the rows.
    await pool.query(
      `UPDATE catalog_product_measure_profiles
       SET status = 'active', measure_snapshot = measure_snapshot || '{"unitWeightOunces": 1}'`,
    );
    await profiles.seedProfiles(seeds, context);
    expect(await profileRows()).toEqual(kept);
    expect(await profileEvents()).toHaveLength(4);
  });

  it("keeps a draft that a profile uses from being archived, however the profile matches", async () => {
    const { profiles } = await setup();
    const plush = {
      ...shirt,
      matchBlueprintId: "bpr_plush",
      matchFieldValues: [{ fieldId: "fld_fabric", value: "wool" }],
    };
    await profiles.changeProfile(create(plush), context);
    await expect(assertDraftIsUnused(pool, "blueprint", "bpr_plush")).rejects.toThrow(
      'product measure profile "Shirt"',
    );
    await profiles.changeProfile(archive(), context);
    await expect(assertDraftIsUnused(pool, "blueprint", "bpr_plush")).resolves.toBeUndefined();
  });
});
