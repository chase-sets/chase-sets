import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { describe, expect, it, vi } from "vitest";
import type { SourceObservationRouteServices } from "../route";
import { buildApp } from "./route-test-harness";
import {
  listParityBinary,
  listReadPortQuery,
  mountedSourceObservationList,
  observeListProbe,
  type ListRead,
} from "./source-observation-list-parity.test-support";

const binary = listParityBinary(process.env.CATALOG_SOURCE_OBSERVATION_LIST_PARITY_BINARY);

const row = {
  observation_id: "synthetic-2",
  sync_run_id: null,
  provider_key: "tcgdex",
  external_key: "synthetic-key",
  source_url: "https://example.invalid/observation",
  language_code: "en",
  source_record_hash: "synthetic-hash",
  source_updated_at: null,
  observed_at: "2026-01-02T03:04:05.000006Z",
  source_profile_key: "synthetic-profile",
  source_profile_version: "1",
  source_mapping_fingerprint: "synthetic-mapping",
  normalized: { name: "Synthetic" },
  status: "observed",
  status_reason: null,
  promoted_catalog_item_id: null,
  promoted_reference_record_id: null,
  promoted_at: null,
  promotion_profile_key: null,
  promotion_profile_version: null,
  promotion_plan_fingerprint: null,
  updated_at: "2026-01-02T03:04:05.000007Z",
};

const cases = [
  {
    name: "default page with nullable fields and a distinct total",
    query: "",
    filters: [],
    paging: [50, 0],
    items: [row],
    total: 3,
  },
  {
    name: "first provider, eligible status, case-insensitive expansion and bounded search",
    query:
      "?provider=tcgdex&provider=ignored&source=ignored&language=en&productLineId=op&seriesId=s&expansionId=SET&setId=ignored&status=eligible&search=%20Synthetic%20%25_%20&limit=1.9&offset=2.9",
    filters: ["tcgdex", "en", "op", "s", "SET", ["observed", "changed"], "Synthetic %_"],
    paging: [1, 2],
    items: [row],
    total: 3,
  },
  {
    name: "source and set fallbacks, literal status and empty page",
    query: "?provider=%20&source=scryfall&setId=dmu&status=promoted&limit=0&offset=Infinity",
    filters: ["scryfall", "dmu", "promoted"],
    paging: [50, 0],
    items: [],
    total: 0,
  },
] as const;

type Case = (typeof cases)[number];

async function mounted(result: Case, method = "GET") {
  const statements: ListRead[] = [];
  const db: PgQueryable = {
    query: vi.fn(async (sql: string, parameters: readonly unknown[] = []) => {
      statements.push({ sql, parameters });
      const rows = sql.startsWith("SELECT COUNT(") ? [{ count: String(result.total) }] : [...result.items];
      return { rows, rowCount: rows.length };
    }),
  };
  const app = mountedSourceObservationList(db);
  const response = await app.request("/source-observations" + result.query, { method });
  expect(response.status).toBe(200);
  expect(statements.map((call) => call.parameters)).toEqual([result.filters, [...result.filters, ...result.paging]]);
  return { response, statements };
}

describe("Catalog Source Observations list read parity", () => {
  it.each(cases)("keeps the mounted incumbent contract: $name", async (result) => {
    const { response, statements } = await mounted(result);
    expect(statements[0]?.sql).toMatch(/^SELECT COUNT\(\*\) as count FROM catalog_source_observations/);
    expect(statements[1]?.sql).toContain("ORDER BY observed_at DESC, observation_id ASC");
    await expect(response.json()).resolves.toEqual({
      total: result.total,
      count: result.items.length,
      items: result.items,
    });
  });

  it("keeps HEAD bodyless and unauthenticated and unprivileged callers outside the read", async () => {
    const { response } = await mounted(cases[0], "HEAD");
    await expect(response.text()).resolves.toBe("");
    const listSourceObservations = vi.fn();
    for (const [actor, expected] of [
      [null, 401],
      [{ permissions: [] }, 403],
    ] as const) {
      const app = buildApp({ listSourceObservations } as unknown as SourceObservationRouteServices, undefined, actor);
      for (const method of ["GET", "HEAD"]) {
        expect((await app.request("/source-observations", { method })).status).toBe(expected);
      }
    }
    expect(listSourceObservations).not.toHaveBeenCalled();
  });

  it.skipIf(binary === undefined).each(cases)("compares the compiled Rust read port: $name", async (result) => {
    if (binary === undefined) throw new Error("The synthetic Rust parity probe was not configured.");
    const { response, statements } = await mounted(result);
    const query = listReadPortQuery(result.query);
    expect(observeListProbe(binary, { action: "plan", query })).toEqual({ statements });
    const output = observeListProbe(binary, {
      query,
      total: result.total,
      items: result.items,
    });
    expect(output).toEqual({ statements, body: await response.json() });
  });
});
