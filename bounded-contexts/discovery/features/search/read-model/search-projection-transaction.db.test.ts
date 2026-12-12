import { expect, it } from "vitest";
import { composeModuleSchemaSql, loadSubscriptionCheckpoint } from "@chase-sets/bounded-context-runtime";
import { closeMultiContextTestPools } from "@chase-sets/bounded-context-runtime/test-support";
import { createTransientProjectionError } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { JsonObject } from "@chase-sets/primitives/json";
import {
  createPgPool,
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
} from "@chase-sets/event-core-postgres";
import { discoverySlugSchemaSql } from "../../../support/runtime-support/slug-schema";
import { discoverySearchSchemaSql } from "./schema";
import { configure, key, name, replay, runner, schemaPool } from "./search-projection-replay.test-support";

const settings = configure(
  process.env.DISCOVERY_SEARCH_TX_PARITY_URL,
  process.env.DISCOVERY_SEARCH_TX_PARITY_MARKER,
  process.env.DISCOVERY_SEARCH_TX_PARITY_BINARY,
);

// Compare every column, including TS vectors, exact timestamps and nullable
// embedding/market metadata. Only runtime bookkeeping wall clocks differ.
async function data(db: PgQueryable) {
  return (
    await db.query(`
    SELECT 'items' AS kind,to_jsonb(t)::text AS value FROM discovery_search_items t
    UNION ALL SELECT 'terms',to_jsonb(t)::text FROM discovery_search_item_identity_terms t
    UNION ALL SELECT 'contents',to_jsonb(t)::text FROM discovery_search_product_contents t
    UNION ALL SELECT 'sources',to_jsonb(t)::text FROM discovery_search_catalog_items t
    UNION ALL SELECT 'blueprints',to_jsonb(t)::text FROM discovery_search_catalog_blueprints t
    UNION ALL SELECT 'dimensions',to_jsonb(t)::text FROM discovery_search_catalog_dimensions t
    UNION ALL SELECT 'options',to_jsonb(t)::text FROM discovery_search_catalog_dimension_options t
    UNION ALL SELECT 'rules',to_jsonb(t)::text FROM discovery_search_catalog_blueprint_dimensions t
    UNION ALL SELECT 'categories',to_jsonb(t)::text FROM discovery_search_catalog_categories t
    UNION ALL SELECT 'fields',to_jsonb(t)::text FROM discovery_search_catalog_fields t
    UNION ALL SELECT 'references',to_jsonb(t)::text FROM discovery_search_catalog_reference_records t
    UNION ALL SELECT 'redirects',to_jsonb(t)::text FROM discovery_slug_redirects t
    ORDER BY kind,value`)
  ).rows;
}
async function progress(db: PgQueryable) {
  return {
    checkpoint: (
      await db.query(
        "SELECT to_jsonb(c)-'updated_at' AS state FROM event_subscription_checkpoints c ORDER BY checkpoint_key",
      )
    ).rows,
    marker: (
      await db.query(
        "SELECT to_jsonb(m)-'updated_at' AS state FROM event_projection_recovery_markers m ORDER BY projection_key",
      )
    ).rows,
    ledger: (
      await db.query(
        "SELECT to_jsonb(a)-'updated_at'-'started_at' AS state FROM event_subscription_applications a ORDER BY global_position",
      )
    ).rows,
    cascade: (
      await db.query(
        "SELECT projection_key,event_id,cascade_ordinal,cursor_id,completed FROM event_projection_cascade_progress ORDER BY event_id,cascade_ordinal",
      )
    ).rows,
  };
}

const item = "catalog.item-card",
  category = "catalog.category-series",
  blueprint = "catalog.blueprint-print",
  ref = "catalog.reference-record-set",
  dimension = "catalog.dimension-grade";
const context = {
  tenantId: "tnt_search_fixture",
  audit: { performedByUserId: "usr_fixture", forAccountId: "acc_fixture" },
} as EventStoreContext;
const assignment = { categoryId: "series" };

it.skipIf(!settings)(
  "keeps search documents atomic across rollback, cursor loss, bounded cascades and quarantine",
  async () => {
    if (!settings) throw new Error("Missing search fixture settings");
    const raw = createPgPool(settings.url.href, {
      max: 4,
      connectionTimeoutMillis: 5000,
      statementTimeoutMillis: 10000,
    });
    let created = false;
    try {
      await withPgTransaction(raw, async (db) => {
        const { rows } = await db.query(
          `SELECT current_user::text=$1 AS owner, session_user::text=$1 AS login,
      current_setting('server_version_num')::integer / 10000 AS major,
      shobj_description(d.oid,'pg_database')=$2 AS marked, d.datdba=r.oid AND NOT r.rolsuper AS owns,
      NOT EXISTS (SELECT FROM pg_namespace WHERE nspname NOT IN ('public','information_schema') AND nspname !~ '^pg_') AS fresh,
      (SELECT count(*) FROM pg_extension WHERE extname IN ('vector','pg_trgm'))=2 AS extensions
      FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database() AND d.datname=$1`,
          [name, settings.marker],
        );
        expect(rows).toEqual([
          { owner: true, login: true, major: 18, marked: true, owns: true, fresh: true, extensions: true },
        ]);
        await db.query("CREATE SCHEMA search_events; CREATE SCHEMA search_incumbent; CREATE SCHEMA search_native");
      });
      created = true;
      const source = schemaPool(raw, "search_events"),
        incumbent = schemaPool(raw, "search_incumbent"),
        native = schemaPool(raw, "search_native");
      const targets = [incumbent, native];
      await source.query(composeModuleSchemaSql({ schemaSql: "" }));
      for (const db of targets) {
        await db.query(composeModuleSchemaSql({ schemaSql: discoverySearchSchemaSql + "\n" + discoverySlugSchemaSql }));
      }
      const store = createPostgresEventStore({ pool: source });
      const apply = replay(settings.binary);
      const ts = runner(incumbent, source, apply.incumbent);
      let rust = runner(native, source, apply.native);
      const append = async (streamId: string, type: string, payload: JsonObject = {}) => {
        const [event] = await store.appendToStream({
          streamId,
          context,
          expectedVersion: "any",
          events: [{ eventType: "catalog." + type, payload }],
        });
        return event!;
      };
      const parity = async () => {
        expect(await data(native)).toEqual(await data(incumbent));
        expect(await progress(native)).toEqual(await progress(incumbent));
      };
      const step = async (stream: string, type: string, payload: JsonObject = {}) => {
        const e = await append(stream, type, payload);
        for (const r of [ts, rust])
          await expect(r.runOnce()).resolves.toMatchObject({
            processed: 1,
            lastGlobalPosition: e.globalPosition,
            blockedStreams: 0,
          });
        await parity();
        return e;
      };
      await step(category, "category.created", { ...assignment, name: "Series" });
      await step(category, "category.published");
      await step(blueprint, "blueprint.created", { blueprintId: "print", name: "Print" });
      await step(item, "catalog-item.created", { itemId: "card", title: "Amber", description: "First printing" });
      await step(item, "catalog-item.blueprint-assigned", { blueprintId: "print" });
      await step(item, "catalog-item.tags-set", { tags: ["printed"] });
      await step(item, "catalog-item.product-asset-sets-set", { productAssetSets: [{ id: "front" }] });
      await step(item, "catalog-item.image-fallback-set", { imageFallback: { kind: "parent" } });
      await step(item, "catalog-item.image-fallback-cleared");
      await step(item, "catalog-item.published");
      await step(item, "catalog-item.category-assigned", assignment);
      await step("catalog.field-set", "field.created", {
        fieldId: "set",
        key: "set",
        name: "Set",
        valueType: "reference",
        behavior: { filterable: true },
      });
      const reference = { key: "spring", name: "Spring", typeKey: "set", attributes: { code: "SP" } };
      await step(ref, "reference-record.created", { referenceRecordId: "set", ...reference });
      await step(item, "catalog-item.field-value-set", { fieldId: "set", value: { referenceId: "set" } });
      await step("catalog.field-set", "field.configured", {
        key: "set",
        name: "Edition",
        valueType: "reference",
        behavior: { filterable: true },
      });
      await step(ref, "reference-record.published");
      await step(ref, "reference-record.revised", {
        ...reference,
        key: "summer",
        name: "Summer",
        relationships: [{ relationshipType: "game", referenceId: "parent" }],
      });
      await step("catalog.reference-record-parent", "reference-record.created", {
        referenceRecordId: "parent",
        typeKey: "game",
        key: "cards",
        name: "Cards",
      });
      await step(dimension, "dimension.created", { dimensionId: "grade", name: "Grade" });
      await step(dimension, "dimension.option-added", { optionId: "mint", label: "Mint", numericValue: 9.5 });
      await step(blueprint, "blueprint.dimensions-set", {
        dimensionRules: [{ dimensionId: "grade", allowedOptionIds: ["mint"] }],
      });
      await step(dimension, "dimension.revised", { name: "Grading" });
      await step(dimension, "dimension.option-revised", { optionId: "mint", label: "New", numericValue: 10 });
      await step(dimension, "dimension.options-reordered", { optionIds: ["other", "mint"] });
      await step("catalog.item-box", "catalog-item.created", { itemId: "box", title: "Box" });
      const container = { containerCatalogItemId: "box", containerProductId: null };
      const line = {
        ...container,
        lineId: "first",
        containedCatalogItemId: "card",
        containedProductId: null,
        contentTypeId: "insert",
        resolutionStatus: "resolved",
      };
      await step("catalog.product-box", "product-contents.resolved", { ...container, lines: [line] });
      await step("catalog.product-box", "product-contents.resolved", {
        ...container,
        lines: [{ ...line, lineId: "second" }],
      });
      await step(item, "catalog-item.display-identity-resolved", { catalogItemId: "card", title: "Sapphire" });
      expect(
        (await native.query("SELECT line_id,content_search_text FROM discovery_search_product_contents")).rows,
      ).toEqual([{ line_id: "second", content_search_text: "Sapphire" }]);
      expect((await native.query("SELECT term FROM discovery_search_item_identity_terms")).rows).toEqual([
        { term: "sapphire" },
      ]);
      expect(
        (
          await native.query(
            "SELECT search_text_simple @@ plainto_tsquery('simple','sapphire') AS folded FROM discovery_search_items WHERE catalog_item_id='box'",
          )
        ).rows,
      ).toEqual([{ folded: true }]);

      for (const db of targets) {
        await db.query(`UPDATE discovery_search_items SET search_embedding=array_fill(0.25::real,ARRAY[1024])::halfvec(1024),
       embedding_updated_at='2025-01-01T00:00:00Z',embedding_model='fixture',visible_quantity=3 WHERE catalog_item_id='card';
       UPDATE discovery_search_catalog_items SET category_ids='["series","series"]' WHERE catalog_item_id='card'`);
      }
      await step(item, "catalog-item.image-urls-set", { imageUrls: ["fixture.png"] });
      expect(
        (
          await native.query(`SELECT search_embedding=array_fill(0.25::real,ARRAY[1024])::halfvec(1024) AND embedding_model='fixture'
      AND embedding_updated_at='2025-01-01T00:00:00Z' AS retained,visible_quantity FROM discovery_search_items WHERE catalog_item_id='card'`)
        ).rows,
      ).toEqual([{ retained: true, visible_quantity: 3 }]);
      expect(
        (await native.query("SELECT category_ids FROM discovery_search_catalog_items WHERE catalog_item_id='card'"))
          .rows,
      ).toEqual([{ category_ids: ["series"] }]);
      await step(item, "catalog-item.metadata-revised", { description: "Changed printing" });
      expect(
        (
          await native.query(
            "SELECT search_embedding,embedding_model,embedding_updated_at FROM discovery_search_items WHERE catalog_item_id='card'",
          )
        ).rows,
      ).toEqual([{ search_embedding: null, embedding_model: null, embedding_updated_at: null }]);
      console.info("search: documents, mirrors, contents, terms, category repair and embedding retention/invalidation");

      const alias = { catalogItemId: "card", aliasLanguageCode: "en" };
      await step(item, "catalog-item.aliases-resolved", {
        ...alias,
        aliases: [{ aliasText: "Azure", aliasType: "official-equivalent", aliasHash: "blue" }],
      });
      await step(item, "catalog-item.aliases-resolved", { ...alias, aliases: [] });
      await step(ref, "reference-record.deprecated");
      await step(ref, "reference-record.archived");
      await step(item, "catalog-item.field-value-cleared", { fieldId: "set" });
      const before = await data(native),
        old = await loadSubscriptionCheckpoint(native, key);
      const rename = await append(category, "category.revised", { name: "Renamed" });
      await ts.runOnce();
      const injected = runner(native, source, async (event, ctx) => {
        await apply.native(event, ctx);
        expect(
          (await ctx!.db!.query("SELECT category_names FROM discovery_search_items WHERE catalog_item_id='card'")).rows,
        ).toEqual([{ category_names: ["Renamed"] }]);
        throw createTransientProjectionError("fixture search precommit");
      });
      await expect(injected.runOnce()).rejects.toThrow("fixture search precommit");
      expect(await data(native)).toEqual(before);
      expect(await loadSubscriptionCheckpoint(native, key)).toBe(old);
      expect(
        (await native.query("SELECT status FROM event_subscription_applications WHERE event_id=$1", [rename.eventId]))
          .rows,
      ).toEqual([{ status: "transient" }]);
      await expect(rust.runOnce()).resolves.toMatchObject({ lastGlobalPosition: rename.globalPosition });
      await parity();
      expect(
        (await native.query("SELECT entity_kind FROM discovery_slug_redirects ORDER BY entity_kind")).rows.map(
          (r) => r.entity_kind,
        ),
      ).toEqual(["category", "item", "reference-record"]);

      // Reassigning the same category is idempotent. Count actual committed
      // mirror writes, not array length or a nontransactional sequence.
      await native.query(`CREATE TABLE fixture_updates(n integer NOT NULL); INSERT INTO fixture_updates VALUES(0);
      CREATE FUNCTION count_membership() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN UPDATE fixture_updates SET n=n+1; RETURN NEW; END $$;
      CREATE TRIGGER count_membership AFTER UPDATE OF category_ids ON discovery_search_catalog_items
      FOR EACH ROW EXECUTE FUNCTION count_membership();
      ALTER TABLE event_subscription_checkpoints ADD CONSTRAINT fixture_cursor_stop CHECK(false) NOT VALID`);
      const duplicate = await append(item, "catalog-item.category-assigned", assignment);
      await ts.runOnce();
      await expect(rust.runOnce()).rejects.toThrow("fixture_cursor_stop");
      expect(await loadSubscriptionCheckpoint(native, key)).toBe(rename.globalPosition);
      expect(
        (
          await native.query("SELECT status FROM event_subscription_applications WHERE event_id=$1", [
            duplicate.eventId,
          ])
        ).rows,
      ).toEqual([{ status: "applied" }]);
      expect((await native.query("SELECT n FROM fixture_updates")).rows).toEqual([{ n: 1 }]);
      await native.query("ALTER TABLE event_subscription_checkpoints DROP CONSTRAINT fixture_cursor_stop");
      rust = runner(native, source, apply.native);
      await expect(rust.runOnce()).resolves.toMatchObject({ lastGlobalPosition: duplicate.globalPosition });
      expect((await native.query("SELECT n FROM fixture_updates")).rows).toEqual([{ n: 1 }]);
      await parity();
      console.info("search: transient rollback and committed assignment before cursor loss, one write");

      for (const db of targets)
        await db.query(`INSERT INTO discovery_search_catalog_items(catalog_item_id,title,blueprint_id,updated_at)
      SELECT 'fan-'||lpad(n::text,3,'0'),'Fan','fan','2025-01-01T00:00:00Z' FROM generate_series(501,1,-1) n`);
      const fan = await append("catalog.blueprint-fan", "blueprint.revised", { name: "Fan" });
      for (const r of [ts, rust])
        await expect(r.runOnce()).resolves.toMatchObject({
          processed: 500,
          lastGlobalPosition: duplicate.globalPosition,
        });
      await parity();
      expect((await progress(native)).cascade).toEqual([
        { projection_key: key, event_id: fan.eventId, cascade_ordinal: 0, cursor_id: "fan-500", completed: false },
      ]);
      const countFan = async () =>
        (await native.query("SELECT count(*)::int AS n FROM discovery_search_items WHERE blueprint_name='Fan'")).rows;
      expect(await countFan()).toEqual([{ n: 500 }]);
      for (const r of [ts, rust])
        await expect(r.runOnce()).resolves.toMatchObject({ processed: 1, lastGlobalPosition: fan.globalPosition });
      await parity();
      expect((await progress(native)).cascade).toEqual([]);
      expect(await countFan()).toEqual([{ n: 501 }]);
      console.info("search: 500/501, durable pinned cursor, resumed and cleared");

      await step(category, "category.deprecated");
      await step(category, "category.archived");
      await step(item, "catalog-item.retired");
      await step(item, "catalog-item.archived");
      expect(
        (await native.query("SELECT term FROM discovery_search_item_identity_terms WHERE catalog_item_id='card'")).rows,
      ).toEqual([]);
      await step("catalog.item-absent", "catalog-item.category-removed", assignment);
      for (const db of targets)
        await db.query("ALTER TABLE discovery_search_items ADD CONSTRAINT reject_bad CHECK(catalog_item_id<>'bad')");
      const blocked = await append("catalog.item-bad", "catalog-item.created", { itemId: "bad", title: "Bad" });
      await append("catalog.item-bad", "catalog-item.published");
      const good = await append("catalog.item-good", "catalog-item.created", { itemId: "good", title: "Good" });
      for (const r of [ts, rust])
        await expect(r.runOnce()).resolves.toMatchObject({
          blockedStreams: 1,
          lastGlobalPosition: good.globalPosition,
        });
      await parity();
      for (const db of targets) {
        expect(
          (
            await db.query(
              "SELECT stream_id,deferred_event_count FROM event_projection_blocked_streams WHERE projection_key=$1 AND state='blocked'",
              [key],
            )
          ).rows,
        ).toEqual([{ stream_id: "catalog.item-bad", deferred_event_count: 1 }]);
        expect(
          (
            await db.query(
              "SELECT global_position FROM event_projection_poison_events WHERE projection_key=$1 AND state='blocked' AND failure_kind='poison'",
              [key],
            )
          ).rows,
        ).toEqual([{ global_position: blocked.globalPosition }]);
        expect(
          (
            await db.query(
              "SELECT catalog_item_id FROM discovery_search_catalog_items WHERE catalog_item_id IN ('bad','good')",
            )
          ).rows,
        ).toEqual([{ catalog_item_id: "good" }]);
      }
      const handback = runner(native, source);
      await expect(handback.runOnce()).resolves.toMatchObject({
        processed: 0,
        lastGlobalPosition: good.globalPosition,
      });
      const next = await append("catalog.item-good", "catalog-item.published");
      for (const r of [ts, handback])
        await expect(r.runOnce()).resolves.toMatchObject({ processed: 1, lastGlobalPosition: next.globalPosition });
      await parity();
      console.info("search: quarantined stream, independent progress and incumbent handback");
    } finally {
      try {
        if (created) await raw.query("DROP SCHEMA search_events, search_incumbent, search_native CASCADE");
      } finally {
        await closeMultiContextTestPools({ pool: raw });
      }
    }
  },
  180_000,
);
