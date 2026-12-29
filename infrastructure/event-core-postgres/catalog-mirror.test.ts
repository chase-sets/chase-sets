import { describe, expect, it } from "vitest";
import type { TransportEvent } from "@chase-sets/event-core/transport";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import type { PgQueryable } from "./types";
import {
  asArray,
  asStringArray,
  buildCatalogMirrorProjectionHandlers,
  buildVersionSchema,
  catalogMirrorTables,
  coerceDimensionOptionLabel,
  type CatalogMirrorSpec,
} from "./catalog-mirror";
import { createCatalogMirrorReplayDb } from "./catalog-mirror-replay";

function event(
  type: string,
  data: Record<string, unknown>,
  streamId = "catalog.item-cat_1",
  recordedAt = "2026-05-09T00:00:00.000Z",
): TransportEvent {
  return buildTransportEvent(type, data, {
    id: "evt_1",
    streamId,
    tenantId: "tnt_1",
    audit: { performedByUserId: "usr_1", forAccountId: "acc_1" },
    timing: { occurredAt: recordedAt, recordedAt },
  });
}

const CORE_EVENT_TYPES = [
  "catalog.catalog-item.created",
  "catalog.catalog-item.blueprint-assigned",
  "catalog.catalog-item.published",
  "catalog.catalog-item.retired",
  "catalog.catalog-item.archived",
  "catalog.blueprint.created",
  "catalog.blueprint.revised",
  "catalog.blueprint.dimensions-set",
  "catalog.blueprint.product-resolution-rules-set",
  "catalog.blueprint.published",
  "catalog.dimension.created",
  "catalog.dimension.revised",
  "catalog.dimension.option-added",
  "catalog.dimension.option-revised",
];

function withQueryConcurrencyProbe(db: PgQueryable): { db: PgQueryable; getMaxActiveQueryCount: () => number } {
  let activeQueryCount = 0;
  let maxActiveQueryCount = 0;

  return {
    db: {
      query: (async (sql: string, values?: readonly unknown[]) => {
        activeQueryCount += 1;
        maxActiveQueryCount = Math.max(maxActiveQueryCount, activeQueryCount);
        try {
          await Promise.resolve();
          return await db.query(sql, values);
        } finally {
          activeQueryCount -= 1;
        }
      }) as PgQueryable["query"],
    },
    getMaxActiveQueryCount: () => maxActiveQueryCount,
  };
}

describe("catalog mirror primitives", () => {
  it.each([
    { value: [1, 2], expected: [1, 2] },
    { value: "nope", expected: [] },
    { value: null, expected: [] },
  ])("coerces $value to an array", ({ value, expected }) => {
    expect(asArray(value)).toEqual(expected);
  });

  it("filters non-string entries from string arrays", () => {
    expect(asStringArray(["a", 1, null, "b"])).toEqual(["a", "b"]);
  });

  it.each([
    {
      name: "locale entry arrays",
      value: [
        { locale: "en", value: "Near Mint" },
        { locale: "ja", value: "ほぼ新品" },
        "junk",
        { locale: 7, value: "skipped" },
      ],
      expected: { defaultLocale: "en", values: { en: "Near Mint", ja: "ほぼ新品" } },
    },
    {
      name: "localized text maps",
      value: { defaultLocale: "en", values: { en: "Near Mint" } },
      expected: { defaultLocale: "en", values: { en: "Near Mint" } },
    },
    {
      name: "plain strings",
      value: "Near Mint",
      expected: { defaultLocale: "en", values: { en: "Near Mint" } },
    },
  ])("coerces dimension option labels from $name", ({ value, expected }) => {
    expect(coerceDimensionOptionLabel(value)).toEqual(expected);
  });

  it("derives the four mirror table names from the prefix", () => {
    expect(catalogMirrorTables("checkout_catalog")).toEqual({
      items: "checkout_catalog_items",
      blueprints: "checkout_catalog_blueprints",
      dimensions: "checkout_catalog_dimensions",
      dimensionOptions: "checkout_catalog_dimension_options",
    });
  });

  it("rejects table prefixes that are not SQL identifiers", () => {
    expect(() => catalogMirrorTables("checkout; DROP TABLE")).toThrowError(/Invalid SQL identifier/);
  });
});

describe("buildCatalogMirrorProjectionHandlers", () => {
  it.each([
    {
      name: "core spec",
      spec: { tablePrefix: "checkout_catalog" } satisfies CatalogMirrorSpec,
      expected: [...CORE_EVENT_TYPES],
    },
    {
      name: "metadata-revised opt-in",
      spec: {
        tablePrefix: "checkout_catalog",
        optionalHandlers: { metadataRevised: true },
      } satisfies CatalogMirrorSpec,
      expected: [...CORE_EVENT_TYPES, "catalog.catalog-item.metadata-revised"],
    },
    {
      name: "display-identity-resolved opt-in",
      spec: {
        tablePrefix: "inventory_catalog",
        optionalHandlers: { displayIdentityResolved: true },
      } satisfies CatalogMirrorSpec,
      expected: [...CORE_EVENT_TYPES, "catalog.catalog-item.display-identity-resolved"],
    },
  ])("emits exactly the declared handler map for the $name", ({ spec, expected }) => {
    const replayDb = createCatalogMirrorReplayDb(spec.tablePrefix);
    const handlers = buildCatalogMirrorProjectionHandlers(replayDb.db, spec);

    expect(Object.keys(handlers).sort()).toEqual([...expected].sort());
  });

  it("rejects status transitions that are not safe SQL literals", () => {
    const replayDb = createCatalogMirrorReplayDb("checkout_catalog");

    expect(() =>
      buildCatalogMirrorProjectionHandlers(replayDb.db, {
        tablePrefix: "checkout_catalog",
        itemStatusTransitions: { retired: "x'; DROP TABLE" },
      }),
    ).toThrowError(/Invalid catalog mirror status/);
  });

  it.each([
    { transition: "published", eventType: "catalog.catalog-item.published", status: "live" },
    { transition: "retired", eventType: "catalog.catalog-item.retired", status: "retired" },
    { transition: "archived", eventType: "catalog.catalog-item.archived", status: "gone" },
  ])("writes the declared $transition status transition", async ({ transition, eventType, status }) => {
    const replayDb = createCatalogMirrorReplayDb("marketplace_catalog");
    const handlers = buildCatalogMirrorProjectionHandlers(replayDb.db, {
      tablePrefix: "marketplace_catalog",
      itemStatusTransitions: { [transition]: status },
    });

    await handlers["catalog.catalog-item.created"]!(
      event("catalog.catalog-item.created", { itemId: "cat_1", title: "Item", subtitle: null }),
    );
    await handlers[eventType]!(event(eventType, {}));

    expect(replayDb.snapshotState().items.cat_1).toMatchObject({ status });
    const statusEffect = replayDb.effects.find((effect) => effect.sql.includes("SET status = $2"));
    expect(statusEffect).toMatchObject({ params: ["cat_1", status, expect.any(String)] });
    expect(statusEffect?.sql).not.toContain(`'${status}'`);
  });

  it("projects created items with resolved localized display text", async () => {
    const replayDb = createCatalogMirrorReplayDb("checkout_catalog");
    const handlers = buildCatalogMirrorProjectionHandlers(replayDb.db, { tablePrefix: "checkout_catalog" });

    await handlers["catalog.catalog-item.created"]!(
      event("catalog.catalog-item.created", {
        itemId: "cat_1",
        languageCode: "ja",
        title: { defaultLocale: "en", values: { en: "Charizard", ja: "リザードン" } },
        subtitle: { defaultLocale: "en", values: { en: "Japanese Base Set", ja: "拡張パック" } },
      }),
    );

    expect(replayDb.snapshotState().items.cat_1).toMatchObject({
      catalog_item_id: "cat_1",
      language_code: "ja",
      title: "Charizard",
      subtitle: "Japanese Base Set",
      status: "draft",
    });
  });

  it("refreshes the product schema on publish only when the spec opts in", async () => {
    for (const refreshProductSchemaOnItemPublished of [false, true]) {
      const replayDb = createCatalogMirrorReplayDb("inventory_catalog");
      const handlers = buildCatalogMirrorProjectionHandlers(replayDb.db, {
        tablePrefix: "inventory_catalog",
        refreshProductSchemaOnItemPublished,
      });

      await handlers["catalog.catalog-item.created"]!(
        event("catalog.catalog-item.created", { itemId: "cat_1", title: "Item", subtitle: null }),
      );
      const effectCountBefore = replayDb.effects.length;
      await handlers["catalog.catalog-item.published"]!(event("catalog.catalog-item.published", {}));

      const publishEffects = replayDb.effects.slice(effectCountBefore).map((effect) => effect.sql);
      expect(publishEffects.some((sql) => sql.includes("SET product_schema"))).toBe(
        refreshProductSchemaOnItemPublished,
      );
    }
  });

  it("seeds blueprint draft status on upsert only when the spec opts in", async () => {
    const withStatus = createCatalogMirrorReplayDb("checkout_catalog");
    const withStatusHandlers = buildCatalogMirrorProjectionHandlers(withStatus.db, {
      tablePrefix: "checkout_catalog",
    });
    await withStatusHandlers["catalog.blueprint.created"]!(
      event("catalog.blueprint.created", { blueprintId: "bp_1", name: "Blueprint" }, "catalog.blueprint-bp_1"),
    );
    await withStatusHandlers["catalog.blueprint.revised"]!(
      event("catalog.blueprint.revised", { name: "Blueprint v2" }, "catalog.blueprint-bp_1"),
    );

    expect(withStatus.effects[0]!.sql).toContain("'draft'");
    expect(withStatus.effects[1]!.sql).toContain("COALESCE((SELECT status FROM checkout_catalog_blueprints");

    const withoutStatus = createCatalogMirrorReplayDb("inventory_catalog");
    const withoutStatusHandlers = buildCatalogMirrorProjectionHandlers(withoutStatus.db, {
      tablePrefix: "inventory_catalog",
      blueprintDraftStatusOnUpsert: false,
    });
    await withoutStatusHandlers["catalog.blueprint.created"]!(
      event("catalog.blueprint.created", { blueprintId: "bp_1", name: "Blueprint" }, "catalog.blueprint-bp_1"),
    );
    await withoutStatusHandlers["catalog.blueprint.revised"]!(
      event("catalog.blueprint.revised", { name: "Blueprint v2" }, "catalog.blueprint-bp_1"),
    );

    for (const effect of withoutStatus.effects.filter((entry) => entry.sql.startsWith("INSERT INTO"))) {
      expect(effect.sql).not.toContain("status");
    }
  });

  it.each([
    { name: "opt-out", blueprintDraftStatusOnUpsert: false },
    { name: "default", blueprintDraftStatusOnUpsert: undefined },
  ])(
    "publishes a blueprint with $name status behavior and refreshes assigned items",
    async ({ blueprintDraftStatusOnUpsert }) => {
      const replayDb = createCatalogMirrorReplayDb("mirror_catalog");
      const handlers = buildCatalogMirrorProjectionHandlers(replayDb.db, {
        tablePrefix: "mirror_catalog",
        blueprintDraftStatusOnUpsert,
      });
      await handlers["catalog.blueprint.created"]!(
        event("catalog.blueprint.created", { blueprintId: "bp_1", name: "Card" }, "catalog.blueprint-bp_1"),
      );
      await handlers["catalog.catalog-item.created"]!(
        event("catalog.catalog-item.created", { itemId: "cat_1", title: "Card" }),
      );
      await handlers["catalog.catalog-item.blueprint-assigned"]!(
        event("catalog.catalog-item.blueprint-assigned", { blueprintId: "bp_1" }),
      );
      const effectCountBefore = replayDb.effects.length;
      const publishedAt = "2026-05-10T12:00:00.000Z";
      await handlers["catalog.blueprint.published"]!(
        event("catalog.blueprint.published", {}, "catalog.blueprint-bp_1", publishedAt),
      );
      const effects = replayDb.effects.slice(effectCountBefore);
      expect(effects[0]).toEqual({
        sql: `UPDATE mirror_catalog_blueprints SET ${blueprintDraftStatusOnUpsert === false ? "" : "status = 'active', "}updated_at = $2 WHERE blueprint_id = $1`,
        params: ["bp_1", publishedAt],
      });
      if (blueprintDraftStatusOnUpsert === false) {
        expect(effects.every(({ sql }) => !/\bstatus\b/.test(sql))).toBe(true);
      } else {
        expect(replayDb.snapshotState().blueprints.bp_1).toMatchObject({ status: "active", updated_at: publishedAt });
      }
      expect(effects.at(-1)).toEqual({
        sql: "UPDATE mirror_catalog_items SET product_schema = $2::jsonb, updated_at = mirror_catalog_items.updated_at WHERE blueprint_id = $1 AND product_schema IS DISTINCT FROM $2::jsonb",
        params: ["bp_1", JSON.stringify({ canonicalDimensionOrder: [], dimensions: [] })],
      });
      expect(replayDb.snapshotState().items.cat_1).toMatchObject({
        blueprint_id: "bp_1",
        updated_at: "2026-05-09T00:00:00.000Z",
      });
    },
  );

  it("cascades blueprint and dimension changes into item product schemas", async () => {
    const replayDb = createCatalogMirrorReplayDb("checkout_catalog");
    const handlers = buildCatalogMirrorProjectionHandlers(replayDb.db, { tablePrefix: "checkout_catalog" });

    await handlers["catalog.dimension.created"]!(
      event(
        "catalog.dimension.created",
        { dimensionId: "dim_condition", name: "Condition" },
        "catalog.dimension-dim_condition",
      ),
    );
    await handlers["catalog.dimension.option-added"]!(
      event(
        "catalog.dimension.option-added",
        { optionId: "opt_nm", code: "NM", label: [{ locale: "en", value: "Near Mint" }] },
        "catalog.dimension-dim_condition",
      ),
    );
    await handlers["catalog.catalog-item.created"]!(
      event("catalog.catalog-item.created", { itemId: "cat_1", title: "Charizard", subtitle: null }),
    );
    await handlers["catalog.blueprint.created"]!(
      event("catalog.blueprint.created", { blueprintId: "bp_1", name: "Card" }, "catalog.blueprint-bp_1"),
    );
    await handlers["catalog.blueprint.dimensions-set"]!(
      event(
        "catalog.blueprint.dimensions-set",
        {
          dimensionRules: [{ dimensionId: "dim_condition", required: true, allowedOptionIds: ["opt_nm", "opt_gone"] }],
        },
        "catalog.blueprint-bp_1",
      ),
    );
    await handlers["catalog.catalog-item.blueprint-assigned"]!(
      event("catalog.catalog-item.blueprint-assigned", { blueprintId: "bp_1" }),
    );

    const productSchema = JSON.parse(String(replayDb.snapshotState().items.cat_1!.product_schema));
    expect(productSchema).toEqual({
      canonicalDimensionOrder: [],
      dimensions: [
        {
          dimensionId: "dim_condition",
          dimensionName: "Condition",
          required: true,
          appliesWhen: [],
          allowedOptions: [
            {
              optionId: "opt_nm",
              code: "NM",
              label_i18n: { defaultLocale: "en", values: { en: "Near Mint" } },
              label: "Near Mint",
            },
            {
              optionId: "opt_gone",
              code: "opt_gone",
              label_i18n: { defaultLocale: "en", values: { en: "opt_gone" } },
              label: "opt_gone",
            },
          ],
        },
      ],
    });

    await handlers["catalog.dimension.option-added"]!(
      event(
        "catalog.dimension.option-added",
        { optionId: "opt_new", code: "NEW", label: "New" },
        "catalog.dimension-dim_condition",
      ),
    );
    await handlers["catalog.blueprint.dimensions-set"]!(
      event(
        "catalog.blueprint.dimensions-set",
        {
          dimensionRules: [
            { dimensionId: "dim_condition", required: true, allowedOptionIds: ["opt_nm", "opt_gone", "opt_new"] },
          ],
        },
        "catalog.blueprint-bp_1",
      ),
    );

    const widened = JSON.parse(String(replayDb.snapshotState().items.cat_1!.product_schema));
    const allowed = widened.dimensions[0].allowedOptions;
    expect(allowed.slice(0, 2)).toEqual(productSchema.dimensions[0].allowedOptions);
    expect(allowed.slice(2)).toMatchObject([{ optionId: "opt_new", code: "NEW", label: "New" }]);
  });

  it("tells an item's schema when an option applies, until an event says otherwise", async () => {
    const replayDb = createCatalogMirrorReplayDb("checkout_catalog");
    const handlers = buildCatalogMirrorProjectionHandlers(replayDb.db, { tablePrefix: "checkout_catalog" });
    const stream = "catalog.dimension-dim_grade";
    const option = { optionId: "opt_half", code: "9.5", label: "9.5" };
    await handlers["catalog.dimension.option-added"]!(
      event(
        "catalog.dimension.option-added",
        { ...option, appliesWhen: [{ dimensionId: "dim_company", optionIds: ["opt_bgs"] }, { dimensionId: "dim_x" }] },
        stream,
      ),
    );
    await handlers["catalog.catalog-item.created"]!(
      event("catalog.catalog-item.created", { itemId: "cat_1", title: "Charizard", subtitle: null }),
    );
    await handlers["catalog.blueprint.created"]!(
      event("catalog.blueprint.created", { blueprintId: "bp_1", name: "Card" }, "catalog.blueprint-bp_1"),
    );
    await handlers["catalog.blueprint.dimensions-set"]!(
      event(
        "catalog.blueprint.dimensions-set",
        { dimensionRules: [{ dimensionId: "dim_grade", required: true, allowedOptionIds: ["opt_half"] }] },
        "catalog.blueprint-bp_1",
      ),
    );
    await handlers["catalog.catalog-item.blueprint-assigned"]!(
      event("catalog.catalog-item.blueprint-assigned", { blueprintId: "bp_1" }),
    );
    const offered = () =>
      JSON.parse(String(replayDb.snapshotState().items.cat_1!.product_schema)).dimensions[0].allowedOptions[0];
    const revise = (data: object) =>
      handlers["catalog.dimension.option-revised"]!(
        event("catalog.dimension.option-revised", { ...option, ...data }, stream),
      );
    const clauses = [
      { dimensionId: "dim_company", optionIds: ["opt_bgs"] },
      { dimensionId: "dim_x", optionIds: [] },
    ];

    expect(offered().appliesWhen).toEqual(clauses);
    await revise({ label: "Nine and a half" });
    expect(offered()).toMatchObject({ label: "Nine and a half", appliesWhen: clauses });
    await revise({ appliesWhen: [] });
    expect(offered()).not.toHaveProperty("appliesWhen");
  });

  it("refreshes only items assigned to blueprints affected by dimension and option changes", async () => {
    const replayDb = createCatalogMirrorReplayDb("checkout_catalog");
    const handlers = buildCatalogMirrorProjectionHandlers(replayDb.db, { tablePrefix: "checkout_catalog" });

    await handlers["catalog.dimension.created"]!(
      event(
        "catalog.dimension.created",
        { dimensionId: "dim_condition", name: "Condition" },
        "catalog.dimension-dim_condition",
      ),
    );
    await handlers["catalog.dimension.created"]!(
      event(
        "catalog.dimension.created",
        { dimensionId: "dim_language", name: "Language" },
        "catalog.dimension-dim_language",
      ),
    );
    await handlers["catalog.dimension.option-added"]!(
      event(
        "catalog.dimension.option-added",
        { optionId: "opt_nm", code: "NM", label: "Near Mint" },
        "catalog.dimension-dim_condition",
      ),
    );
    await handlers["catalog.dimension.option-added"]!(
      event(
        "catalog.dimension.option-added",
        { optionId: "opt_en", code: "EN", label: "English" },
        "catalog.dimension-dim_language",
      ),
    );
    await handlers["catalog.catalog-item.created"]!(
      event("catalog.catalog-item.created", { itemId: "cat_affected", title: "Affected", subtitle: null }),
    );
    await handlers["catalog.catalog-item.created"]!(
      event("catalog.catalog-item.created", { itemId: "cat_unaffected", title: "Unaffected", subtitle: null }),
    );
    await handlers["catalog.blueprint.created"]!(
      event(
        "catalog.blueprint.created",
        { blueprintId: "bp_condition", name: "Condition Card" },
        "catalog.blueprint-bp_condition",
      ),
    );
    await handlers["catalog.blueprint.created"]!(
      event(
        "catalog.blueprint.created",
        { blueprintId: "bp_language", name: "Language Card" },
        "catalog.blueprint-bp_language",
      ),
    );
    await handlers["catalog.blueprint.dimensions-set"]!(
      event(
        "catalog.blueprint.dimensions-set",
        {
          dimensionRules: [{ dimensionId: "dim_condition", required: true, allowedOptionIds: ["opt_nm"] }],
        },
        "catalog.blueprint-bp_condition",
      ),
    );
    await handlers["catalog.blueprint.dimensions-set"]!(
      event(
        "catalog.blueprint.dimensions-set",
        {
          dimensionRules: [{ dimensionId: "dim_language", required: true, allowedOptionIds: ["opt_en"] }],
        },
        "catalog.blueprint-bp_language",
      ),
    );
    await handlers["catalog.catalog-item.blueprint-assigned"]!(
      event("catalog.catalog-item.blueprint-assigned", { blueprintId: "bp_condition" }, "catalog.item-cat_affected"),
    );
    await handlers["catalog.catalog-item.blueprint-assigned"]!(
      event("catalog.catalog-item.blueprint-assigned", { blueprintId: "bp_language" }, "catalog.item-cat_unaffected"),
    );

    const beforeDimensionRevision = replayDb.effects.length;
    await handlers["catalog.dimension.revised"]!(
      event("catalog.dimension.revised", { name: "Card Condition" }, "catalog.dimension-dim_condition"),
    );
    const dimensionRevisionEffects = replayDb.effects.slice(beforeDimensionRevision);
    const dimensionProductSchemaWrites = dimensionRevisionEffects.filter((effect) =>
      effect.sql.includes("SET product_schema = $2"),
    );

    expect(dimensionProductSchemaWrites).toHaveLength(1);
    expect(dimensionProductSchemaWrites[0]).toMatchObject({ params: ["bp_condition", expect.any(String)] });
    expect(dimensionProductSchemaWrites[0]?.sql).toContain("WHERE blueprint_id = $1");
    expect(dimensionProductSchemaWrites[0]?.sql).toContain("product_schema IS DISTINCT FROM $2::jsonb");

    const beforeOptionRevision = replayDb.effects.length;
    await handlers["catalog.dimension.option-revised"]!(
      event(
        "catalog.dimension.option-revised",
        { optionId: "opt_nm", code: "NM", label: "Near Mint Revised" },
        "catalog.dimension-dim_condition",
      ),
    );
    const optionRevisionEffects = replayDb.effects.slice(beforeOptionRevision);
    const optionProductSchemaWrites = optionRevisionEffects.filter((effect) =>
      effect.sql.includes("SET product_schema = $2"),
    );

    expect(optionProductSchemaWrites).toHaveLength(1);
    expect(optionProductSchemaWrites[0]).toMatchObject({ params: ["bp_condition", expect.any(String)] });
  });

  it("rebuilds one shared product schema per blueprint instead of once per assigned item", async () => {
    const replayDb = createCatalogMirrorReplayDb("inventory_catalog");
    const handlers = buildCatalogMirrorProjectionHandlers(replayDb.db, { tablePrefix: "inventory_catalog" });

    await handlers["catalog.dimension.created"]!(
      event("catalog.dimension.created", { dimensionId: "dim_condition", name: "Condition" }),
    );
    await handlers["catalog.blueprint.created"]!(
      event("catalog.blueprint.created", { blueprintId: "bp_cards", name: "Cards" }, "catalog.blueprint-bp_cards"),
    );
    await handlers["catalog.blueprint.dimensions-set"]!(
      event(
        "catalog.blueprint.dimensions-set",
        { dimensionRules: [{ dimensionId: "dim_condition", required: true }] },
        "catalog.blueprint-bp_cards",
      ),
    );

    const itemUpdatedAt = new Map([
      ["cat_one", "2026-05-09T00:01:00.000Z"],
      ["cat_two", "2026-05-09T00:02:00.000Z"],
      ["cat_three", "2026-05-09T00:03:00.000Z"],
    ]);
    for (const [itemId, updatedAt] of itemUpdatedAt) {
      await handlers["catalog.catalog-item.created"]!(
        event(
          "catalog.catalog-item.created",
          { itemId, title: itemId, subtitle: null },
          `catalog.item-${itemId}`,
          updatedAt,
        ),
      );
      await handlers["catalog.catalog-item.blueprint-assigned"]!(
        event(
          "catalog.catalog-item.blueprint-assigned",
          { blueprintId: "bp_cards" },
          `catalog.item-${itemId}`,
          updatedAt,
        ),
      );
    }

    const beforeRevision = replayDb.effects.length;
    await handlers["catalog.dimension.revised"]!(
      event("catalog.dimension.revised", { name: "Card condition" }, "catalog.dimension-dim_condition"),
    );
    const revisionEffects = replayDb.effects.slice(beforeRevision);

    expect(
      revisionEffects.filter((effect) => effect.sql.includes("SELECT * FROM inventory_catalog_blueprints")),
    ).toHaveLength(1);
    expect(revisionEffects.filter((effect) => effect.sql.includes("SET product_schema = $2::jsonb"))).toHaveLength(1);
    expect(revisionEffects.some((effect) => effect.sql.includes("WHERE catalog_item_id = $1"))).toBe(false);
    expect(revisionEffects.at(-1)?.sql).toContain("updated_at = inventory_catalog_items.updated_at");
    expect(
      Object.fromEntries(
        Object.entries(replayDb.snapshotState().items).map(([itemId, item]) => [itemId, item.updated_at]),
      ),
    ).toEqual(Object.fromEntries(itemUpdatedAt));
  });

  it("serializes product-schema refresh queries on the projection transaction client", async () => {
    const replayDb = createCatalogMirrorReplayDb("inventory_catalog");
    const probe = withQueryConcurrencyProbe(replayDb.db);
    const handlers = buildCatalogMirrorProjectionHandlers(probe.db, { tablePrefix: "inventory_catalog" });

    await handlers["catalog.dimension.created"]!(
      event(
        "catalog.dimension.created",
        { dimensionId: "dim_condition", name: "Condition" },
        "catalog.dimension-dim_condition",
      ),
    );
    await handlers["catalog.dimension.option-added"]!(
      event(
        "catalog.dimension.option-added",
        { optionId: "opt_nm", code: "NM", label: "Near Mint" },
        "catalog.dimension-dim_condition",
      ),
    );
    await handlers["catalog.blueprint.created"]!(
      event(
        "catalog.blueprint.created",
        { blueprintId: "bp_condition", name: "Condition Card" },
        "catalog.blueprint-bp_condition",
      ),
    );
    await handlers["catalog.blueprint.dimensions-set"]!(
      event(
        "catalog.blueprint.dimensions-set",
        { dimensionRules: [{ dimensionId: "dim_condition", required: true, allowedOptionIds: ["opt_nm"] }] },
        "catalog.blueprint-bp_condition",
      ),
    );

    for (const itemId of ["cat_one", "cat_two"]) {
      await handlers["catalog.catalog-item.created"]!(
        event("catalog.catalog-item.created", { itemId, title: itemId, subtitle: null }, `catalog.item-${itemId}`),
      );
      await handlers["catalog.catalog-item.blueprint-assigned"]!(
        event("catalog.catalog-item.blueprint-assigned", { blueprintId: "bp_condition" }, `catalog.item-${itemId}`),
      );
    }

    await handlers["catalog.dimension.option-revised"]!(
      event(
        "catalog.dimension.option-revised",
        { optionId: "opt_nm", code: "NM", label: "Near Mint revised" },
        "catalog.dimension-dim_condition",
      ),
    );

    expect(probe.getMaxActiveQueryCount()).toBe(1);
  });

  it("serializes affected blueprint refreshes on the projection transaction client", async () => {
    const replayDb = createCatalogMirrorReplayDb("inventory_catalog");
    const probe = withQueryConcurrencyProbe(replayDb.db);
    const handlers = buildCatalogMirrorProjectionHandlers(probe.db, { tablePrefix: "inventory_catalog" });

    await handlers["catalog.dimension.created"]!(
      event(
        "catalog.dimension.created",
        { dimensionId: "dim_condition", name: "Condition" },
        "catalog.dimension-dim_condition",
      ),
    );

    for (const blueprintId of ["bp_first", "bp_second"]) {
      const itemId = blueprintId.replace("bp_", "cat_");
      await handlers["catalog.catalog-item.created"]!(
        event("catalog.catalog-item.created", { itemId, title: itemId, subtitle: null }, `catalog.item-${itemId}`),
      );
      await handlers["catalog.blueprint.created"]!(
        event("catalog.blueprint.created", { blueprintId, name: blueprintId }, `catalog.blueprint-${blueprintId}`),
      );
      await handlers["catalog.blueprint.dimensions-set"]!(
        event(
          "catalog.blueprint.dimensions-set",
          { dimensionRules: [{ dimensionId: "dim_condition", required: true }] },
          `catalog.blueprint-${blueprintId}`,
        ),
      );
      await handlers["catalog.catalog-item.blueprint-assigned"]!(
        event("catalog.catalog-item.blueprint-assigned", { blueprintId }, `catalog.item-${itemId}`),
      );
    }

    await handlers["catalog.dimension.revised"]!(
      event("catalog.dimension.revised", { name: "Card Condition" }, "catalog.dimension-dim_condition"),
    );

    expect(probe.getMaxActiveQueryCount()).toBe(1);
  });

  it("returns a null version schema for unknown blueprints", async () => {
    const replayDb = createCatalogMirrorReplayDb("checkout_catalog");

    expect(await buildVersionSchema(replayDb.db, catalogMirrorTables("checkout_catalog"), "bp_missing")).toBeNull();
  });
});
