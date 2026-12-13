import assert from "node:assert/strict";
import type { AuthenticatedApiEnv } from "@chase-sets/auth-context";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { Hono } from "hono";
import { discoveryItemSearchRoutes } from "./route";
import { createDiscoveryItemSearchRuntime, type DiscoverySearchQuerySignal } from "./runtime";

export type Phase =
  | "count"
  | "list"
  | "point"
  | "market"
  | "facet-summary"
  | "facet-value"
  | "categories"
  | "term"
  | "vector"
  | "set-code"
  | "vocabulary";

export type Trace = { phase: Phase; statement: { sql: string; bindings: readonly unknown[] } };

export function canonical(sql: string) {
  return sql.replace(/'(?:''|[^'])*'|\s+/g, (s) => (s.startsWith("'") ? s : " ")).trim();
}

export function phaseOf(sql: string): Phase {
  if (sql.startsWith("SELECT candidate.set_code FROM unnest(")) return "set-code";
  if (sql.startsWith("SELECT dimension_id, option_id, code, label, numeric_value::text AS numeric_value")) {
    return "vocabulary";
  }
  if (sql.includes("::halfvec(1024)")) return "vector";
  if (sql.startsWith("SELECT EXISTS (SELECT 1 FROM discovery_search_item_identity_terms")) return "term";
  if (sql.startsWith("SELECT COUNT(*) AS count")) return "count";
  if (sql.startsWith("WITH startable_listing AS")) return "market";
  if (sql.startsWith("SELECT * FROM ( SELECT 'field'::text AS kind,")) return "facet-summary";
  if (sql.startsWith("WITH facet_values AS") || sql.startsWith("WITH catalog_options AS MATERIALIZED (")) {
    return "facet-value";
  }
  if (sql.startsWith("SELECT category_slug AS slug,")) return "categories";
  assert(sql.startsWith("SELECT ") && sql.includes(" ORDER BY ") && sql.includes(" LIMIT "), sql);
  if (sql.includes(" AND card_number = $")) return "point";
  return "list";
}

type SearchObservation = Omit<
  DiscoverySearchQuerySignal,
  | "normalizationDurationMs"
  | "retrievalDurationMs"
  | "totalDurationMs"
  | "queryEmbeddingOutcome"
  | "queryEmbeddingWaiterDurationMs"
>;

export async function mountedSearchResponse(rawQuery: string, db: PgQueryable, expectedError?: Error) {
  const observations: boolean[] = [];
  const signals: SearchObservation[] = [];
  const runtime = createDiscoveryItemSearchRuntime(
    { db, eventStore: {} as never, checkpointStore: {} as never },
    {
      resolveQueryVocabulary: async () => ({ expansions: {} }),
      recordSearchQuery: (signal) => {
        if (signal.lexicalZero !== null) observations.push(signal.lexicalZero);
        signals.push({
          queryHash: signal.queryHash,
          resultSetKey: signal.resultSetKey,
          filterState: signal.filterState,
          sortOrder: signal.sortOrder,
          cursorState: signal.cursorState,
          resultCount: signal.resultCount,
          total: signal.total,
          zeroResults: signal.zeroResults,
          lexicalZero: signal.lexicalZero,
          interpretation: signal.interpretation,
          retrievalMode: signal.retrievalMode,
          outcome: signal.outcome,
        });
      },
    },
  );
  const base = "/api/marketplace/items";
  const app = new Hono<AuthenticatedApiEnv>().route(base, discoveryItemSearchRoutes(runtime));
  let failure: Error | undefined;
  if (expectedError) {
    app.onError((error) => {
      failure = error;
      return new Response(null, { status: 500 });
    });
  }
  const result = await app.request(`${base}?${rawQuery}`);
  assert.equal(result.status, expectedError ? 500 : 200, rawQuery);
  assert.equal(failure, expectedError);
  const [observation] = signals;
  assert(signals.length === 1 && observation, "Expected exactly one query signal.");
  const response: unknown = expectedError ? null : await result.json();
  return { observations, observation, response };
}
