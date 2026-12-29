import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import type { AuthenticatedApiEnv } from "@chase-sets/auth-context";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { Hono } from "hono";
import { retrieveDiscoveryItems } from "../read-model/hybrid-retrieval";
import type { DiscoverySearchParams } from "../read-model/queries";
import { discoveryItemSearchRoutes } from "./route";
import type { DiscoveryItemSearchServices } from "./runtime";

const base = "/api/marketplace/items";
const paths = [base, `${base}/bulk-cart-preview`] as const;
const jsonShape = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;
const queryCases = [
  "",
  "status=draft&marketActivity=offers&inStock=true&includeTotal=true&sort=price-asc",
  "status=archived&marketActivity=none&inStock=True&includeTotal=1&sort=anything",
  "category=pok%C3%A9mon&tag=a+b&blueprintId=bp&language=ja&cursor=a%2Bb%2F%3D",
  "search=+Pok%C3%A9mon+%E3%83%94%E3%82%AB+&priceMin=%EF%BB%BF19.05+&priceMax=0.00",
  "se%61rch=encoded&search=literal&search=later&l%69mit=99&limit=12items&offset=-004px",
  "se%61rch=encoded&se%61rch=later&l%69mit=%2B1e3&offset=no",
  "se%61rch=encoded&search&limit=&limit=25&offset=%EF%BB%BF-0x20",
  "search=%41%FF+%E2%82%AC%bad&field.code=%41%FF&field.code=%E2%82%AC%bad",
  "search=%ED%A0%80%41&field.code=%ED%A0%80&reference.kind=%F0%90%90%B7",
  "field.=skip&field.color=&field.color=+&field.color=red&field.color=blue&field.a.b=x",
  "dimension.grade=10&reference.region=a&dimension.grade=9&reference.region=b&dimension.=skip",
  "%66ield%2Ename=encoded&field+name=ignored&reference.%20=literal-space&%69nterpreted",
  "field.__proto__=dispatch&field.constructor=safe&__proto__=ignored&priceMin=01.5&priceMax=1.000",
  "interpreted=false&priceMin=.25&priceMax=%C2%851&limit=%E2%80%A80&offset=9007199254740993",
  "search=hello%00world&priceMin=+1+&priceMax=%2B1&limit=%20-3.4&offset=0xFF",
  `search=${encodeURIComponent("𐐷".repeat(255) + "a𐐷")}&limit=${"9".repeat(400)}`,
  "status=active&marketActivity=any&includeTotal=true&inStock=false&&reference.tag=with%3Dsign",
  "?search=not-a-scalar&?field.code=ignored&field.code=kept",
] as const;

export async function compareSearchRequestDecoders(binary: string) {
  assert(isAbsolute(binary), "Use an absolute path to the locked Rust example.");
  const observations: Array<{ route: "search" | "bulk"; params: unknown }> = [];
  const services: DiscoveryItemSearchServices = {
    suggestItems: async () => {
      throw new Error("Suggestion is not part of this request boundary.");
    },
    searchItems: async (params) => {
      observations.push({ route: "search", params });
      return {
        items: [],
        facets: [],
        category_counts: [],
        total: 0,
        nextCursor: null,
        retrievalMode: "lexical",
        lexicalCount: 0,
        cursorState: "fresh",
        queryHash: "",
        resultSetKey: "",
      };
    },
    previewBulkAdd: async (params) => {
      observations.push({ route: "bulk", params });
      return {
        totalMatches: 0,
        eligibleCount: 0,
        skippedCount: 0,
        overLimit: false,
        limit: 250,
        lines: [],
        skippedItems: [],
      };
    },
    listCardVariants: async () => {
      throw new Error("The printings are not part of this request boundary.");
    },
    rebuildSearchIndex: async () => {
      throw new Error("The route must not rebuild.");
    },
    projectors: [],
  };
  const app = new Hono<AuthenticatedApiEnv>().route(base, discoveryItemSearchRoutes(services));
  for (const query of queryCases) {
    for (const path of paths) {
      const response = await app.request(`${path}?${query}`);
      assert.equal(response.status, 200);
    }
  }
  assert.equal(observations.length, queryCases.length * paths.length);
  const output = execFileSync(binary, [], {
    input: JSON.stringify(queryCases),
    encoding: "utf8",
    env: {},
    timeout: 5_000,
    maxBuffer: 256 * 1024,
  });
  const parsed: unknown = JSON.parse(output);
  assert(Array.isArray(parsed) && parsed.length === queryCases.length);
  // Both sides use the incumbent JSON representation for NaN, infinity,
  // unspecified arguments and negative zero. Rust separately pins native bits.
  for (const [index, query] of queryCases.entries()) {
    for (const [offset, route] of (["search", "bulk"] as const).entries()) {
      const sample = observations[index * paths.length + offset];
      assert.equal(sample?.route, route);
      assert.deepEqual(jsonShape(parsed[index]), jsonShape(sample?.params), `${route}: ${query.slice(0, 140)}`);
    }
  }
  return observations.length;
}

const continuation = Buffer.from(
  JSON.stringify({ v: 2, tier: 1, rank: 0.125, baseMatch: true, id: "cat_before", title: "previous" }),
).toString("base64url");
const oldCursor = Buffer.from(JSON.stringify({ id: "cat_before", title: "previous" })).toString("base64url");
const readCases = [
  ["", "fresh", true, null, null, false, null],
  ["offset=0&includeTotal=true", "fresh", true, null, 0, true, null],
  ["offset=-0&interpreted", "fresh", true, null, 0, false, true],
  ["offset=invalid", "fresh", true, null, null, false, null],
  ["offset=-1", "fresh", false, null, -1, false, null],
  ["offset=7", "fresh", false, null, 7, false, null],
  [`cursor=${continuation}&includeTotal=true`, "cursor", false, continuation, null, true, null],
  [`cursor=${oldCursor}&offset=8`, "restarted", false, null, null, true, null],
  ["cursor=invalid%3F&offset=8", "restarted", false, null, null, true, null],
  ["cursor=&offset=8", "fresh", false, null, 8, false, null],
] as const;

export async function incumbentSearchReadInputs() {
  const empty = { items: [], facets: [], category_counts: [], total: null, nextCursor: null };
  const noQueries: PgQueryable = {
    async query() {
      throw new Error("The cursor-boundary fixture must not query a database.");
    },
  };
  const observations: unknown[] = [];
  const services: DiscoveryItemSearchServices = {
    suggestItems: async () => {
      throw new Error("Suggestion is not part of this request boundary.");
    },
    previewBulkAdd: async () => {
      throw new Error("Bulk add is not part of this request boundary.");
    },
    listCardVariants: async () => {
      throw new Error("The printings are not part of this request boundary.");
    },
    rebuildSearchIndex: async () => {
      throw new Error("The route must not rebuild.");
    },
    searchItems: async (params) => {
      const reads: DiscoverySearchParams[] = [];
      let corrections = 0;
      const result = await retrieveDiscoveryItems(
        {
          db: noQueries,
          rescueEnabled: false,
          queryVocabulary: { expansions: {} },
          searchLexical: async (_db, request) => {
            assert(request);
            reads.push(request);
            return empty;
          },
          searchCorrected: async () => {
            corrections++;
            return null;
          },
        },
        params,
      );
      assert.equal(reads.length, 1);
      assert(corrections <= 1);
      const [request] = reads;
      assert(request);
      observations.push(
        jsonShape({
          cursorState: result.cursorState,
          fresh: corrections === 1,
          cursor: request.cursor ?? null,
          offset: request.offset ?? null,
          includeTotal: request.includeTotal ?? false,
          interpreted: request.interpreted ?? null,
        }),
      );
      return { ...result, queryHash: "", resultSetKey: "" };
    },
    projectors: [],
  };
  const app = new Hono<AuthenticatedApiEnv>().route(base, discoveryItemSearchRoutes(services));
  for (const [suffix] of readCases) {
    // One word and no explicit sort isolate the first-page correction gate,
    // which lets us observe freshness through the real retrieval behavior.
    const response = await app.request(`${base}?search=charizr&${suffix}`);
    assert.equal(response.status, 200, suffix);
  }
  assert.equal(observations.length, readCases.length);
  for (const [index, [suffix, cursorState, fresh, cursor, offset, includeTotal, interpreted]] of readCases.entries()) {
    assert.deepEqual(observations[index], { cursorState, fresh, cursor, offset, includeTotal, interpreted }, suffix);
  }
  return observations;
}

export async function compareSearchReadInputs(binary: string) {
  assert(isAbsolute(binary), "Use an absolute path to the locked Rust request-to-read example.");
  const output = execFileSync(binary, [], {
    input: JSON.stringify(readCases.map(([suffix]) => `search=charizr&${suffix}`)),
    encoding: "utf8",
    env: {},
    timeout: 5_000,
    maxBuffer: 256 * 1024,
  });
  const expected = await incumbentSearchReadInputs();
  // As in the transport comparison, JSON handles offsets such as -0 and NaN.
  assert.deepEqual(jsonShape(JSON.parse(output)), expected);
  return expected.length;
}
