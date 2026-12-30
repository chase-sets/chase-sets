import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { Hono } from "hono";
import { expect } from "vitest";
import type { AuthenticatedApiEnv } from "@chase-sets/auth-context";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  createCertificates,
  startSentinel,
  startTlsProxy,
} from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { discoveryItemDetailRoutes } from "../../item-detail/api/route";
import { fixtureCaPath, withNativeProbe } from "./native-suggestion-probe.test-support";
import { findSimilarDiscoveryItems } from "./similar-items";

export const protocol = process.env.DISCOVERY_SIMILAR_ITEMS_PARITY_BINARY;
export const native = process.env.DISCOVERY_SIMILAR_ITEMS_NATIVE_PARITY_BINARY;
export const optedIn = protocol !== undefined || native !== undefined;

export async function requireSimilarFixture(connection: string) {
  const target = URL.parse(connection);
  if (
    !target ||
    !["postgres:", "postgresql:"].includes(target.protocol) ||
    target.hostname !== "127.0.0.1" ||
    !target.port ||
    target.port === "5432" ||
    target.search ||
    target.hash ||
    [protocol, native].some((bin) => bin !== undefined && !isAbsolute(bin))
  )
    throw new Error("Expected marked loopback fixture and absolute similar-items binaries.");
  const { probe } = createMultiContextTestPools({ probe: connection });
  try {
    const { rows } = await probe.query<{ marker: string | null }>(
      "SELECT shobj_description(oid, 'pg_database') AS marker FROM pg_database WHERE datname=current_database()",
    );
    if (rows[0]?.marker !== "chase-sets:discovery-similar-items:disposable:v1")
      throw new Error("Similar-items database marker mismatch.");
  } finally {
    await closeMultiContextTestPools({ probe });
  }
}

const cases = [
  ["source", "2junk", true, "semantic", 2],
  ["source-slug", "1", true, "semantic", 1],
  ["source", "-2", true, "semantic", 1],
  ["source", "500", true, "semantic", 8],
  ["source", "n/a", true, "semantic", 8],
  ["source", undefined, false, "category", 3],
  ["by-slug", undefined, true, "category", 2],
  ["by-name", undefined, true, "category", 2],
  ["none", undefined, true, "none", 0],
  ["inactive", undefined, true, "not_found", 0],
  ["missing", undefined, true, "not_found", 0],
] as const;
const requests = cases.map(([reference, limit, semantic]) => ({ reference, limit, semantic }));
type Trace = { sql: string; params: readonly unknown[]; rows: unknown[] };

async function seed(db: PgQueryable) {
  await db.query("TRUNCATE discovery_search_items");
  const vector = (first: number) => JSON.stringify([first, ...Array<number>(1023).fill(0)]);
  await db.query(
    `INSERT INTO discovery_search_items
    (catalog_item_id,slug,title,status,category_slugs,category_names,search_embedding)
    VALUES ('source','source-slug','Source','active','["cards"]','["Cards"]',$1::halfvec),
      ('by-slug','by-slug','Z slug','active','["cards"]','[]',null),
      ('by-name','by-name','Z name','active','[]','["Cards"]',null),
      ('none','none','None','active','[]','[]',null),
      ('inactive','inactive','Invisible','archived','["cards"]','["Cards"]',$1::halfvec),
      ('shadow','source','Slug shadows canonical ID','active','[]','[]',null),
      ('peer','p','Éclair','active','["cards"]','["Cards"]',$2::halfvec)`,
    [vector(1), vector(0.98)],
  );
  await db.query(
    `INSERT INTO discovery_search_items(catalog_item_id,slug,title,status,search_embedding,image_urls,product_asset_sets,image_fallback)
    SELECT 'tie-'||n,'tie-'||n,CASE WHEN n=1 THEN 'Á' ELSE 'Zoo' END,'active',
      CASE WHEN n<=2 THEN $1::halfvec ELSE $2::halfvec END,
      '["", "  ", 7, null, "raw", "raw", " spaced "]','[{"kind":"sample"}]','{"url":"placeholder"}'
    FROM generate_series(1,10) AS n`,
    [vector(1), vector(0.5)],
  );
  await db.query(
    `UPDATE discovery_search_items AS item SET blueprint_id=printed.blueprint_id,
      field_filter_values=jsonb_build_array(jsonb_build_object('fieldId','fld_seed_card_variant','valueLabel',printed.label))
    FROM (VALUES ('peer','bpr_seed_pokemon_card_single','1st Edition'),('tie-1','bpr_another_game_card','Cold Foil'),
      ('by-slug','bpr_seed_yugioh_card_print','Foil')) AS printed(id,blueprint_id,label)
    WHERE item.catalog_item_id=printed.id`,
  );
}
async function mounted(db: PgQueryable, i: number) {
  const request = requests[i]!;
  const trace: Trace[] = [];
  const port: PgQueryable = {
    query: async <R>(sql: string, params: readonly unknown[] = []) => {
      const result = await db.query<R>(sql, params);
      trace.push({ sql, params, rows: result.rows });
      return result;
    },
  };
  const app = new Hono<AuthenticatedApiEnv>().route(
    "/api/marketplace/items",
    discoveryItemDetailRoutes({
      findSimilarItems: (key, options) =>
        findSimilarDiscoveryItems(port, key, { ...options, semanticEnabled: request.semantic }),
      getItemDetail: () => {
        throw new Error("Unexpected detail read");
      },
      getSellerOverlay: () => {
        throw new Error("Unexpected overlay");
      },
      projectors: [],
    }),
  );
  const response = await app.request(
    "/api/marketplace/items/" +
      request.reference +
      "/similar" +
      (request.limit === undefined ? "" : "?limit=" + encodeURIComponent(request.limit)),
  );
  const body = (await response.json()) as {
    mode?: string;
    count?: number;
    items?: { catalog_item_id: string; image_urls: string[] }[];
  };
  const [, , , mode, count] = cases[i]!;
  expect(response.status).toBe(mode === "not_found" ? 404 : 200);
  if (mode !== "not_found") {
    expect(body).toMatchObject({ mode, count });
    if (mode === "semantic")
      expect(body.items?.[0]).toMatchObject({ catalog_item_id: "peer", card_variant: "1st Edition" });
    if (mode === "semantic" && count > 1)
      expect(body.items?.[1]).toMatchObject({
        catalog_item_id: "tie-1",
        card_variant: "Cold Foil",
        image_urls: ["raw", " spaced "],
      });
  }
  return { trace, page: { status: response.status, headers: Object.fromEntries(response.headers), body } };
}

function protocolCompare(binary: string, i: number, result: Awaited<ReturnType<typeof mounted>>) {
  // Replay actual incumbent rows, then require every emitted SQL statement and binding to
  // match the recorded mounted read. No child-controlled SQL executes in the parent.
  const { trace, page } = result;
  const child = spawnSync(binary, [], {
    env: {},
    timeout: 10000,
    maxBuffer: 2 * 1024 * 1024,
    encoding: "utf8",
    input: [requests[i], ...trace.map((q) => q.rows)].map((v) => JSON.stringify(v)).join("\n") + "\n",
  });
  expect(child.status).toBe(0);
  const frames = child.stdout
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as { kind: string; sql: string; params: unknown; response: unknown });
  expect(frames).toHaveLength(trace.length + 1);
  for (const [j, q] of trace.entries()) {
    const frame = frames[j]!;
    expect(frame.kind).toBe("query");
    expect(frame.sql.trim().replace(/\s+/gu, " ")).toBe(q.sql.trim().replace(/\s+/gu, " "));
    expect(frame.params).toEqual(q.params);
  }
  expect(frames.at(-1)).toEqual({ kind: "result", response: page });
  expect(JSON.stringify(frames.at(-1)?.response)).toBe(JSON.stringify(page));
}

export async function compareSimilarItems(db: PgQueryable, admin: string, discovery: string) {
  await seed(db);
  const expected: Awaited<ReturnType<typeof mounted>>["page"][] = [];
  for (let i = 0; i < cases.length; i++) {
    const result = await mounted(db, i);
    if (protocol) protocolCompare(protocol, i, result);
    expected.push(result.page);
  }
  if (!native) return;
  const target = new URL(discovery);
  const database = target.pathname.slice(1);
  if (!/^search_relevance_discovery_[0-9a-f]{8}$/.test(database))
    throw new Error("Unexpected disposable database name.");
  const url = new URL(admin);
  url.pathname = target.pathname;
  const { setup } = createMultiContextTestPools({ setup: url.href });
  const role = "similar_reader_" + randomUUID().replaceAll("-", "");
  const password = randomUUID();
  const directory = await mkdtemp(join(tmpdir(), "similar-reader-"));
  try {
    const certs = await createCertificates(directory);
    await copyFile(certs.caA, fixtureCaPath(directory));
    await setup.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
    try {
      await setup.query(`GRANT SELECT ON public.discovery_similar_items_reader TO ${role}`);
      const sentinel = await startSentinel();
      try {
        const proxy = await startTlsProxy(certs.serverA, { host: target.hostname, port: Number(target.port) });
        try {
          const login = new URL(`postgresql://localhost:${proxy.port}/${database}`);
          login.username = role;
          login.search = new URLSearchParams({
            sslmode: "verify-full",
            uselibpqcompat: "true",
            sslrootcert: fixtureCaPath(directory),
          }).toString();
          await withNativeProbe(native, directory, sentinel.port, async (probe) => {
            const invoke = (pw: string) => {
              login.password = pw;
              return probe({ reader_role: role, database, database_url: login.href, requests });
            };
            await expect(invoke("wrong-password")).rejects.toThrow("verified login refused");
            const actual = await invoke(password);
            expect(actual).toEqual(expected);
            expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
          });
          expect(proxy.connections()).toBeGreaterThan(0);
          expect(sentinel.connections()).toBe(0);
        } finally {
          await proxy.close();
        }
      } finally {
        await sentinel.close();
      }
    } finally {
      await setup.query(`DROP OWNED BY ${role}`);
      await setup.query(`DROP ROLE ${role}`);
    }
  } finally {
    await closeMultiContextTestPools({ setup });
    await rm(directory, { recursive: true, force: true });
  }
}
