import { spawnSync } from "node:child_process";
import { isAbsolute } from "node:path";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { expect, it, vi } from "vitest";
import { listCatalogMergeCandidates } from "../../read-model/queries";
import type { SourceObservationRouteServices } from "../route";
import { buildApp } from "./route-test-harness";

const binary = process.env.CATALOG_MERGE_CANDIDATE_LIST_PARITY_BINARY;
const wire = process.env.CATALOG_MERGE_CANDIDATE_LIST_WIRE_BINARY;
if (wire !== undefined && binary === undefined) throw new Error("Catalog wire parity requires both probes.");
const path = "/source-observations/merge-candidates";
const sample = {
  candidate_id: "cand_fixture",
  scope_record_id: null,
  status: "ready",
  membership_json: [{ observationId: "obs_fixture", sourceProfileVersion: null }],
  identity_json: { printedProductName: "Fixture", collectorNumber: "007" },
  created_at: "2026-06-25T12:00:00.000007Z",
  updated_at: "2026-06-25T12:00:00.000008Z",
  stale_at: null,
  observation_count: 1,
};

function firstValues(query: string) {
  const values = new Map<string, string>();
  for (const [key, value] of new URLSearchParams(query)) {
    if (!values.has(key)) values.set(key, value);
  }
  return Object.fromEntries(values);
}

function runProbe(program: string | undefined, input: unknown): unknown {
  if (!program || !isAbsolute(program) || /^[/\\]{2}/u.test(program)) {
    throw new Error("Expected an absolute local Catalog merge candidate probe.");
  }
  const outcome = spawnSync(program, [], {
    env: {},
    input: JSON.stringify(input),
    timeout: 5_000,
    maxBuffer: 128 * 1024,
    encoding: "utf8",
    windowsHide: true,
  });
  if (outcome.error || outcome.status !== 0) throw new Error("Catalog merge candidate probe refused.");
  return JSON.parse(outcome.stdout);
}

function observe(
  query: string,
  permissions: readonly string[] | null,
  items: readonly unknown[],
  total: number,
): unknown {
  return runProbe(binary, { query: firstValues(query), permissions, items, total });
}

type WireResponse = {
  status: number;
  contentType: string | null;
  body: string;
  statements: unknown;
};

function observeWire(input: {
  query: string;
  permissions: readonly string[] | null;
  items: readonly unknown[];
  total: number | null;
  method: string;
  failed?: boolean;
}): WireResponse {
  return runProbe(wire, { failed: false, ...input }) as WireResponse;
}

it.skipIf(binary === undefined)(
  "matches mounted, read-only Catalog merge candidate plans and replies in Rust",
  async () => {
    const cases = [
      { query: "", parameters: [], page: [50, 0], items: [sample], total: 5 },
      {
        query:
          "?status=ready&status=promoted&syncRunId=%20run%20&identityFingerprint=f&scopeRecordId=scope&matchedCatalogItemId=cat&search=%20a%25_%5Cb%20&provider=tcgdex&language=en&productLineId=line-id&productLineName=Line+Name&expansionId=SET&setId=ignored&limit=%2B17.9&offset=2tail",
        parameters: [
          "ready",
          "run",
          "f",
          "scope",
          "cat",
          "%a\\%\\_\\\\b%",
          "tcgdex",
          "en",
          "line-id",
          "Line Name",
          "SET",
        ],
        page: [17, 2],
        items: [sample],
        total: 2,
      },
      {
        query:
          "?status=%20ready%20&provider=%EF%BB%BF&syncRunId=%20&expansionId=%20&setId=alias&limit=501&offset=10001",
        parameters: ["alias"],
        page: [500, 10_000],
        items: [],
        total: 4,
      },
      {
        query: "?status=has-conflicts&limit=9007199254740992&offset=-1",
        parameters: ["has-conflicts"],
        page: [50, 0],
        items: [],
        total: 0,
      },
      {
        query: "?limit=%EF%BB%BF00000000000000000000027stuff&offset=0x10",
        parameters: [],
        page: [27, 0],
        items: [],
        total: 0,
      },
    ] as const;
    type Actor = Parameters<typeof buildApp>[2];
    async function mounted({
      query,
      items,
      total,
      actor,
      method = "GET",
    }: {
      query: string;
      items: readonly Record<string, unknown>[];
      total: number;
      actor: Actor;
      method?: "GET" | "HEAD";
    }) {
      const statements: { sql: string; parameters: readonly unknown[] }[] = [];
      const db: PgQueryable = {
        query: vi.fn(async (sql: string, parameters: readonly unknown[] = []) => {
          statements.push({ sql, parameters });
          const rows = sql.startsWith("SELECT COUNT(") ? [{ count: String(total) }] : [...items];
          return { rows, rowCount: rows.length };
        }),
      };
      const services = {
        listCatalogMergeCandidates: (params) => listCatalogMergeCandidates(db, params),
      } satisfies Pick<SourceObservationRouteServices, "listCatalogMergeCandidates">;
      const response = await buildApp(services as SourceObservationRouteServices, undefined, actor).request(
        path + query,
        {
          method,
          headers: { "x-catalog-permission": "catalog.view" },
        },
      );
      return { response, statements };
    }

    async function compareWire(
      input: { query: string; items: readonly Record<string, unknown>[]; total: number },
      actor: Actor,
      method: "GET" | "HEAD" = "GET",
    ) {
      const { response, statements } = await mounted({ ...input, actor, method });
      const native = observeWire({ ...input, permissions: actor?.permissions ?? null, method });
      expect(native.status).toBe(response.status);
      expect(native.contentType?.split(";")[0]).toBe(response.headers.get("content-type")?.split(";")[0]);
      expect(native.statements).toStrictEqual(statements);
      if (method === "HEAD") {
        expect(native.body).toBe("");
        expect(await response.text()).toBe("");
      } else {
        expect(JSON.parse(native.body)).toStrictEqual(await response.json());
      }
    }

    for (const input of cases) {
      const actor = { permissions: ["catalog.view"] } as const;
      const { response, statements } = await mounted({ ...input, actor });
      expect(response.status).toBe(200);
      expect(statements.map(({ parameters }) => parameters)).toEqual([
        input.parameters,
        [...input.parameters, ...input.page],
      ]);
      const body: unknown = await response.json();
      expect(body).toStrictEqual({ items: input.items, total: input.total });
      expect(observe(input.query, actor.permissions, input.items, input.total)).toStrictEqual({
        status: 200,
        statements,
        body,
      });
      if (wire !== undefined) await compareWire(input, actor);
    }
    const head = await mounted({ ...cases[0], actor: { permissions: ["catalog.view"] }, method: "HEAD" });
    expect(head.response.status).toBe(200);
    expect(await head.response.text()).toBe("");
    expect(head.statements).toHaveLength(2);
    for (const [actor, status] of [
      [null, 401],
      [{ permissions: ["catalog.manage"] }, 403],
    ] as const) {
      const { response, statements } = await mounted({ ...cases[0], actor });
      expect(response.status).toBe(status);
      expect(statements).toEqual([]);
      expect(observe("", actor?.permissions ?? null, [], 0)).toStrictEqual({ status, statements: [] });
      if (wire !== undefined) {
        await compareWire(cases[0], actor);
        await compareWire(cases[0], actor, "HEAD");
      }
    }
    if (wire !== undefined) {
      const actor = { permissions: ["catalog.view"] };
      await compareWire(cases[0], actor, "HEAD");
      await compareWire(
        { query: "?pr%6Fvider=tcgdex&provider=ignored&search=alias%FF_%C3%A9&limit&limit=5", items: [], total: 0 },
        actor,
      );
    }
  },
);

it.skipIf(wire === undefined)("keeps read failures private and refuses mutations before the Catalog port", () => {
  const input = { query: "", permissions: ["catalog.view"], total: 1, items: [sample], method: "GET" };
  for (const changes of [{ failed: true }, { total: null }, { total: -1 }]) {
    const observed = observeWire({ ...input, ...changes });
    expect(observed.status).toBe(500);
    expect(JSON.parse(observed.body)).toStrictEqual({
      error: { code: "internal_error", message: "Internal server error." },
    });
  }
  const post = observeWire({ ...input, method: "POST" });
  // The pinned detached Corten router returns 501 for methods it does not mount.
  expect(post.status).toBe(501);
  expect(post.statements).toEqual([]);
});
