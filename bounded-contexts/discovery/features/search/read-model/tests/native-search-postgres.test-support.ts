import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { AuthenticatedApiEnv } from "@chase-sets/auth-context";
import {
  createMultiContextTestPools,
  closeMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import { withPgTransaction, type PgQueryable } from "@chase-sets/event-core-postgres";
import {
  createCertificates,
  startSentinel,
  startTlsProxy,
} from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { Hono } from "hono";
import { expect } from "vitest";
import { discoveryItemSearchRoutes } from "../../api/route";
import { createDiscoveryItemSearchRuntime } from "../../api/runtime";
import { createQueryEmbeddingCache } from "../../domain/query-embedding-cache";
import { fixtureCaPath, withNativeProbe } from "../native-suggestion-probe.test-support";

const schema = "discovery_lexical_parity";
const vector = [1, ...Array<number>(1023).fill(0)];
const columns = {
  discovery_search_items:
    "catalog_item_id, slug, language_code, title_i18n, title, subtitle_i18n, subtitle, display_badges, description_i18n, description, blueprint_id, blueprint_name, status, category_names, category_slugs, tags, image_urls, product_asset_sets, image_fallback, lowest_price_amount, lowest_price_currency_code, visible_quantity, updated_at, search_text, search_text_simple, field_filter_values, reference_filter_values, dimension_filter_values, dimension_list_key, set_code, card_number, search_embedding",
  discovery_search_item_identity_terms: "term",
  discovery_search_catalog_dimension_options:
    "dimension_id, option_id, code, label, numeric_value, status, display_order",
  discovery_market_listings:
    "catalog_catalog_item_id, listing_id, selected_options, price_amount, price_currency_code, account_id, status, listing_stream_version, product_measure_snapshot, quantity_cap, supply_total_quantity, active_held_quantity",
  discovery_market_accounts: "account_id, status, seller_listing_availability_status",
  discovery_offer_demand_matches:
    "catalog_catalog_item_id, offer_id, selected_options, buyer_account_id, status, offer_stream_version, price_currency_code",
  discovery_buyer_offer_standing: "account_id, offers_away",
} as const;

function mounted(db: PgQueryable, rescueEnabled: boolean) {
  const services = createDiscoveryItemSearchRuntime(
    { db, eventStore: {} as never, checkpointStore: {} as never },
    {
      resolveQueryVocabulary: async () => ({ expansions: {} }),
      rescueEnabled,
      cache: createQueryEmbeddingCache(),
      provider: {
        model: "fixture",
        dimensions: 1024,
        embed: async (texts) => ({ vectors: texts.map(() => vector), totalTokens: 0 }),
      },
    },
  );
  return new Hono<AuthenticatedApiEnv>().route("/api/marketplace/items", discoveryItemSearchRoutes(services));
}

type Page = {
  items: {
    catalog_item_id: string;
    card_variant: string | null;
    market_summary?: { lowest_price_currency_code: string | null; lowest_price_amount: string | null };
  }[];
  nextCursor: string | null;
  retrievalMode: string;
  interpretation?: unknown;
  category_counts: unknown[];
};
function digest(value: unknown) {
  const json = JSON.stringify(value, (_key: string, item: unknown): unknown => {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const record = item as Record<string, unknown>;
      return Object.fromEntries(
        Object.keys(record)
          .sort()
          .map((k) => [k, record[k]]),
      );
    }
    return item;
  });
  return createHash("sha256").update(json).digest("hex");
}

async function seedMore(db: PgQueryable) {
  await db.query(
    `UPDATE discovery_search_items SET field_filter_values=(
 SELECT jsonb_agg(v || jsonb_build_object('label','style','valueLabel',v->>'value','sortKind','number-desc','sortValue',CASE WHEN v->>'value'='classic' THEN '11' ELSE '2' END)) FROM jsonb_array_elements(field_filter_values) v),
 reference_filter_values=jsonb_build_array(jsonb_build_object('typeKey','set','referenceId',CASE WHEN catalog_item_id='cat_e' THEN 'sv5' ELSE 'sv4' END,'label','set','referenceLabel','ref','sortKind','date-desc','sortValue',CASE WHEN catalog_item_id='cat_e' THEN '2025-01' ELSE '2026-01' END)),
 search_embedding=CASE WHEN catalog_item_id IN ('cat_a','cat_b') THEN $1::halfvec END`,
    [JSON.stringify(vector)],
  );
  await db.query(
    "INSERT INTO discovery_search_catalog_dimension_options(option_id,dimension_id,code,label) VALUES ('opt_mint','dim_seed_condition','mint','mint')",
  );
  await db.query(
    `UPDATE discovery_search_items AS item SET blueprint_id=printed.blueprint_id,
 field_filter_values=field_filter_values || jsonb_build_array(jsonb_build_object('fieldId','fld_seed_card_variant','label','Card Variant','value',lower(printed.label),'valueLabel',printed.label))
 FROM (VALUES ('cat_a','bpr_seed_lorcana_card_print','Nonfoil'),('cat_b','bpr_seed_magic_card_print','Foil'),
 ('cat_c','bpr_seed_pokemon_sealed_product','booster-pack'),('cat_d','bpr_seed_pokemon_card_single','Standard Set')) AS printed(id,blueprint_id,label)
 WHERE item.catalog_item_id=printed.id`,
  );
  await db.query(
    `UPDATE discovery_search_items SET dimension_filter_values=dimension_filter_values || '[{"dimensionId":"dim_seed_condition","optionId":"opt_mint","label":"condition","optionLabel":"mint"}]'::jsonb WHERE catalog_item_id='cat_a'`,
  );
  await db.query(`INSERT INTO discovery_market_listings
 (listing_id,account_id,inventory_item_id,catalog_catalog_item_id,product_id,price_amount,price_currency_code,listing_stream_version,quantity_cap,supply_total_quantity,active_held_quantity,status,product_measure_snapshot,selected_options)
 VALUES ('cat_a_eur','seller','cat_a_eur','cat_a','cat_a','8.00','EUR',1,2,2,0,'active','{}','[{"dimensionId":"form","optionId":"raw"}]')`);
}

export async function compareNativeSearch(connection: string, seed: (db: PgQueryable) => Promise<void>) {
  const target = new URL(connection);
  const binary = process.env.DISCOVERY_SEARCH_NATIVE_PARITY_BINARY;
  const marker = process.env.DISCOVERY_SEARCH_NATIVE_PARITY_MARKER;
  assert(binary && isAbsolute(binary) && marker && /^[a-f0-9]{64}$/.test(marker) && target.port !== "5432");
  const pools = createMultiContextTestPools({ admin: connection });
  const { admin } = pools;
  const role = "search_reader_" + randomUUID().replaceAll("-", "");
  const password = randomUUID();
  const dir = await mkdtemp(join(tmpdir(), "native-search-reader-"));
  try {
    const gate = await admin.query(
      `SELECT current_setting('server_version_num')::int / 10000 = 18 AND
      current_database() = 'discovery_lexical_native_parity' AND current_user = current_database()
      AND pg_catalog.shobj_description(oid,'pg_database')=$1 AS marked
      FROM pg_catalog.pg_database WHERE datname=current_database()`,
      ["discovery-search-native:" + marker],
    );
    assert.deepEqual(gate.rows, [{ marked: true }], "not the externally marked fixture");
    const hba = await admin.query(
      `SELECT EXISTS(SELECT FROM pg_hba_file_rules WHERE type='host' AND database=ARRAY['all'] AND user_name=ARRAY['all'] AND auth_method='scram-sha-256' AND error IS NULL) AS scram`,
    );
    assert.deepEqual(hba.rows, [{ scram: true }]);
    await withPgTransaction(admin, async (db) => {
      await db.query("CREATE EXTENSION vector WITH SCHEMA public");
      await db.query("CREATE EXTENSION pg_trgm WITH SCHEMA public");
      await seed(db);
      await seedMore(db);
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
      await db.query(`ALTER ROLE ${role} SET default_transaction_read_only=on`);
      await db.query(`ALTER ROLE ${role} SET search_path TO ${schema},public,pg_catalog`);
      await db.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
      for (const [table, fields] of Object.entries(columns))
        await db.query(`GRANT SELECT (${fields}) ON ${schema}.${table} TO ${role}`);
    });
    const direct = new URL(connection);
    direct.username = role;
    direct.password = password;
    const restricted = createMultiContextTestPools({ reader: direct.href });
    try {
      await withPgTransaction(
        restricted.reader,
        async (db) => {
          await db.query("SET TRANSACTION READ WRITE");
          assert.deepEqual((await db.query("SELECT system_user = 'scram-sha-256:'||current_user AS scram")).rows, [
            { scram: true },
          ]);
          // The refused write fails its transaction, which then could not commit.
          await db.query("SAVEPOINT refused");
          await expect(db.query(`DELETE FROM ${schema}.discovery_search_items WHERE false`)).rejects.toMatchObject({
            code: "42501",
          });
          await db.query("ROLLBACK TO SAVEPOINT refused");
        },
        { isolationLevel: "repeatable read" },
      );
      await expect(
        restricted.reader.query("SELECT embedding_model FROM discovery_search_items LIMIT 0"),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await closeMultiContextTestPools(restricted);
    }
    const certs = await createCertificates(dir);
    await copyFile(certs.caA, fixtureCaPath(dir));
    const sentinel = await startSentinel();
    try {
      const proxy = await startTlsProxy(certs.serverA, { host: "127.0.0.1", port: Number(target.port) });
      try {
        const login = new URL(direct);
        login.hostname = "localhost";
        login.port = String(proxy.port);
        login.search = new URLSearchParams({
          sslmode: "verify-full",
          uselibpqcompat: "true",
          sslrootcert: fixtureCaPath(dir),
        }).toString();
        await withNativeProbe(binary, dir, sentinel.port, async (probe) => {
          const attempt = () => probe({ login: login.href, role, query: "", rescue: false, expected: "" });
          login.password = randomUUID();
          await expect(attempt()).rejects.toThrow("verified login refused");
          login.password = password;
          await copyFile(certs.caB, fixtureCaPath(dir));
          await expect(attempt()).rejects.toThrow("verified login refused");
          await copyFile(certs.caA, fixtureCaPath(dir));
          expect(
            await probe({
              login: login.href,
              role: "search_reader_" + randomUUID().replaceAll("-", ""),
              query: "",
              rescue: false,
              expected: "",
            }),
          ).toEqual(["identity refused"]);
          const completed = new Set<string>();
          async function compare(q: string, rescue = false, oracleRescue = rescue) {
            const answer = await withPgTransaction(admin, async (tx) => {
              await tx.query(`SET LOCAL search_path TO ${schema},public,pg_catalog`);
              const res = await mounted(tx, oracleRescue).request("/api/marketplace/items?" + q);
              expect(res.status).toBe(200);
              expect(res.headers.get("content-type")?.split(";")[0]).toBe("application/json");
              return (await res.json()) as Page;
            });
            const reply = await probe({
              login: login.href,
              role,
              query: q,
              rescue,
              expected: digest({ status: 200, type: "application/json", body: answer }),
            });
            expect(reply).toEqual(["matched", expect.any(Array)]);
            assert(Array.isArray(reply) && Array.isArray(reply[1]));
            const kinds = new Set<string>();
            for (const k of reply[1] as unknown[]) {
              assert(typeof k === "string");
              kinds.add(k);
              completed.add(k);
            }
            return { answer, kinds };
          }
          const ranked = "search=charizard&limit=2&includeTotal=true";
          const first = await compare(ranked);
          expect(first.answer.items.map((i) => [i.catalog_item_id, i.card_variant])).toEqual([
            ["cat_b", "Foil"],
            ["cat_c", null],
          ]);
          expect(first.answer.category_counts.length).toBeGreaterThan(0);
          const cursor = first.answer.nextCursor;
          assert(cursor);
          const payload = JSON.parse(Buffer.from(cursor, "base64url").toString()) as { rank: number };
          expect(payload.rank).not.toBe(Math.fround(payload.rank));
          const next = await compare(ranked + "&cursor=" + encodeURIComponent(cursor));
          expect(next.answer.items.map((i) => i.catalog_item_id)).toEqual(["cat_a", "cat_d"]);
          expect(next.answer.items[0]?.market_summary).toMatchObject({
            lowest_price_amount: null,
            lowest_price_currency_code: null,
          });
          await compare("sort=newest&cursor=invalid");
          await compare("sort=title_asc");
          await compare("category=singles&field.style=classic&reference.set=sv4");
          await compare("dimension.form=raw&inStock=true&marketActivity=any&sort=price_asc");
          expect(
            (await compare("dimension.form=raw&marketActivity=offers")).answer.items.map((i) => i.catalog_item_id),
          ).toEqual(["cat_b"]);
          const structured = await compare("search=SV+0007%2F198");
          expect(structured.answer.retrievalMode).toBe("structured");
          expect(structured.answer.items.map((i) => i.card_variant)).toEqual(["Standard Set"]);
          expect((await compare("search=SV+0009")).answer.items).toHaveLength(0);
          expect((await compare("search=charzard")).answer.retrievalMode).toBe("corrected");
          expect((await compare("search=mint+charizard")).answer.interpretation).toBeDefined();
          const rescued = await compare("search=unmatched", true);
          expect(rescued.answer.retrievalMode).toBe("rescue");
          expect(rescued.answer.items.map((i) => i.card_variant)).toEqual(["Nonfoil", "Foil"]);
          expect(rescued.kinds.has("SemanticCandidates")).toBe(true);
          expect([...completed].sort()).toEqual(
            [
              "LexicalPage",
              "LexicalTotal",
              "CategoryCounts",
              "FacetSummary",
              "FieldFacetValues",
              "ReferenceFacetValues",
              "DimensionFacetValues",
              "MarketDimensionFacetValues",
              "StructuredPoint",
              "MarketSummary",
              "CorrectionTerms",
              "CatalogOptions",
              "ServedSetCodes",
              "SemanticCandidates",
            ].sort(),
          );
          // Shadow only the unqualified vector type, not any operator or data relation.
          await admin.query(`CREATE DOMAIN ${schema}.halfvec AS text`);
          const fallback = await compare("search=unmatched", true, false);
          expect(fallback.answer.retrievalMode).toBe("lexical");
          expect(fallback.kinds.has("SemanticCandidates")).toBe(false);
          expect((await compare(ranked, true, false)).answer.nextCursor).toBe(cursor);
        });
        expect(sentinel.connections()).toBe(0);
      } finally {
        await proxy.close();
      }
    } finally {
      await sentinel.close();
    }
  } finally {
    await closeMultiContextTestPools(pools);
    await rm(dir, { recursive: true, force: true });
  }
}
