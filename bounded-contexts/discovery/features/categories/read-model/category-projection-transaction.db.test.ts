import { expect, it } from "vitest";
import {
  composeModuleSchemaSql,
  loadSubscriptionCheckpoint,
  rebuildProjectionGroup,
} from "@chase-sets/bounded-context-runtime";
import { closeMultiContextTestPools } from "@chase-sets/bounded-context-runtime/test-support";
import { createTransientProjectionError, type ProjectorHandler } from "@chase-sets/event-core/projector";
import type { JsonObject } from "@chase-sets/primitives/json";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  createPgPool,
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { discoverySlugSchemaSql } from "../../../support/runtime-support/slug-schema";
import { discoveryCategorySchemaSql } from "./schema";
import {
  configure,
  fixtureRunner,
  identity,
  key,
  name,
  nativeStatements,
  schemas,
} from "./category-projection-replay.test-support";

const settings = configure(
  process.env.DISCOVERY_CATEGORY_TX_PARITY_URL,
  process.env.DISCOVERY_CATEGORY_TX_PARITY_MARKER,
  process.env.DISCOVERY_CATEGORY_TX_PARITY_BINARY,
);
const parent = "category_parent",
  child = "category_child",
  item = "item_fixture";
const category = (id: string) => "catalog.category-" + id;
const itemStream = "catalog.item-" + item;
const fields = (name: string, parentCategoryId: string | null) => ({
  key: name,
  name: { defaultLocale: "en", values: { en: name } },
  description: "fixture-description",
  parentCategoryId,
  displayOrder: 3,
});

function schemaPool(raw: PgTransactionalPool, schema: (typeof schemas)[number]): PgTransactionalPool {
  const connect = async () => {
    const client = await raw.connect();
    try {
      await client.query("SELECT set_config('search_path', $1, false)", [schema + ", pg_catalog"]);
      return client;
    } catch (error) {
      client.release(error);
      throw error;
    }
  };
  return {
    connect,
    async query<Row>(sql: string, values?: readonly unknown[]) {
      const client = await connect();
      try {
        return await client.query<Row>(sql, values);
      } finally {
        client.release();
      }
    },
  };
}

async function data(db: NonNullable<NonNullable<Parameters<ProjectorHandler>[1]>["db"]>) {
  return {
    categories: (await db.query("SELECT * FROM discovery_category_catalog_categories ORDER BY category_id")).rows,
    items: (await db.query("SELECT * FROM discovery_category_catalog_items ORDER BY catalog_item_id")).rows,
    output: (await db.query("SELECT * FROM discovery_categories ORDER BY category_id")).rows,
    redirects: (await db.query("SELECT * FROM discovery_slug_redirects WHERE entity_kind='category' ORDER BY slug"))
      .rows,
  };
}
// Runner execution timestamps differ by design; compare every durable identity,
// version, cursor, status, output, error and lease field, not those wall clocks.
async function progress(db: PgQueryable) {
  return {
    checkpoint: (
      await db.query(
        "SELECT to_jsonb(c)-'updated_at' AS state FROM event_subscription_checkpoints c ORDER BY checkpoint_key",
      )
    ).rows,
    ledger: (
      await db.query(
        "SELECT to_jsonb(a)-'started_at'-'updated_at' AS state FROM event_subscription_applications a ORDER BY global_position",
      )
    ).rows,
    recovery: (
      await db.query(
        "SELECT to_jsonb(r)-'updated_at' AS state FROM event_projection_recovery_markers r ORDER BY projection_key",
      )
    ).rows,
  };
}
async function untouched(db: PgQueryable) {
  expect((await db.query("SELECT * FROM discovery_slug_redirects WHERE entity_kind <> 'category'")).rows).toEqual([
    {
      entity_kind: "item",
      slug: "retained",
      entity_id: item,
      target_slug: "original",
      updated_at: new Date("2020-01-01T00:00:00Z"),
    },
  ]);
}

it.skipIf(!settings)(
  "keeps category writes and claims atomic through cursor loss, populated rebuild and incumbent handback",
  async () => {
    if (!settings) throw new Error("Missing category parity fixture settings.");
    const raw = createPgPool(settings.url.href, {
      max: 4,
      connectionTimeoutMillis: 5000,
      statementTimeoutMillis: 5000,
    });
    let created = false;
    try {
      await withPgTransaction(raw, async (db) => {
        const { rows } = await db.query(
          `SELECT current_user::text AS owner, session_user::text AS login,
        current_setting('server_version_num')::integer / 10000 AS major,
        shobj_description(d.oid,'pg_database')=$2 AS marked, d.datdba=r.oid AND NOT r.rolsuper AS owns,
        NOT EXISTS (SELECT FROM pg_namespace WHERE nspname NOT IN ('public','information_schema') AND nspname !~ '^pg_') AS fresh
        FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database() AND d.datname=$1`,
          [name, settings.marker],
        );
        expect(rows).toEqual([{ owner: name, login: name, major: 18, marked: true, owns: true, fresh: true }]);
        await db.query(
          "CREATE SCHEMA category_events; CREATE SCHEMA category_incumbent; CREATE SCHEMA category_native; CREATE SCHEMA category_clean",
        );
      });
      created = true;
      const source = schemaPool(raw, schemas[0]),
        incumbent = schemaPool(raw, schemas[1]),
        native = schemaPool(raw, schemas[2]),
        clean = schemaPool(raw, schemas[3]);
      await source.query(composeModuleSchemaSql({ schemaSql: "" }));
      for (const db of [incumbent, native, clean]) {
        await db.query(
          composeModuleSchemaSql({ schemaSql: discoveryCategorySchemaSql + "\n" + discoverySlugSchemaSql }),
        );
        await db.query(
          "INSERT INTO discovery_slug_redirects VALUES ('item','retained',$1,'original','2020-01-01T00:00:00Z')",
          [item],
        );
      }
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_category_fixture",
        audit: { performedByUserId: "usr_fixture", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      const apply: ProjectorHandler = async (event, ctx) => {
        if (!ctx?.db) throw new Error("Missing pinned category transaction.");
        for (const { sql, values } of nativeStatements(settings.binary, event)) await ctx.db.query(sql, values);
      };
      const ts = fixtureRunner(incumbent, source).runner;
      let rust = fixtureRunner(native, source, apply).runner;
      const append = async (streamId: string, eventType: string, payload: JsonObject = {}) => {
        const [fact] = await store.appendToStream({
          streamId,
          context,
          expectedVersion: "any",
          events: [{ eventType: "catalog." + eventType, payload }],
        });
        return fact!;
      };
      async function compare() {
        expect(await data(native)).toEqual(await data(incumbent));
        expect(await progress(native)).toEqual(await progress(incumbent));
        await untouched(incumbent);
        await untouched(native);
      }
      const step = async (stream: string, type: string, payload: JsonObject = {}) => {
        const event = await append(stream, type, payload);
        for (const runner of [ts, rust]) {
          await expect(runner.runOnce({ settleIdleCheckpoints: true })).resolves.toMatchObject({
            processed: type === "unrelated.fact" ? 0 : 1,
            lastGlobalPosition: event.globalPosition,
            blockedStreams: 0,
          });
        }
        await compare();
        return event;
      };
      await step(category(parent), "category.created", { categoryId: parent, ...fields("parent-before", null) });
      await step(category(child), "category.created", { categoryId: child, ...fields("child", parent) });
      await step(category(parent), "category.published");
      await step(itemStream, "catalog-item.created", { itemId: item });
      await step(itemStream, "catalog-item.category-assigned", { categoryId: parent });
      await step(itemStream, "catalog-item.category-assigned", { categoryId: child });
      await step(itemStream, "catalog-item.published");
      expect((await data(native)).output).toMatchObject([
        { category_id: child, item_count: 1, parent_category: { categoryId: parent, name: "parent-before" } },
        { category_id: parent, item_count: 1, parent_category: null },
      ]);

      const before = await data(native);
      expect(before.output.map((row) => row.updated_at)).toEqual(before.categories.map((row) => row.updated_at));
      const oldCursor = await loadSubscriptionCheckpoint(native, key);
      const rename = await append(category(parent), "category.revised", fields("parent-after", null));
      const injected = fixtureRunner(native, source, async (event, ctx) => {
        await apply(event, ctx);
        expect(await data(ctx!.db!)).toMatchObject({
          output: [{ parent_category: { name: "parent-after" } }, { name: "parent-after" }],
          redirects: [{ entity_id: parent }],
        });
        throw createTransientProjectionError("fixture category precommit");
      }).runner;
      await expect(injected.runOnce()).rejects.toThrow("fixture category precommit");
      expect(await data(native)).toEqual(before);
      expect(await loadSubscriptionCheckpoint(native, key)).toBe(oldCursor);
      expect(
        (await native.query("SELECT status FROM event_subscription_applications WHERE event_id=$1", [rename.eventId]))
          .rows,
      ).toEqual([{ status: "transient" }]);
      for (const runner of [ts, rust])
        await expect(runner.runOnce()).resolves.toMatchObject({
          processed: 1,
          lastGlobalPosition: rename.globalPosition,
        });
      await compare();
      console.info("control b: precommit rollback, transient record and committed retry");

      const dup = await append(itemStream, "catalog-item.category-assigned", { categoryId: parent });
      await native.query(
        "ALTER TABLE event_subscription_checkpoints ADD CONSTRAINT fixture_cursor_stop CHECK (false) NOT VALID",
      );
      await expect(rust.runOnce()).rejects.toThrow("fixture_cursor_stop");
      expect(await loadSubscriptionCheckpoint(native, key)).toBe(rename.globalPosition);
      expect(
        (
          await native.query("SELECT status,global_position FROM event_subscription_applications WHERE event_id=$1", [
            dup.eventId,
          ])
        ).rows,
      ).toEqual([{ status: "applied", global_position: dup.globalPosition }]);
      const committed = await data(native);
      expect(committed.items).toMatchObject([{ category_ids: [parent, child, parent] }]);
      expect(committed.output).toMatchObject([{ item_count: 1 }, { item_count: 1 }]);
      await native.query("ALTER TABLE event_subscription_checkpoints DROP CONSTRAINT fixture_cursor_stop");
      rust = fixtureRunner(native, source, apply).runner;
      for (const runner of [ts, rust])
        await expect(runner.runOnce()).resolves.toMatchObject({ lastGlobalPosition: dup.globalPosition });
      expect(await data(native)).toEqual(committed);
      await compare();
      console.info("control c: committed assignment and claim, old cursor, fresh runner advanced without duplicate");

      await step(itemStream, "catalog-item.category-assigned", { categoryId: child });
      expect((await data(native)).items).toMatchObject([{ category_ids: [parent, child, parent, child] }]);
      await step(itemStream, "catalog-item.category-removed", { categoryId: child });
      expect((await data(native)).items).toMatchObject([{ category_ids: [parent, parent] }]);
      await step(itemStream, "catalog-item.retired");
      expect((await data(native)).output).toMatchObject([{ item_count: 0 }, { item_count: 0 }]);
      await step(itemStream, "catalog-item.published");
      await step(itemStream, "catalog-item.archived");
      await step(category(parent), "category.deprecated");
      await step(category(parent), "category.archived");
      for (const pool of [incumbent, native]) {
        await pool.query(
          "INSERT INTO discovery_categories (category_id,key,name) VALUES ('missing','orphan','orphan')",
        );
      }
      await step(category("missing"), "category.revised", fields("missing", null));
      expect((await data(native)).output.map((row) => row.category_id)).toEqual([child, parent]);
      await step("catalog.item-missing", "catalog-item.category-removed", { categoryId: "missing" });
      await step("catalog.unrelated-ignore", "unrelated.fact");
      const populated = await data(native);
      const checkpoint = await loadSubscriptionCheckpoint(native, key);
      expect(populated).toMatchObject({
        items: [{ status: "archived", category_ids: [parent, parent] }],
        redirects: [{ entity_id: parent }],
      });
      console.info(
        "control a: shared source lifecycle, ordered duplicates, counts, parent rename, missing rows and unrelated fact",
      );

      const cleanRunner = fixtureRunner(clean, source, apply).runner;
      await cleanRunner.runOnce({ settleIdleCheckpoints: true });
      expect(await data(clean)).toEqual(populated);
      expect(await progress(clean)).toEqual(await progress(native));
      await untouched(clean);
      for (const [pool, handler] of [
        [incumbent, undefined],
        [native, apply],
      ] as const) {
        const { group, runner } = fixtureRunner(pool, source, handler);
        let observedReset = false;
        await rebuildProjectionGroup({
          ...group,
          subscriptionRunners: [
            {
              ...runner,
              async runOnce(ctx) {
                if (!observedReset) {
                  expect(await data(pool)).toEqual(populated);
                  expect(await progress(pool)).toEqual({ checkpoint: [], ledger: [], recovery: [] });
                  await untouched(pool);
                  observedReset = true;
                }
                return runner.runOnce({ ...ctx, settleIdleCheckpoints: true });
              },
            },
          ],
        });
        expect(observedReset).toBe(true);
        expect(await loadSubscriptionCheckpoint(pool, key)).toBe(checkpoint);
        expect(
          (
            await pool.query(
              "SELECT projection_revision FROM event_projection_group_revisions WHERE target_context_name='discovery' AND projection_name=$1",
              [identity],
            )
          ).rows,
        ).toEqual([{ projection_revision: 1 }]);
      }
      await compare();
      expect((await data(native)).items).toMatchObject([{ category_ids: [parent, parent, parent, parent] }]);
      console.info(
        "control d: clean replay, populated reset with retained rows and redirects, four memberships after dirty replay, revision 1",
      );

      const handedBack = fixtureRunner(native, source).runner;
      const beforeHandback = await progress(native);
      await expect(handedBack.runOnce()).resolves.toMatchObject({ processed: 0, lastGlobalPosition: checkpoint });
      expect(await progress(native)).toEqual(beforeHandback);
      const next = await append(itemStream, "catalog-item.published");
      for (const runner of [ts, handedBack])
        await expect(runner.runOnce()).resolves.toMatchObject({
          processed: 1,
          lastGlobalPosition: next.globalPosition,
        });
      await compare();
      expect((await data(native)).output).toMatchObject([{ item_count: 0 }, { item_count: 1 }]);
      console.info("control e: incumbent resumed at identical cursor, zero extra applications, next fact matched");
    } finally {
      try {
        if (created)
          await raw.query("DROP SCHEMA category_events, category_incumbent, category_native, category_clean CASCADE");
      } finally {
        await closeMultiContextTestPools({ pool: raw });
      }
    }
  },
  60_000,
);
