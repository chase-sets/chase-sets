import { expect, it } from "vitest";
import { composeModuleSchemaSql } from "@chase-sets/bounded-context-runtime";
import { closeMultiContextTestPools } from "@chase-sets/bounded-context-runtime/test-support";
import type { ProjectorHandler } from "@chase-sets/event-core/projector";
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
import { configure, fixtureRunner, name, nativeStatements, schemas } from "./category-projection-replay.test-support";

// Characterization, not parity: records how the incumbent projection and the
// native apply path each treat malformed Catalog payload shapes, so the
// decode-binding cutover difference is measured. Every case uses its own
// stream so one quarantine cannot mask another.
const settings = configure(
  process.env.DISCOVERY_CATEGORY_DECODE_URL,
  process.env.DISCOVERY_CATEGORY_DECODE_MARKER,
  process.env.DISCOVERY_CATEGORY_DECODE_BINARY,
);

type Fact = readonly [type: string, payload: JsonObject];
type Case = Readonly<{
  label: string;
  kind: "category" | "item";
  stream: string;
  row: string;
  facts: readonly Fact[];
  ts: string;
  rust: string;
}>;

const base = (key: string) => ({
  key,
  name: { defaultLocale: "en", values: { en: key } },
  description: "fixture-description",
  parentCategoryId: null,
  displayOrder: 3,
});
function without(payload: JsonObject, field: string): JsonObject {
  return Object.fromEntries(Object.entries(payload).filter(([candidate]) => candidate !== field));
}
function categoryCase(id: string, payload: JsonObject, ts: string, rust: string, label = id): Case {
  return {
    label,
    kind: "category",
    stream: "catalog.category-" + id,
    row: id,
    facts: [
      ["category.created", { categoryId: id, ...payload }],
      ["category.published", {}],
    ],
    ts,
    rust,
  };
}
function orderCase(id: string, displayOrder: unknown, ts: string, rust: string): Case {
  const payload: JsonObject =
    displayOrder === undefined
      ? without(base(id), "displayOrder")
      : { ...base(id), displayOrder: displayOrder as never };
  return categoryCase(
    id,
    payload,
    ts,
    rust,
    "displayOrder " + (displayOrder === undefined ? "omitted" : JSON.stringify(displayOrder)),
  );
}
function membershipCase(id: string, change: Fact, ts: string, rust: string): Case {
  return {
    label: change[0] + " " + ("categoryId" in change[1] ? JSON.stringify(change[1].categoryId) : "omitted"),
    kind: "item",
    stream: "catalog.item-" + id,
    row: id,
    facts: [
      ["catalog-item.created", { itemId: id }],
      ["catalog-item.category-assigned", { categoryId: "keep" }],
      change,
      ["catalog-item.published", {}],
    ],
    ts,
    rust,
  };
}

const refused = "poison:refused deferred=1";
const cases: readonly Case[] = [
  orderCase("order-padded", " +007 ", "order=7 key=order-padded parent=null deferred=0", refused),
  orderCase("order-string", "7", "order=7 key=order-string parent=null deferred=0", refused),
  orderCase("order-decimal-string", "3.0", "poison:22P02 deferred=1", refused),
  orderCase("order-empty", "", "poison:22P02 deferred=1", refused),
  orderCase("order-fraction", 1.5, "poison:22P02 deferred=1", refused),
  orderCase(
    "order-max",
    2147483647,
    "order=2147483647 key=order-max parent=null deferred=0",
    "order=2147483647 key=order-max parent=null deferred=0",
  ),
  orderCase(
    "order-min",
    -2147483648,
    "order=-2147483648 key=order-min parent=null deferred=0",
    "order=-2147483648 key=order-min parent=null deferred=0",
  ),
  orderCase("order-over", 2147483648, "poison:22003 deferred=1", refused),
  orderCase("order-under", -2147483649, "poison:22003 deferred=1", refused),
  orderCase("order-null", null, "poison:23502 deferred=1", refused),
  orderCase("order-omitted", undefined, "poison:23502 deferred=1", refused),
  categoryCase("key-number", { ...base("x"), key: 7 }, "order=3 key=7 parent=null deferred=0", refused, "key 7"),
  categoryCase("key-null", { ...base("x"), key: null }, "poison:23502 deferred=1", refused, "key null"),
  categoryCase("key-omitted", without(base("x"), "key"), "poison:23502 deferred=1", refused, "key omitted"),
  categoryCase(
    "parent-number",
    { ...base("parent-number"), parentCategoryId: 7 },
    "order=3 key=parent-number parent=7 deferred=0",
    refused,
    "parentCategoryId 7",
  ),
  categoryCase(
    "parent-null",
    base("parent-null"),
    "order=3 key=parent-null parent=null deferred=0",
    "order=3 key=parent-null parent=null deferred=0",
    "parentCategoryId null",
  ),
  categoryCase(
    "parent-omitted",
    without(base("parent-omitted"), "parentCategoryId"),
    "order=3 key=parent-omitted parent=null deferred=0",
    "order=3 key=parent-omitted parent=null deferred=0",
    "parentCategoryId omitted",
  ),
  {
    label: "itemId 7",
    kind: "item",
    stream: "catalog.item-item-number",
    row: "7",
    facts: [
      ["catalog-item.created", { itemId: 7 }],
      ["catalog-item.published", {}],
    ],
    ts: "ids=[] deferred=0",
    rust: "absent poison:refused deferred=1",
  },
  {
    label: "itemId null",
    kind: "item",
    stream: "catalog.item-item-null",
    row: "item-null",
    facts: [
      ["catalog-item.created", { itemId: null }],
      ["catalog-item.published", {}],
    ],
    ts: "absent poison:23502 deferred=1",
    rust: "absent poison:refused deferred=1",
  },
  {
    label: "itemId omitted",
    kind: "item",
    stream: "catalog.item-item-omitted",
    row: "item-omitted",
    facts: [
      ["catalog-item.created", {}],
      ["catalog-item.published", {}],
    ],
    ts: "absent poison:23502 deferred=1",
    rust: "absent poison:refused deferred=1",
  },
  membershipCase(
    "assign-string",
    ["catalog-item.category-assigned", { categoryId: "7" }],
    'ids=["keep","7"] deferred=0',
    'ids=["keep","7"] deferred=0',
  ),
  membershipCase(
    "assign-number",
    ["catalog-item.category-assigned", { categoryId: 7 }],
    'ids=["keep",7] deferred=0',
    'ids=["keep"] poison:refused deferred=1',
  ),
  membershipCase(
    "assign-null",
    ["catalog-item.category-assigned", { categoryId: null }],
    'ids=["keep",null] deferred=0',
    'ids=["keep"] poison:refused deferred=1',
  ),
  membershipCase(
    "assign-omitted",
    ["catalog-item.category-assigned", {}],
    'ids=["keep",null] deferred=0',
    'ids=["keep"] poison:refused deferred=1',
  ),
  membershipCase(
    "remove-string",
    ["catalog-item.category-removed", { categoryId: "keep" }],
    "ids=[] deferred=0",
    "ids=[] deferred=0",
  ),
  membershipCase(
    "remove-number",
    ["catalog-item.category-removed", { categoryId: 7 }],
    'ids=["keep"] deferred=0',
    'ids=["keep"] poison:refused deferred=1',
  ),
  membershipCase(
    "remove-null",
    ["catalog-item.category-removed", { categoryId: null }],
    'ids=["keep"] deferred=0',
    'ids=["keep"] poison:refused deferred=1',
  ),
  membershipCase(
    "remove-omitted",
    ["catalog-item.category-removed", {}],
    "ids=[] deferred=0",
    'ids=["keep"] poison:refused deferred=1',
  ),
];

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

// Reduce each engine's durable error evidence to a class; no payload or path is retained.
function failureClass(message: string): string {
  // The native example names the stage that refused: input, payload decode or the
  // fixture's bind dictionary. A bind refusal would hide a native coercion, so it is
  // kept distinct from a decode refusal.
  if (/category fixture decode refused/u.test(message)) return "refused";
  if (/category fixture bind refused/u.test(message)) return "bind-refused";
  if (/category fixture input refused/u.test(message)) return "input-refused";
  if (/invalid input syntax for type integer/u.test(message)) return "22P02";
  if (/out of range for type integer/u.test(message)) return "22003";
  if (/null value in column/u.test(message)) return "23502";
  return "other";
}

async function observe(db: PgQueryable, entry: Case): Promise<string> {
  const poison = (
    await db.query<{ error_message: string }>(
      "SELECT error_message FROM event_projection_poison_events WHERE stream_id=$1 AND state='blocked' ORDER BY global_position",
      [entry.stream],
    )
  ).rows.map((row) => "poison:" + failureClass(row.error_message));
  const deferred = (
    await db.query<{ deferred_event_count: number }>(
      "SELECT deferred_event_count FROM event_projection_blocked_streams WHERE stream_id=$1 AND state='blocked'",
      [entry.stream],
    )
  ).rows.reduce((sum, row) => sum + row.deferred_event_count, 0);
  const parts: string[] = [];
  if (entry.kind === "category") {
    const row = (
      await db.query<{ key: string; parent_category_id: string | null; display_order: number }>(
        "SELECT key, parent_category_id, display_order FROM discovery_category_catalog_categories WHERE category_id=$1",
        [entry.row],
      )
    ).rows[0];
    if (row) parts.push(`order=${row.display_order} key=${row.key} parent=${row.parent_category_id}`);
  } else {
    const row = (
      await db.query<{ category_ids: unknown }>(
        "SELECT category_ids FROM discovery_category_catalog_items WHERE catalog_item_id=$1",
        [entry.row],
      )
    ).rows[0];
    parts.push(row ? "ids=" + JSON.stringify(row.category_ids) : "absent");
  }
  return [...parts, ...poison, "deferred=" + deferred].join(" ");
}

it.skipIf(!settings)(
  "characterizes incumbent and native handling of malformed category payload shapes",
  async () => {
    if (!settings) throw new Error("Missing category decode fixture settings.");
    const raw = createPgPool(settings.url.href, {
      max: 4,
      connectionTimeoutMillis: 5000,
      statementTimeoutMillis: 5000,
    });
    let created = false;
    try {
      await withPgTransaction(raw, async (db) => {
        const { rows } = await db.query(
          `SELECT current_user::text = $3::text AS owner, session_user::text = $3::text AS login,
          current_setting('server_version_num')::integer / 10000 AS major,
          shobj_description(d.oid,'pg_database')=$2 AS marked, d.datdba=r.oid AND NOT r.rolsuper AS owns,
          NOT EXISTS (SELECT FROM pg_namespace WHERE nspname NOT IN ('public','information_schema') AND nspname !~ '^pg_') AS fresh
          FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database() AND d.datname=$1`,
          [name, settings.marker, name],
        );
        // Identities are compared in SQL so a mismatch never prints a role name.
        expect(rows).toEqual([{ owner: true, login: true, major: 18, marked: true, owns: true, fresh: true }]);
        await db.query(
          "CREATE SCHEMA category_events; CREATE SCHEMA category_incumbent; CREATE SCHEMA category_native",
        );
      });
      created = true;
      const source = schemaPool(raw, schemas[0]),
        incumbent = schemaPool(raw, schemas[1]),
        native = schemaPool(raw, schemas[2]);
      await source.query(composeModuleSchemaSql({ schemaSql: "" }));
      for (const db of [incumbent, native]) {
        await db.query(
          composeModuleSchemaSql({ schemaSql: discoveryCategorySchemaSql + "\n" + discoverySlugSchemaSql }),
        );
      }
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_category_decode",
        audit: { performedByUserId: "usr_fixture", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      const apply: ProjectorHandler = async (event, ctx) => {
        if (!ctx?.db) throw new Error("Missing pinned category transaction.");
        for (const { sql, values } of nativeStatements(settings.binary, event)) await ctx.db.query(sql, values);
      };
      const append = async (streamId: string, [type, payload]: Fact) =>
        (
          await store.appendToStream({
            streamId,
            context,
            expectedVersion: "any",
            events: [{ eventType: "catalog." + type, payload }],
          })
        )[0]!;

      for (const id of ["7", "keep"])
        await append("catalog.category-" + id, ["category.created", { categoryId: id, ...base("seed-" + id) }]);
      for (const entry of cases) for (const fact of entry.facts) await append(entry.stream, fact);
      const control = categoryCase("control", base("control"), "", "");
      for (const fact of control.facts) await append(control.stream, fact);
      const last = await append("catalog.unrelated-tail", ["unrelated.fact", {}]);

      const engines = [
        ["ts", incumbent, fixtureRunner(incumbent, source).runner],
        ["rust", native, fixtureRunner(native, source, apply).runner],
      ] as const;
      for (const [, , runner] of engines) {
        let position = "0";
        for (let pass = 0; pass < 5 && position !== last.globalPosition; pass++) {
          position = (await runner.runOnce({ settleIdleCheckpoints: true })).lastGlobalPosition;
        }
        expect(position).toBe(last.globalPosition);
      }

      const observed: Record<string, { ts: string; rust: string }> = {};
      const expected: Record<string, { ts: string; rust: string }> = {};
      for (const entry of cases) {
        observed[entry.label] = { ts: await observe(incumbent, entry), rust: await observe(native, entry) };
        expected[entry.label] = { ts: entry.ts, rust: entry.rust };
      }
      const status = async (db: PgQueryable, id: string) =>
        (
          await db.query<{ status: string }>(
            "SELECT status FROM discovery_category_catalog_categories WHERE category_id=$1",
            [id],
          )
        ).rows.map((row) => row.status);
      for (const [, db] of engines) {
        expect(await observe(db, control)).toBe("order=3 key=control parent=null deferred=0");
        // Publication took effect in this engine; the created-but-unpublished seed
        // proves the read distinguishes a draft from an active category.
        expect(await status(db, "control")).toEqual(["active"]);
        expect(await status(db, "keep")).toEqual(["draft"]);
      }
      expect(observed).toEqual(expected);
      const differs = cases.filter((entry) => entry.ts !== entry.rust).length;
      console.info(
        `category decode characterization: ${cases.length} cases, ${differs} differ, control and tail applied in both engines`,
      );
    } finally {
      try {
        if (created) await raw.query("DROP SCHEMA category_events, category_incumbent, category_native CASCADE");
      } finally {
        await closeMultiContextTestPools({ pool: raw });
      }
    }
  },
  120_000,
);
