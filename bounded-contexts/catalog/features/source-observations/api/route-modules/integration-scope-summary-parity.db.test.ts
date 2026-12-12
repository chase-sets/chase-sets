import { execFileSync } from "node:child_process";
import { isAbsolute, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { describe, expect, it, vi } from "vitest";
import { catalogScopeRegistrySchemaSql } from "../../../scope-registry/read-model/schema";
import { listSourceObservationIntegrationScopes } from "../../read-model/queries";
import { catalogSourceObservationSchemaSql } from "../../read-model/schema";
import type { SourceObservationRouteServices } from "../route";
import { buildApp, viewOnlyActor } from "./route-test-harness";

const database = "catalog_scope_summary_parity";
const targetFormat = new RegExp(
  `^postgres(?:ql)?://${database}:[a-zA-Z0-9_-]+@127\\.0\\.0\\.1:[1-9][0-9]{0,4}/${database}$`,
  "u",
);
const requestPath = "/source-observations/integration-scopes";

function parityConfig(raw?: string, marker?: string, binary?: string) {
  // The wire probe can also be used by the provider-free test by itself.
  if (raw === undefined && marker === undefined) return undefined;
  const url = raw && targetFormat.test(raw) ? URL.parse(raw) : null;
  if (
    !url ||
    Number(url.port) > 65_535 ||
    url.port === "5432" ||
    !marker ||
    !/^[a-f0-9]{64}$/u.test(marker) ||
    !binary ||
    !isAbsolute(binary) ||
    /^[/\\]{2}/u.test(binary)
  ) {
    throw new Error("Expected complete scope-summary parity opt-in for a marked nondefault IPv4 loopback database.");
  }
  return { url: url.href, marker, binary };
}

const wireBinary = process.env.CATALOG_INTEGRATION_SCOPE_SUMMARY_WIRE_BINARY;
const config = parityConfig(
  process.env.CATALOG_INTEGRATION_SCOPE_SUMMARY_PARITY_PG_URL,
  process.env.CATALOG_INTEGRATION_SCOPE_SUMMARY_PARITY_MARKER,
  wireBinary,
);

async function assertDisposableTarget(db: PgQueryable, marker: string) {
  const result = await db.query(
    `SELECT current_user::text AS role,
            pg_catalog.current_setting('server_version_num')::integer / 10000 AS major,
            pg_catalog.shobj_description(oid, 'pg_database') = $2 AS marked,
            pg_catalog.pg_get_userbyid(datdba) = current_user AS owned,
            pg_catalog.to_regnamespace('catalog_scope_summary_parity') IS NULL
              AND pg_catalog.to_regclass('public.catalog_source_observation_integration_scope_summaries') IS NULL
              AND pg_catalog.to_regclass('public.catalog_source_observations') IS NULL AS empty
       FROM pg_catalog.pg_database
      WHERE datname = $1 AND datname = pg_catalog.current_database()`,
    [database, `catalog-scope-summary-parity:${marker}`],
  );
  if (!isDeepStrictEqual(result.rows, [{ role: database, major: 18, marked: true, owned: true, empty: true }])) {
    throw new Error("Scope summary parity refused an unbound or nonempty database.");
  }
}

type Wire = Readonly<{ status: number; contentType: string | null; body: unknown; statement: unknown }>;

function probe(binary: string, query: string, method: "GET" | "HEAD", rows: unknown): Wire {
  try {
    const parsed = JSON.parse(
      execFileSync(binary, [], {
        input: JSON.stringify([{ query, method, permissions: ["catalog.view"], rows }]),
        encoding: "utf8",
        env: {},
        timeout: 5_000,
        maxBuffer: 128 * 1024,
      }),
    ) as Wire[];
    if (!Array.isArray(parsed) || parsed.length !== 1) throw new Error("Invalid frame.");
    return parsed[0]!;
  } catch {
    throw new Error("Scope summary parity probe did not return one bounded response.");
  }
}

function assertSameRead(statement: unknown, sql: string, values: readonly unknown[]) {
  // Join only the known incumbent template's layout lines. Compare the Rust
  // command byte-for-byte after that; no rewriting inside SQL string literals.
  const expected = sql
    .replace("\n     \n     ORDER BY ", " ORDER BY ")
    .replace("\n     WHERE ", " WHERE ")
    .replace("\n     ORDER BY ", " ORDER BY ");
  if (
    !expected.startsWith("SELECT\n       provider_key,") ||
    !expected.includes("FROM catalog_source_observation_integration_scope_summaries ") ||
    !expected.endsWith("ORDER BY latest_observed_at DESC, provider_key ASC, language_code ASC") ||
    !isDeepStrictEqual(statement, { sql: expected, values })
  ) {
    throw new Error("Scope summary parity refused a different statement or parameter binding.");
  }
}

describe("Catalog scope summary parity admission", () => {
  const binary = resolve("synthetic-scope-summary-probe");
  const marker = "a".repeat(64);
  const url = `postgresql://${database}:fixture-only@127.0.0.1:38507/${database}`;

  it("refuses partial, remote, default-port and option-bearing targets", () => {
    expect(parityConfig(undefined, undefined, binary)).toBeUndefined();
    expect(parityConfig(url, marker, binary)).toStrictEqual({ url, marker, binary });
    for (const invalid of [
      url.replace("127.0.0.1", "localhost"),
      url.replace("127.0.0.1", "192.0.2.1"),
      url.replace("38507", "5432"),
      url.replace("38507", "65536"),
      url.replace(`/${database}`, "/postgres"),
      url + "?sslmode=require",
    ]) {
      expect(() => parityConfig(invalid, marker, binary)).toThrow("IPv4 loopback");
    }
    expect(() => parityConfig(url, undefined, binary)).toThrow("complete");
    expect(() => parityConfig(url, "short", binary)).toThrow("complete");
    expect(() => parityConfig(url, marker, "relative-probe")).toThrow("complete");
    expect(() => parityConfig(url, marker, "//remote/probe")).toThrow("complete");
  });

  it("requires the external nonce, dedicated current owner, PG18 and empty target before setup", async () => {
    const identity = { role: database, major: 18, marked: true, owned: true, empty: true };
    for (const changed of [
      {},
      { marked: false },
      { owned: false },
      { role: "other" },
      { major: 17 },
      { empty: false },
    ]) {
      const query = vi.fn().mockResolvedValue({ rows: [{ ...identity, ...changed }] });
      const checked = assertDisposableTarget({ query }, marker);
      if (Object.keys(changed).length === 0) await expect(checked).resolves.toBeUndefined();
      else await expect(checked).rejects.toThrow("unbound or nonempty");
      expect(query).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("pg_catalog.pg_database"), [
        database,
        `catalog-scope-summary-parity:${marker}`,
      ]);
    }
  });

  it("admits only the identical SELECT and unchanged positional values", () => {
    const sql =
      "SELECT\n       provider_key, expansion_id\n     FROM catalog_source_observation_integration_scope_summaries\n     WHERE expansion_id = $1\n     ORDER BY latest_observed_at DESC, provider_key ASC, language_code ASC";
    const expected = sql.replace("\n     WHERE ", " WHERE ").replace("\n     ORDER BY ", " ORDER BY ");
    const values = ["SET"];
    expect(() => assertSameRead({ sql: expected, values }, sql, values)).not.toThrow();
    expect(() => assertSameRead({ sql: expected.replace("$1", "$2"), values }, sql, values)).toThrow("different");
    expect(() => assertSameRead({ sql: expected, values: ["set"] }, sql, values)).toThrow("different");
    expect(() => assertSameRead({ sql: expected + " LIMIT 1", values }, sql, values)).toThrow("different");
    expect(() => assertSameRead({ sql: expected, values }, sql.replace("ORDER BY", "GROUP BY"), values)).toThrow(
      "different",
    );
  });
});

async function seed(db: PgQueryable) {
  await db.query(
    `INSERT INTO catalog_source_observation_integration_scope_summaries (
       provider_key, language_code, product_line_id, series_id, expansion_id,
       expansion_name, total_observations, observed_observations, promoted_observations,
       first_observed_at, latest_observed_at, latest_source_updated_at
     ) VALUES
       ('tcgdex', 'en', 'game', 'series', 'SET', 'Exact', 9, 7, 2,
        '2026-06-01T08:00:00.123456Z', '2026-06-03T08:00:00.123456Z', NULL),
       ('tcgdex', 'fr', 'game', 'series', 'Older', 'Older', 1, 1, 0,
        '2026-06-01T08:00:00.123456Z', '2026-06-01T08:00:00.123456Z', NULL),
       ('ygojson', 'en', 'other', 'other-series', 'Elsewhere', 'Other', 2, 2, 0,
        '2026-06-01T08:00:00.123456Z', '2026-06-03T08:00:00.123456Z', '2026-06-02T08:00:00.123456Z')`,
  );
}

async function compare(db: PgQueryable, binary: string, query: string, ids: readonly string[], method: "GET" | "HEAD") {
  const planned = probe(binary, query, method, []);
  expect(planned.status).toBe(200);
  expect(planned.body).toStrictEqual(method === "GET" ? { items: [], total: 0, count: 0 } : null);
  let rows: readonly unknown[] | undefined;
  let reads = 0;
  const read: PgQueryable = {
    async query<Row = Record<string, unknown>>(sql: string, values: readonly unknown[] = []) {
      if (++reads !== 1) throw new Error("Scope summary parity refused a second SQL read.");
      assertSameRead(planned.statement, sql, values);
      // Only execute the existing Catalog query and parameters, not the child frame.
      const result = await db.query<Row>(sql, values);
      rows = result.rows;
      return result;
    },
  };
  const services = {
    listIntegrationScopes: (params) => listSourceObservationIntegrationScopes(read, params),
  } satisfies Pick<SourceObservationRouteServices, "listIntegrationScopes">;
  const app = buildApp(services as unknown as SourceObservationRouteServices, undefined, viewOnlyActor);
  const response = await app.request(requestPath + query, { method });
  expect(response.status).toBe(200);
  expect(reads).toBe(1);
  expect(rows).toMatchObject(ids.map((expansion_id) => ({ expansion_id })));
  const text = await response.text();
  const native = probe(binary, query, method, rows);
  expect(native).toStrictEqual({
    ...planned,
    body: method === "HEAD" ? null : JSON.parse(text),
  });
  expect(native.contentType?.split(";")[0]).toBe(response.headers.get("content-type")?.split(";")[0]);
  if (method === "HEAD") expect(text).toBe("");
  return rows ?? [];
}

it.skipIf(wireBinary === undefined)(
  "exercises the same exact-plan fence over mounted GET and HEAD without PG",
  async () => {
    if (!wireBinary || !isAbsolute(wireBinary) || /^[/\\]{2}/u.test(wireBinary)) {
      throw new Error("Expected a local absolute scope summary wire probe path.");
    }
    const query = vi.fn().mockResolvedValue({ rows: [] });
    await compare({ query }, wireBinary, "", [], "GET");
    await compare({ query }, wireBinary, "?source=tcgdex&setId=SET", [], "HEAD");
    expect(query).toHaveBeenCalledTimes(2);
  },
);

it.skipIf(config === undefined)(
  "matches the mounted Catalog scope summary and Corten route on the same marked PostgreSQL rows",
  async () => {
    if (!config) throw new Error("Scope summary parity requires its marked disposable PostgreSQL target.");
    const pools = createMultiContextTestPools({ catalog: config.url });
    try {
      const db = await pools.catalog.connect();
      try {
        await assertDisposableTarget(db, config.marker);
        await db.query("BEGIN");
        try {
          await db.query("SET LOCAL statement_timeout TO '5s'");
          await db.query("CREATE SCHEMA catalog_scope_summary_parity");
          await db.query("SET LOCAL search_path TO catalog_scope_summary_parity, pg_catalog");
          await db.query("SET LOCAL TIME ZONE 'Pacific/Honolulu'");
          await db.query(catalogScopeRegistrySchemaSql);
          await db.query(catalogSourceObservationSchemaSql);
          await seed(db);
          const rows = await compare(db, config.binary, "", ["SET", "Elsewhere", "Older"], "GET");
          expect(rows[0]).toMatchObject({
            latest_observed_at: "2026-06-03T08:00:00.123456Z",
            latest_source_updated_at: null,
            total_observations: 9,
          });
          expect(rows[1]).toMatchObject({ latest_source_updated_at: "2026-06-02T08:00:00.123456Z" });
          await compare(db, config.binary, "?source=tcgdex&setId=SET", ["SET"], "GET");
          await compare(
            db,
            config.binary,
            "?provider=tcgdex&language=fr&productLineId=game&seriesId=series&expansionId=Older&setId=ignored",
            ["Older"],
            "GET",
          );
          await compare(db, config.binary, "?provider=&source=tcgdex", ["SET", "Elsewhere", "Older"], "GET");
          await compare(db, config.binary, "?setId=set", [], "GET");
          await compare(db, config.binary, "?setId=SET", ["SET"], "HEAD");
        } finally {
          await db.query("ROLLBACK");
        }
        await assertDisposableTarget(db, config.marker);
      } finally {
        db.release();
      }
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  20_000,
);
