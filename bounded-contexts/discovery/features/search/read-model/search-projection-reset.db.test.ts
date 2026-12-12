import { expect, it } from "vitest";
import {
  composeModuleSchemaSql,
  createProjectionAwarePool,
  rebuildProjectionGroup,
  resetProjectionGroup,
  resolveModuleProjectionGroups,
} from "@chase-sets/bounded-context-runtime";
import { closeMultiContextTestPools } from "@chase-sets/bounded-context-runtime/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  createPgPool,
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { platformPolicySchemaSql } from "@chase-sets/platform-policy/schema";
import { module as discovery } from "../../../index";
import { discoveryMarketSchemaSql } from "../../../support/market-support/schema";
import { discoverySlugSchemaSql } from "../../../support/runtime-support/slug-schema";
import { discoverySearchSchemaSql, discoverySearchSchemaMigrations } from "./schema";
import {
  configure,
  data,
  key,
  name,
  progress,
  replay,
  runner,
  schemaPool,
  type Statement,
} from "./search-projection-replay.test-support";
import { installSimilarItemsReaderView } from "./similar-items-reader-views";
import { installDiscoverySuggestionReaderView } from "./suggestion-reader-view";
import { discoverySuggestionVocabularyReaderViewSql } from "./suggestion-vocabulary-reader-view";
import { queryVocabularyPolicy } from "../domain/query-vocabulary-policy";

const settings = configure(
  process.env.DISCOVERY_SEARCH_RESET_PARITY_URL,
  process.env.DISCOVERY_SEARCH_RESET_PARITY_MARKER,
  process.env.DISCOVERY_SEARCH_RESET_PARITY_BINARY,
);
const projection = "discovery-search-item-projection";

async function seedEvents(source: PgTransactionalPool) {
  await source.query(composeModuleSchemaSql({ schemaSql: "" }));
  const store = createPostgresEventStore({ pool: source });
  const context = {
    tenantId: "tnt_reset_fixture",
    audit: { performedByUserId: "usr_fixture", forAccountId: "acc_fixture" },
  } as EventStoreContext;
  for (const [itemId, title] of [
    ["a", "Amber"],
    ["b", "Blue"],
    ["z", "Box"],
  ] as const) {
    await store.appendToStream({
      streamId: "catalog.item-" + itemId,
      context,
      expectedVersion: "any",
      events: [
        { eventType: "catalog.catalog-item.created", payload: { itemId, title, description: "Print" } },
        { eventType: "catalog.catalog-item.published", payload: {} },
      ],
    });
  }
}

async function populate(target: PgTransactionalPool, source: PgTransactionalPool) {
  await target.query(
    composeModuleSchemaSql({
      schemaSql: [
        discoverySearchSchemaSql,
        discoverySlugSchemaSql,
        discoveryMarketSchemaSql,
        platformPolicySchemaSql,
      ].join("\n"),
    }),
  );
  for (const migration of discoverySearchSchemaMigrations)
    for (const statement of migration.statements) await target.query(statement);

  const subscription = runner(target, source);
  await expect(subscription.runOnce()).resolves.toMatchObject({ processed: 6, blockedStreams: 0 });
  await target.query(`UPDATE discovery_search_items SET
    search_embedding=array_fill(0.25::real,ARRAY[1024])::halfvec(1024),
    embedding_updated_at='2025-01-01Z',embedding_model='fixture';
    UPDATE discovery_search_catalog_items SET title='Ruby', title_i18n='{"defaultLocale":"en","values":{"en":"Ruby"}}' WHERE catalog_item_id='a';
    INSERT INTO discovery_search_product_contents
      (line_id,container_catalog_item_id,contained_catalog_item_id,content_type_id,content_search_text,updated_at)
      VALUES ('line','z','a','insert','stale','2025-01-01Z');
    INSERT INTO discovery_slug_redirects VALUES ('item','old','a','new','2025-01-01Z');
    INSERT INTO discovery_market_accounts (account_id) VALUES ('seller');
    INSERT INTO discovery_market_listings
      (listing_id, account_id, inventory_item_id, catalog_catalog_item_id, product_id, product_measure_snapshot,
       price_amount, price_currency_code, listing_stream_version, quantity_cap, status)
      VALUES ('listing','seller','stock','a','product','{}','17','USD',1,7,'active')`);
  await target.query(
    "INSERT INTO event_projection_cascade_progress (projection_key,event_id,cascade_ordinal,cursor_id) VALUES ($1,'pending',0,'a')",
    [key],
  );
  await target.query(
    `INSERT INTO platform_policy_documents
    (document_id,policy_key,context_name,schema_summary,status,value,effective_from,created_at,updated_at)
    VALUES ('word',$1,'discovery','fixture','active','{}','2025-01-01Z','2025-01-01Z','2025-01-01Z')`,
    [queryVocabularyPolicy.policyKey],
  );
  await withPgTransaction(target, async (db) => {
    await installDiscoverySuggestionReaderView(db);
    await installSimilarItemsReaderView(db);
    await db.query(discoverySuggestionVocabularyReaderViewSql);
  });

  const services = discovery.createServices(createProjectionAwarePool(target), {});
  const groups = discovery.buildProjectionGroups!(services).filter((g) => g.projectionName === projection);
  expect(groups).toMatchObject([{ projectionRevision: 2, resetStrategy: "generation-cutover" }]);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "discovery",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: { ...discovery, buildProjectionGroups: () => groups },
      },
    ],
    [subscription],
  );
  return group!;
}

// Index names depend on the generation. Compare the entire access definition,
// uniqueness, readiness and validity, not the generated names.
async function indexes(db: PgQueryable) {
  return (
    await db.query(`SELECT c.relname,i.indisprimary,i.indisunique,i.indisvalid,i.indisready,
    substring(pg_get_indexdef(i.indexrelid) from ' USING .*') AS definition
    FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid
    WHERE c.oid IN ('discovery_search_items'::regclass,'discovery_search_item_identity_terms'::regclass)
    ORDER BY 1,2,3,4,5,6`)
  ).rows;
}

async function readers(db: PgQueryable) {
  const bindings = (
    await db.query<{ reader: string; view_oid: number; relation: string; target_oid: number; definition: string }>(`
    SELECT DISTINCT v.relname AS reader, v.oid AS view_oid, t.relname AS relation, t.oid AS target_oid,
      pg_get_viewdef(v.oid) AS definition
    FROM pg_class v JOIN pg_rewrite r ON r.ev_class=v.oid
    JOIN pg_depend d ON d.classid='pg_rewrite'::regclass AND d.objid=r.oid AND d.refclassid='pg_class'::regclass
    JOIN pg_class t ON t.oid=d.refobjid AND t.relkind='r'
    WHERE v.relnamespace='public'::regnamespace AND v.relname IN
      ('discovery_similar_items_reader','discovery_suggestion_items','discovery_suggestion_vocabulary_candidates')
    ORDER BY reader`)
  ).rows;
  const [oids] = (
    await db.query<{ live: number; retired: number | null; policy: number; terms: number }>(`SELECT
    'discovery_search_items'::regclass::oid AS live, to_regclass('discovery_search_items_rebuild')::oid AS retired,
    'platform_policy_documents'::regclass::oid AS policy, 'discovery_search_item_identity_terms'::regclass::oid AS terms`)
  ).rows;
  const rows = (
    await db.query(`SELECT
    (SELECT title FROM discovery_search_items WHERE catalog_item_id='a') AS live,
    (SELECT title FROM discovery_similar_items_reader WHERE catalog_item_id='a') AS similar,
    (SELECT title FROM discovery_suggestion_items WHERE catalog_item_id='a') AS suggestion,
    (SELECT document_id FROM discovery_suggestion_vocabulary_candidates) AS vocabulary`)
  ).rows;
  return { bindings, oids: oids!, rows };
}

async function snapshot(db: PgQueryable) {
  const views = await readers(db);
  return {
    data: await data(db),
    retired:
      views.oids.retired === null
        ? []
        : (
            await db.query(`
      SELECT 'items' AS kind,to_jsonb(t)::text AS value FROM discovery_search_items_rebuild t
      UNION ALL SELECT 'terms',to_jsonb(t)::text FROM discovery_search_item_identity_terms_rebuild t
      ORDER BY kind,value`)
          ).rows,
    progress: await progress(db),
    indexes: await indexes(db),
    generation: (
      await db.query("SELECT active_generation,rebuilding_generation,state FROM event_projection_group_generations")
    ).rows,
    views,
  };
}
function comparable(s: Awaited<ReturnType<typeof snapshot>>) {
  return {
    ...s,
    views: {
      rows: s.views.rows,
      bindings: s.views.bindings.map(({ reader, relation, definition }) => ({ reader, relation, definition })),
    },
  };
}

type Stage = "swap" | "progress" | "first" | "dependent" | "second";
async function run(
  target: PgTransactionalPool,
  source: PgTransactionalPool,
  traces: Map<Stage, Statement[]>,
  binary?: string,
) {
  const group = await populate(target, source);
  const before = await snapshot(target);
  expect(before.progress.checkpoint).toHaveLength(1);
  expect(before.progress.ledger).toHaveLength(6);
  expect(before.progress.cascade).toHaveLength(1);
  expect(before.indexes).toContainEqual(expect.objectContaining({ definition: expect.stringContaining("USING hnsw") }));
  expect(before.indexes).toContainEqual(
    expect.objectContaining({ definition: expect.stringContaining("gin_trgm_ops") }),
  );
  const original = before.views;
  expect(original.rows).toEqual([{ live: "Amber", similar: "Amber", suggestion: "Amber", vocabulary: "word" }]);
  expect(original.bindings.map((b) => b.target_oid)).toEqual([
    original.oids.live,
    original.oids.live,
    original.oids.policy,
  ]);
  const ids = original.bindings.map((b) => b.view_oid);
  const rust = binary && replay(binary);

  function attempt(stage: Stage) {
    if (!rust) traces.set(stage, []);
    const trace = traces.get(stage)!;
    return {
      ...group,
      async reset(context, options) {
        if (!options?.db) throw new Error("Missing generation transaction");
        const tx = options.db;
        let market = 0;
        const port: PgQueryable = {
          async query<Row>(sql: string, values: readonly unknown[] = []) {
            if (!rust) trace.push({ sql, values });
            const result = await tx.query<Row>(sql, values);
            if (sql.startsWith("ALTER TABLE discovery_search_items_previous") && stage === "swap") {
              throw new Error("interrupted between swaps");
            }
            if (
              sql.startsWith("UPDATE discovery_search_items_rebuild AS item") &&
              ++market === 1 &&
              stage === "first"
            ) {
              expect(
                (
                  await tx.query(
                    "SELECT visible_quantity FROM discovery_search_items_rebuild WHERE catalog_item_id='a'",
                  )
                ).rows,
              ).toEqual([{ visible_quantity: 7 }]);
              // A different session commits after shadow population but before
              // the cutover lock. The first market pass cannot see this write.
              await target.query(
                "UPDATE discovery_market_listings SET price_amount='23',active_held_quantity=2 WHERE listing_id='listing'",
              );
            }
            return result;
          },
        };
        if (rust) await rust.reset(trace, port);
        else await group.reset(context, { ...options, db: port });
        expect(market).toBe(2);
      },
      subscriptionRunners: group.subscriptionRunners.map((sub) => ({
        ...sub,
        async reset(context, options) {
          await sub.reset(context, options);
          if (!options?.db) throw new Error("Missing progress transaction");
          expect(await progress(options.db)).toEqual({ checkpoint: [], ledger: [], marker: [], cascade: [] });
          if (stage === "progress") throw new Error("interrupted after progress reset");
        },
      })),
    } satisfies typeof group;
  }
  await expect(resetProjectionGroup(attempt("swap"))).rejects.toThrow("interrupted between swaps");
  expect(await snapshot(target)).toEqual(before);
  await expect(resetProjectionGroup(attempt("progress"))).rejects.toThrow("interrupted after progress reset");
  expect(await snapshot(target)).toEqual(before);

  await expect(resetProjectionGroup(attempt("first"))).resolves.toMatchObject({ generation: "2" });
  const first = await snapshot(target);
  expect(first.progress).toEqual({ checkpoint: [], ledger: [], marker: [], cascade: [] });
  expect(first.generation).toEqual([{ active_generation: "1", rebuilding_generation: "2", state: "rebuilding" }]);
  expect(first.indexes).toEqual(before.indexes);
  expect(first.views.oids.live).not.toEqual(original.oids.live);
  expect(first.views.oids.terms).not.toEqual(original.oids.terms);
  expect(first.views.oids.retired).toEqual(original.oids.live);
  expect(first.retired).toEqual(before.data.filter((row) => row.kind === "items" || row.kind === "terms"));
  expect(first.views.bindings.map((b) => b.view_oid)).toEqual(ids);
  expect(first.views.bindings).toMatchObject([
    {
      reader: "discovery_similar_items_reader",
      relation: "discovery_search_items_rebuild",
      target_oid: original.oids.live,
    },
    { reader: "discovery_suggestion_items", relation: "discovery_search_items", target_oid: first.views.oids.live },
    {
      reader: "discovery_suggestion_vocabulary_candidates",
      relation: "platform_policy_documents",
      target_oid: original.oids.policy,
    },
  ]);
  expect(first.views.rows).toEqual([{ live: "Ruby", similar: "Amber", suggestion: "Ruby", vocabulary: "word" }]);
  console.info(
    "reset bindings",
    JSON.stringify({
      engine: rust ? "native" : "incumbent",
      ...first.views.oids,
      views: first.views.bindings.map(({ reader, view_oid, target_oid, relation }) => ({
        reader,
        view_oid,
        target_oid,
        relation,
      })),
      rows: first.views.rows,
    }),
  );
  expect(
    (
      await target.query(`SELECT catalog_item_id,search_embedding IS NOT NULL AS embedded, embedding_model,
    embedding_updated_at IS NOT NULL AS dated,lowest_price_amount::int AS price,lowest_price_currency_code AS currency,visible_quantity
    FROM discovery_search_items WHERE catalog_item_id IN ('a','b') ORDER BY 1`)
    ).rows,
  ).toEqual([
    {
      catalog_item_id: "a",
      embedded: false,
      embedding_model: null,
      dated: false,
      price: 23,
      currency: "USD",
      visible_quantity: 5,
    },
    {
      catalog_item_id: "b",
      embedded: true,
      embedding_model: "fixture",
      dated: true,
      price: null,
      currency: null,
      visible_quantity: null,
    },
  ]);
  expect(
    (
      await target.query(`SELECT
    (SELECT content_search_text FROM discovery_search_product_contents) AS line,
    (SELECT search_text_simple @@ plainto_tsquery('simple','ruby') FROM discovery_search_items WHERE catalog_item_id='z') AS folded,
    (SELECT term FROM discovery_search_item_identity_terms WHERE catalog_item_id='a') AS term,
    (SELECT target_slug FROM discovery_slug_redirects WHERE slug='old') AS redirect`)
    ).rows,
  ).toEqual([{ line: "Ruby", folded: true, term: "ruby", redirect: "new" }]);

  // Characterize the incumbent defect, not a desired lifecycle. No CASCADE:
  // the stale view both serves retired data and blocks the next DROP.
  await expect(resetProjectionGroup(attempt("dependent"))).rejects.toMatchObject({ code: "2BP01" });
  expect(await snapshot(target)).toEqual(first);
  // Explicit fixture-only owner action to allow another complete generation.
  await withPgTransaction(target, installSimilarItemsReaderView);
  const rebound = await readers(target);
  expect(rebound.bindings.map((b) => b.view_oid)).toEqual(ids);
  expect(rebound.rows).toEqual([{ live: "Ruby", similar: "Ruby", suggestion: "Ruby", vocabulary: "word" }]);
  await rebuildProjectionGroup(attempt("second"));
  const second = await snapshot(target);
  expect(second.generation).toEqual([{ active_generation: "3", rebuilding_generation: null, state: "active" }]);
  expect(second.progress.checkpoint).toHaveLength(1);
  expect(second.progress.ledger).toHaveLength(6);
  expect(second.indexes).toEqual(before.indexes);
  expect(second.views.oids.retired).toBe(first.views.oids.live);
  expect(second.retired).toEqual(first.data.filter((row) => row.kind === "items" || row.kind === "terms"));
  expect(second.views.oids.live).not.toBe(first.views.oids.live);
  expect(second.views.bindings.map((b) => b.view_oid)).toEqual(ids);
  expect(second.views.bindings.map((b) => b.target_oid)).toEqual([
    first.views.oids.live,
    second.views.oids.live,
    original.oids.policy,
  ]);
  return [before, first, second].map(comparable);
}

it.skipIf(!settings)(
  "resets populated search generations atomically and characterizes reader bindings across swaps",
  async () => {
    if (!settings) throw new Error("Missing reset settings");
    const raw = createPgPool(settings.url.href, {
      max: 4,
      connectionTimeoutMillis: 5000,
      statementTimeoutMillis: 10000,
    });
    let created = false,
      rotated = false;
    try {
      await withPgTransaction(raw, async (db) => {
        const { rows } = await db.query(
          `SELECT current_user::text=$1 AND session_user::text=$1 AND d.datdba=r.oid AND NOT r.rolsuper AS owner,
        current_setting('server_version_num')::integer / 10000 AS major,
        shobj_description(d.oid,'pg_database')=$2 AS marked,
        NOT EXISTS (SELECT FROM pg_namespace WHERE nspname NOT IN ('public','information_schema') AND nspname !~ '^pg_')
          AND NOT EXISTS (SELECT FROM pg_class WHERE relnamespace='public'::regnamespace) AS fresh,
        (SELECT count(*) FROM pg_extension WHERE extname IN ('vector','pg_trgm') AND extnamespace='public'::regnamespace)=2 AS extensions
        FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database() AND d.datname=$1`,
          [name, settings.marker],
        );
        expect(rows).toEqual([{ owner: true, major: 18, marked: true, fresh: true, extensions: true }]);
        // Both owner installers qualify public literally. Keep the original
        // extension schema intact and give each engine a fresh public schema.
        await db.query(
          "ALTER SCHEMA public RENAME TO search_extensions; CREATE SCHEMA public; CREATE SCHEMA search_events",
        );
      });
      created = true;
      const source = schemaPool(raw, "search_events"),
        target = schemaPool(raw, "public");
      await seedEvents(source);
      const traces = new Map<Stage, Statement[]>();
      const incumbent = await run(target, source, traces);
      await raw.query("ALTER SCHEMA public RENAME TO search_incumbent; CREATE SCHEMA public");
      rotated = true;
      const native = await run(target, source, traces, settings.binary);
      expect(native).toEqual(incumbent);
    } finally {
      try {
        if (created)
          await withPgTransaction(raw, async (db) => {
            await db.query(
              "ALTER SCHEMA public RENAME TO search_native; ALTER SCHEMA search_extensions RENAME TO public",
            );
            await db.query("DROP SCHEMA search_native, search_events CASCADE");
            if (rotated) await db.query("DROP SCHEMA search_incumbent CASCADE");
          });
      } finally {
        await closeMultiContextTestPools({ pool: raw });
      }
    }
  },
  120_000,
);
