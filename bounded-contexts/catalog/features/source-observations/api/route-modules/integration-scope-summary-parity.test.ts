import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { errorHandler } from "@chase-sets/platform-runtime/error-handler";
import { describe, expect, it, vi } from "vitest";
import {
  listSourceObservationIntegrationScopes,
  type SourceObservationIntegrationScopeRow,
} from "../../read-model/queries";
import type { SourceObservationRouteServices } from "../route";
import { buildApp, viewOnlyActor } from "./route-test-harness";

const binary = process.env.CATALOG_INTEGRATION_SCOPE_SUMMARY_PARITY_BINARY;
const wireBinary = process.env.CATALOG_INTEGRATION_SCOPE_SUMMARY_WIRE_BINARY;
const path = "/source-observations/integration-scopes";
const row = {
  provider_key: "tcgdex",
  language_code: "en",
  expansion_id: "SET",
  expansion_name: "Exact Set",
  series_id: "series",
  series_name: "Series",
  product_line_id: "game",
  product_line_name: "",
  total_observations: 15,
  observed_observations: 4,
  changed_observations: 3,
  promoted_observations: 6,
  rejected_observations: 2,
  first_observed_at: "2026-06-01T08:00:00.123456Z",
  latest_observed_at: "2026-06-02T08:00:00.123456Z",
  latest_source_updated_at: null,
} satisfies SourceObservationIntegrationScopeRow;
const older = {
  ...row,
  expansion_id: "Older",
  latest_observed_at: row.first_observed_at,
  latest_source_updated_at: row.first_observed_at,
};
const cases = [
  { name: "default list, exact row order and nullable timestamps", query: "", values: [], rows: [row, older] },
  {
    name: "first query values, primary names, literal case and fixed bind order",
    query:
      "?expansionId=SET&setId=ignored&provider=tcgdex&provider=ignored&source=ignored&language=en&productLineId=game&seriesId=series",
    values: ["tcgdex", "en", "game", "series", "SET"],
    rows: [row],
  },
  {
    name: "legacy aliases trim ECMAScript whitespace but retain U+0085",
    query: "?source=%EF%BB%BFtcgdex%EF%BB%BF&language=%C2%85en&setId=%20SET%20",
    values: ["tcgdex", "\u0085en", "SET"],
    rows: [],
  },
  {
    name: "explicit blank primary names suppress both aliases",
    query: "?provider=%20&source=ignored&expansionId=&setId=ignored&limit=1&offset=2",
    values: [],
    rows: [row, older],
  },
  {
    name: "quoted punctuation stays in the parameter",
    query: "?setId=A%27%25_%22",
    values: ["A'%_\""],
    rows: [],
  },
] as const;

function mount(rows: readonly SourceObservationIntegrationScopeRow[], actor = viewOnlyActor) {
  const query = vi.fn(async (_sql: string, _values?: readonly unknown[]) => ({
    rows: [...rows],
    rowCount: rows.length,
  }));
  const db: PgQueryable = { query };
  const services = {
    listIntegrationScopes: (params) => listSourceObservationIntegrationScopes(db, params),
  } satisfies Pick<SourceObservationRouteServices, "listIntegrationScopes">;
  return { app: buildApp(services as unknown as SourceObservationRouteServices, undefined, actor), query };
}

async function mounted(result: (typeof cases)[number]) {
  const { app, query } = mount(result.rows);
  const response = await app.request(path + result.query);
  expect(response.status).toBe(200);
  expect(query).toHaveBeenCalledOnce();
  const [sql, values] = query.mock.calls[0]!;
  expect(values).toEqual(result.values);
  const body: unknown = await response.json();
  expect(body).toStrictEqual({ items: result.rows, count: result.rows.length, total: result.rows.length });
  return { sql: sql.replace(/\s+/gu, " ").trim(), values, body };
}

describe("Catalog integration scope summary", () => {
  it.each(cases)("keeps the mounted contract: $name", async (result) => {
    const { sql } = await mounted(result);
    expect(sql).toContain("FROM catalog_source_observation_integration_scope_summaries ");
    expect(sql).toMatch(/ORDER BY latest_observed_at DESC, provider_key ASC, language_code ASC$/u);
  });

  it("keeps HEAD bodyless and denies absent or unprivileged actors before a read", async () => {
    const permitted = mount([row]);
    const head = await permitted.app.request(path, { method: "HEAD" });
    expect(head.status).toBe(200);
    await expect(head.text()).resolves.toBe("");
    expect(permitted.query).toHaveBeenCalledOnce();
    for (const [actor, status] of [
      [null, 401],
      [{ permissions: ["catalog.manage"] }, 403],
    ] as const) {
      const denied = mount([], actor);
      for (const method of ["GET", "HEAD"]) {
        expect((await denied.app.request(path, { method })).status).toBe(status);
      }
      expect(denied.query).not.toHaveBeenCalled();
    }
  });

  it.skipIf(binary === undefined)("matches the Rust scope reader against the mounted incumbent", async () => {
    if (!binary || !isAbsolute(binary))
      throw new Error("Expected an absolute Catalog scope summary parity binary path.");
    const input = cases.map(({ query, rows }) => {
      const first: Record<string, string> = {};
      for (const [key, value] of new URLSearchParams(query)) {
        if (!Object.hasOwn(first, key)) first[key] = value;
      }
      return { query: first, rows };
    });
    const actual = JSON.parse(
      execFileSync(binary, [], {
        input: JSON.stringify(input),
        encoding: "utf8",
        timeout: 10_000,
        maxBuffer: 256 * 1024,
      }),
    ) as { statement: { sql: string; values: unknown }; body: unknown }[];
    expect(actual).toHaveLength(cases.length);
    for (const [index, result] of cases.entries()) {
      const { sql, values, body } = await mounted(result);
      expect(actual[index]!.statement.sql.replace(/\s+/gu, " ").trim(), result.name).toBe(sql);
      expect(actual[index]!.statement.values, result.name).toStrictEqual(values);
      expect(actual[index]!.body, result.name).toStrictEqual(body);
    }
  });

  it.skipIf(wireBinary === undefined)("matches the detached Corten HTTP route against mounted Hono", async () => {
    if (!wireBinary || !isAbsolute(wireBinary))
      throw new Error("Expected an absolute Catalog scope summary wire binary path.");
    const view = ["catalog.view"] as const;
    const inputs = [
      ...cases.map(({ query, rows }) => ({ query, rows, method: "GET", permissions: view })),
      {
        query: "?%70rovider=tcg+dex&provider=ignored&setId=%FF-x-%41%25",
        rows: [],
        method: "GET",
        permissions: view,
      },
      { query: "?setId=SET", rows: [row], method: "HEAD", permissions: view },
      ...["GET", "HEAD"].flatMap((method) => [
        { query: "", rows: [], method, permissions: null },
        { query: "", rows: [], method, permissions: ["catalog.manage"] },
      ]),
      { query: "", rows: null, method: "GET", permissions: view },
    ];
    const native = JSON.parse(
      execFileSync(wireBinary, [], {
        input: JSON.stringify(inputs),
        encoding: "utf8",
        timeout: 10_000,
        maxBuffer: 256 * 1024,
      }),
    ) as {
      status: number;
      contentType: string | null;
      body: unknown;
      statement: { sql: string; values: unknown } | null;
    }[];
    expect(native).toHaveLength(inputs.length);

    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const [index, { query: input, rows, method, permissions }] of inputs.entries()) {
        const { app, query } = mount(rows ?? [], permissions ? { permissions } : null);
        app.onError(errorHandler);
        if (rows === null) query.mockRejectedValueOnce(new Error("synthetic private storage detail"));
        const response = await app.request(path + input, {
          method,
          headers: { "x-catalog-permission": "catalog.view" },
        });
        const raw = await response.text();
        const seen = native[index]!;
        const label = `${method} ${input} case ${index}`;
        expect(seen.status, label).toBe(response.status);
        expect(seen.contentType?.split(";")[0], label).toBe(response.headers.get("content-type")?.split(";")[0]);
        expect(seen.body, label).toStrictEqual(raw === "" ? null : JSON.parse(raw));
        if (method === "HEAD") expect(raw, label).toBe("");
        if (rows === null) {
          expect(response.status).toBe(500);
          expect(raw).not.toContain("synthetic private storage detail");
        }
        if (!permissions?.includes("catalog.view")) {
          expect(response.status).toBe(permissions ? 403 : 401);
          expect(query).not.toHaveBeenCalled();
          expect(seen.statement, label).toBeNull();
        } else {
          expect(query).toHaveBeenCalledOnce();
          const [sql, values] = query.mock.calls[0]!;
          expect(seen.statement?.sql.replace(/\s+/gu, " ").trim(), label).toBe(sql.replace(/\s+/gu, " ").trim());
          expect(seen.statement?.values, label).toStrictEqual(values);
        }
      }
    } finally {
      logged.mockRestore();
    }
  });
});
