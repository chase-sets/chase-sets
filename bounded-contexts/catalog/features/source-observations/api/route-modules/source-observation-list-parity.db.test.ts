import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { describe, expect, it, vi } from "vitest";
import { catalogCatalogItemSchemaSql } from "../../../catalog-items/read-model/schema";
import {
  listProductContentInclusionPolicies,
  listProductContentTypes,
} from "../../../product-contents/read-model/queries";
import { catalogProductContentsSchemaSql } from "../../../product-contents/read-model/schema";
import { catalogScopeRegistrySchemaSql } from "../../../scope-registry/read-model/schema";
import { getSourceObservationDetail, listCatalogMergeCandidates } from "../../read-model/queries";
import { catalogSourceObservationSchemaSql } from "../../read-model/schema";
import type { SourceObservationRouteServices } from "../route";
import { buildApp, manageActor, viewOnlyActor } from "./route-test-harness";
import { observeEvidenceProbe } from "./source-observation-evidence-parity.test-support";
import {
  admitListReadPair,
  listParityBinary,
  listParityConfig,
  listParityDatabase,
  listReadPortQuery,
  mountedSourceObservationList,
  observeListProbe as observeProbe,
  type ListRead,
} from "./source-observation-list-parity.test-support";

function combinedParityConfig(
  url?: string,
  marker?: string,
  listBinary?: string,
  detailBinary?: string,
  evidenceBinary?: string,
  mergeCandidateWireBinary?: string,
) {
  const list = listParityConfig(url, marker, listBinary);
  if (!list) return undefined;
  const detail = listParityBinary(detailBinary);
  const mergeCandidateWire = listParityBinary(mergeCandidateWireBinary);
  const evidence = listParityBinary(evidenceBinary);
  if (!detail || !evidence || !mergeCandidateWire) {
    throw new Error(
      "Catalog observation PostgreSQL parity requires all four probes: list, detail, evidence, and merge candidate wire.",
    );
  }
  return { ...list, detail, evidence, mergeCandidateWire };
}

const mergeCandidateWireBinary = listParityBinary(process.env.CATALOG_MERGE_CANDIDATE_LIST_WIRE_BINARY);
const config = combinedParityConfig(
  process.env.CATALOG_SOURCE_OBSERVATION_LIST_PARITY_PG_URL,
  process.env.CATALOG_SOURCE_OBSERVATION_LIST_PARITY_MARKER,
  process.env.CATALOG_SOURCE_OBSERVATION_LIST_PARITY_BINARY,
  process.env.CATALOG_SOURCE_OBSERVATION_DETAIL_PARITY_BINARY,
  process.env.CATALOG_SOURCE_OBSERVATION_EVIDENCE_PARITY_BINARY,
  mergeCandidateWireBinary,
);

async function assertListParityDatabase(db: PgQueryable, marker: string) {
  const result = await db.query(
    `SELECT current_user::text AS role,
            pg_catalog.current_setting('server_version_num')::integer / 10000 AS major,
            pg_catalog.shobj_description(oid, 'pg_database') = $2 AS marked,
            pg_catalog.pg_get_userbyid(datdba) = current_user AS owned,
            pg_catalog.to_regnamespace('catalog_source_observation_list_parity') IS NULL
              AND pg_catalog.to_regclass('public.catalog_source_observations') IS NULL
              AND pg_catalog.to_regclass('public.catalog_merge_candidates') IS NULL
              AND pg_catalog.to_regclass('public.catalog_merge_candidate_observations') IS NULL
              AND pg_catalog.to_regclass('public.catalog_product_content_types') IS NULL
              AND pg_catalog.to_regclass('public.catalog_product_content_inclusion_policies') IS NULL AS empty
       FROM pg_catalog.pg_database
      WHERE datname = $1 AND datname = pg_catalog.current_database()`,
    [listParityDatabase, `catalog-source-observation-list-parity:${marker}`],
  );
  if (
    !isDeepStrictEqual(result.rows, [{ role: listParityDatabase, major: 18, marked: true, owned: true, empty: true }])
  ) {
    throw new Error("Catalog list parity refused an unbound or nonempty database.");
  }
}

function admitDetailRead(frame: unknown, statements: readonly ListRead[], id: string): ListRead {
  const [statement] = statements;
  if (
    statements.length !== 1 ||
    !statement ||
    !/^SELECT \*, .* FROM catalog_source_observations WHERE observation_id = \$1$/u.test(statement.sql) ||
    !isDeepStrictEqual(statement.parameters, [id]) ||
    !isDeepStrictEqual(frame, { statement, body: null })
  ) {
    throw new Error("Catalog detail parity refused a different statement or parameter binding.");
  }
  return statement;
}

function mergeCandidateWireBody(frame: unknown, statements: readonly ListRead[]) {
  if (!frame || typeof frame !== "object" || !("body" in frame) || !("contentType" in frame)) {
    throw new Error("Catalog merge candidate parity refused a different wire response or statement binding.");
  }
  const { body, contentType } = frame;
  if (
    typeof body !== "string" ||
    typeof contentType !== "string" ||
    contentType.split(";")[0] !== "application/json" ||
    !isDeepStrictEqual(frame, { status: 200, contentType, body, statements })
  ) {
    throw new Error("Catalog merge candidate parity refused a different wire response or statement binding.");
  }
  return body;
}

function mergeCandidateWireJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    throw new Error("Catalog merge candidate parity refused invalid JSON.");
  }
}

function admitMergeCandidateReads(frame: unknown, statements: readonly ListRead[]) {
  const [count, page] = statements;
  if (
    statements.length !== 2 ||
    !count?.sql.startsWith("SELECT COUNT(*) as count FROM catalog_merge_candidates c ") ||
    !page?.sql.startsWith("SELECT c.candidate_id,") ||
    !page.sql.includes("FROM catalog_merge_candidates c") ||
    !page.sql.includes("ORDER BY c.updated_at DESC, c.candidate_id ASC") ||
    !isDeepStrictEqual(mergeCandidateWireJson(mergeCandidateWireBody(frame, statements)), { items: [], total: 0 })
  ) {
    throw new Error("Catalog merge candidate parity refused a different statement or parameter binding.");
  }
  return [count, page] as const;
}

describe("Catalog observation parity admission", () => {
  const executable = resolve("synthetic-probe");
  const marker = "1".repeat(64);
  const fakeUrl = `postgresql://${listParityDatabase}:fixture-only@127.0.0.1:38507/${listParityDatabase}`;

  it("allows only a complete local opt-in and leaves binary-only synthetic use independent", () => {
    expect(listParityConfig(undefined, undefined, executable)).toBeUndefined();
    expect(listParityConfig(fakeUrl, marker, executable)).toEqual({ url: fakeUrl, marker, binary: executable });
    for (const wrong of [
      fakeUrl.replace("127.0.0.1", "localhost"),
      fakeUrl.replace("127.0.0.1", "192.0.2.1"),
      fakeUrl.replace("38507", "5432"),
      fakeUrl.replace("38507", "65536"),
      fakeUrl.replace(`/${listParityDatabase}`, "/postgres"),
      fakeUrl + "?sslmode=require",
    ]) {
      expect(() => listParityConfig(wrong, marker, executable)).toThrow("IPv4 loopback");
    }
    expect(() => listParityConfig(fakeUrl, marker)).toThrow("complete");
    expect(() => listParityConfig(fakeUrl, "short", executable)).toThrow("complete");
  });

  it("requires the role, owner, PG18, external nonce and empty namespace before setup", async () => {
    const identity = { role: listParityDatabase, owned: true, major: 18, marked: true, empty: true };
    const valid = { query: vi.fn().mockResolvedValue({ rows: [identity] }) } satisfies PgQueryable;
    await expect(assertListParityDatabase(valid, marker)).resolves.toBeUndefined();
    expect(valid.query).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("pg_catalog.pg_database"), [
      listParityDatabase,
      `catalog-source-observation-list-parity:${marker}`,
    ]);
    for (const bad of [
      { role: "another-role" },
      { owned: false },
      { major: 17 },
      { marked: false },
      { empty: false },
    ]) {
      const query = vi.fn().mockResolvedValue({ rows: [{ ...identity, ...bad }] });
      await expect(assertListParityDatabase({ query }, marker)).rejects.toThrow("unbound or nonempty");
      expect(query).toHaveBeenCalledTimes(1);
    }
  });

  it("does not silently fall back to a smaller roster in the combined database case", () => {
    const detail = resolve("synthetic-detail-probe");
    const evidence = resolve("synthetic-evidence-probe");
    const wire = resolve("synthetic-merge-candidate-wire");
    expect(combinedParityConfig(undefined, undefined, executable, detail, evidence, wire)).toBeUndefined();
    expect(combinedParityConfig(fakeUrl, marker, executable, detail, evidence, wire)).toEqual({
      url: fakeUrl,
      marker,
      binary: executable,
      detail,
      evidence,
      mergeCandidateWire: wire,
    });
    for (const [list, details, sheet, candidates] of [
      [undefined, detail, evidence, wire],
      [executable, undefined, evidence, wire],
      [executable, detail, undefined, wire],
      [executable, detail, evidence, undefined],
    ]) {
      expect(() => combinedParityConfig(fakeUrl, marker, list, details, sheet, candidates)).toThrow();
    }
    expect(() => combinedParityConfig(fakeUrl, marker, executable, detail, "relative-evidence", wire)).toThrow(
      "absolute path",
    );
    expect(() => combinedParityConfig(fakeUrl, marker, executable, detail, evidence, "relative-wire")).toThrow(
      "absolute path",
    );
  });

  it("replays only the observed incumbent pair with exactly typed bindings, never the probe's statements", () => {
    const count = {
      sql: "SELECT COUNT(*) as count FROM catalog_merge_candidates c WHERE c.status = $1",
      parameters: ["ready"],
    };
    const page = {
      sql: "SELECT c.candidate_id, c.status FROM catalog_merge_candidates c WHERE c.status = $1 ORDER BY c.updated_at DESC, c.candidate_id ASC LIMIT $2 OFFSET $3",
      parameters: ["ready", 50, 0],
    };
    const statements = [count, page];
    const frame = {
      status: 200,
      contentType: "application/json",
      statements: structuredClone(statements),
      body: JSON.stringify({ items: [], total: 0 }),
    };
    const admitted = admitMergeCandidateReads(frame, statements);
    expect(admitted[0]).toBe(count);
    expect(admitted[1]).toBe(page);
    for (const rejected of [
      { ...frame, statements: [count, { ...page, sql: page.sql + " " }] },
      { ...frame, statements: [count, { ...page, parameters: ["ready", "50", 0] }] },
      { ...frame, statements: [count] },
      { ...frame, status: 403 },
      { ...frame, body: JSON.stringify({ items: [], total: 1 }) },
      { ...frame, contentType: "text/plain" },
      { ...frame, planOnly: true },
    ]) {
      expect(() => admitMergeCandidateReads(rejected, statements)).toThrow("refused");
    }
    expect(() => admitMergeCandidateReads({ ...frame, body: "not JSON" }, statements)).toThrow("invalid JSON");
    expect(mergeCandidateWireBody({ ...frame, body: "" }, statements)).toBe("");
  });

  it("admits only the sole mounted detail read with the exact ID and empty plan response", () => {
    const id = " obs'/missing ";
    const statement = {
      sql: "SELECT *, observed_at AS observed_at FROM catalog_source_observations WHERE observation_id = $1",
      parameters: [id],
    };
    const frame = { statement: structuredClone(statement), body: null };
    expect(admitDetailRead(frame, [statement], id)).toBe(statement);
    for (const candidate of [
      { ...frame, statement: { ...statement, sql: statement.sql + " LIMIT 1" } },
      { ...frame, statement: { ...statement, parameters: [id.trim()] } },
      { ...frame, body: {} },
      { ...frame, extra: true },
    ]) {
      expect(() => admitDetailRead(candidate, [statement], id)).toThrow("statement or parameter binding");
    }
    expect(() => admitDetailRead(frame, [statement, statement], id)).toThrow("statement or parameter binding");
    expect(() => admitDetailRead(frame, [statement], "wrong-id")).toThrow("statement or parameter binding");
  });

  it("refuses changed SQL, a changed parameter type, a missing query or an extra reply field", () => {
    const count = {
      sql: "SELECT COUNT(*) as count FROM catalog_source_observations WHERE provider_key = $1",
      parameters: ["tcgdex"],
    };
    const page = {
      sql: "SELECT observation_id FROM catalog_source_observations WHERE provider_key = $1 ORDER BY observed_at DESC, observation_id ASC LIMIT $2 OFFSET $3",
      parameters: ["tcgdex", 50, 0],
    };
    const trusted = [count, page];
    const matched = admitListReadPair({ statements: structuredClone(trusted) }, trusted);
    expect(matched[0]).toBe(count);
    expect(matched[1]).toBe(page);
    for (const candidate of [
      { statements: [count, { ...page, sql: page.sql + " " }] },
      { statements: [count, { ...page, parameters: ["tcgdex", "50", 0] }] },
      { statements: [count] },
      { statements: trusted, body: {} },
    ]) {
      expect(() => admitListReadPair(candidate, trusted)).toThrow("statement or parameter binding");
    }
  });
});

async function seedList(db: PgQueryable) {
  const recent = "2026-01-02T03:04:05.000006+02:00";
  const older = "2026-01-01T03:04:05.000006+02:00";
  const silver = { kind: "pokemon-card", name: "Silver", seriesId: "s", expansionName: "set" };
  const rows = [
    ["obs-b", "tcgdex", "en", "changed", recent, silver, { detail: { productLineId: "op" } }],
    [
      "obs-a",
      "tcgdex",
      "en",
      "observed",
      recent,
      {
        ...silver,
        productContentsPromotion: {
          lines: [
            {
              contentTypeId: "pct-named",
              inclusionPolicyId: "pip-default",
              containedCatalogItemId: "cat-a",
              quantity: 1,
            },
            { contentTypeId: "pct-legacy", candidateCatalogItemIds: ["cat-b", "cat-c"] },
          ],
        },
      },
      {
        productLineId: "op",
        offers: [{ SellerId: "synthetic-seller", marketPrice: { value: 9.5 }, note: "synthetic" }],
      },
    ],
    [
      "obs-wrong-product",
      "tcgdex",
      "en",
      "observed",
      older,
      { ...silver, productLineId: "op" },
      {
        productLineId: "wrong",
      },
    ],
    ["obs-promoted", "tcgdex", "en", "promoted", older, silver, { productLineId: "op" }],
    ["obs-fr", "tcgdex", "fr", "observed", older, silver, { productLineId: "op" }],
    [
      "obs-wrong-search",
      "tcgdex",
      "en",
      "observed",
      older,
      { ...silver, name: "Bronze" },
      {
        productLineId: "op",
      },
    ],
    ["obs-scryfall", "scryfall", "en", "promoted", older, { name: "Defiler", expansionId: "dmu" }, {}],
    ["obs-wrong-expansion", "scryfall", "en", "promoted", older, { name: "Defiler", expansionName: "dmu" }, {}],
  ] as const;
  for (const [id, provider, language, status, observedAt, normalized, payload] of rows) {
    await db.query(
      `INSERT INTO catalog_source_observations (
         observation_id, provider_key, external_key, source_url, language_code, source_record_hash,
         observed_at, source_profile_key, source_profile_version, source_mapping_fingerprint,
         normalized, source_payload, status, updated_at
       ) VALUES ($1,$2,$1,'https://example.invalid/catalog',$3,'synthetic-hash',
                 $4,'synthetic-profile','1','synthetic-mapping',$5,$6,$7,$4)`,
      [id, provider, language, observedAt, normalized, { ...payload, raw: "not-public" }, status],
    );
  }
}

async function seedEvidenceLabels(db: PgQueryable) {
  await db.query(
    `INSERT INTO catalog_product_content_types (content_type_id, key, display_name, sort_order)
     VALUES ('pct-named', 'named', $1::jsonb, 10), ('pct-legacy', 'legacy-key', $2::jsonb, 20)`,
    [{ defaultLocale: "en", values: { en: "Stored pack", ja: "not selected" } }, JSON.stringify("legacy scalar")],
  );
  await db.query(
    `INSERT INTO catalog_product_content_inclusion_policies (inclusion_policy_id, key, display_name)
     VALUES ('pip-default', 'sealed-default', $1::jsonb)`,
    [{ defaultLocale: "en", values: {} }],
  );
}

async function compareList(
  db: PgQueryable,
  binary: string,
  search: string,
  expected: { readonly ids: readonly string[]; readonly total: number },
) {
  const statements: ListRead[] = [];
  const app = mountedSourceObservationList({
    query<Row>(sql: string, parameters: readonly unknown[] = []) {
      statements.push({ sql, parameters });
      return db.query<Row>(sql, parameters);
    },
  });
  const response = await app.request("/source-observations" + search);
  expect(response.status).toBe(200);
  const query = listReadPortQuery(search);
  const body = (await response.json()) as {
    readonly items: readonly { readonly observation_id: string }[];
    readonly total: number;
    readonly count: number;
  };
  expect(body).toMatchObject({ total: expected.total, count: expected.ids.length });
  expect(body.items.map((item) => item.observation_id)).toEqual(expected.ids);
  for (const item of body.items) expect(item).not.toHaveProperty("source_payload");

  const [count, page] = admitListReadPair(observeProbe(binary, { action: "plan", query }), statements);
  const countResult = await db.query<{ count: string }>(count.sql, count.parameters);
  const pageResult = await db.query(page.sql, page.parameters);
  expect(countResult.rows).toHaveLength(1);
  expect(observeProbe(binary, { query, total: Number(countResult.rows[0]?.count), items: pageResult.rows })).toEqual({
    statements,
    body,
  });
  return body;
}

async function compareDetail(db: PgQueryable, binary: string, id: string, status: 200 | 404) {
  const statements: ListRead[] = [];
  const recording: PgQueryable = {
    query<Row>(sql: string, parameters: readonly unknown[] = []) {
      statements.push({ sql, parameters });
      return db.query<Row>(sql, parameters);
    },
  };
  const services = {
    getSourceObservationDetail: (id) => getSourceObservationDetail(recording, id),
  } satisfies Pick<SourceObservationRouteServices, "getSourceObservationDetail">;
  const app = buildApp(services as SourceObservationRouteServices, undefined, viewOnlyActor);
  const response = await app.request("/source-observations/" + encodeURIComponent(id));
  expect(response.status).toBe(status);
  const body: unknown = await response.json();
  const statement = admitDetailRead(observeProbe(binary, { id, rows: [] }), statements, id);
  // The child never supplies the SQL we execute. The admitted statement is the
  // one observed from the incumbent route on this same transaction.
  const result = await db.query(statement.sql, statement.parameters);
  expect(result.rows).toHaveLength(status === 200 ? 1 : 0);
  if (status === 200) {
    expect(result.rows[0]).toMatchObject({
      source_payload: { offers: [{ SellerId: "synthetic-seller", marketPrice: { value: 9.5 }, note: "synthetic" }] },
    });
    expect(body).toMatchObject({
      observation_id: id,
      observed_at: "2026-01-02T01:04:05.000006Z",
      source_updated_at: null,
      source_payload: { offers: [{ SellerId: "<redacted>", marketPrice: "<redacted>", note: "synthetic" }] },
    });
  } else {
    expect(body).toEqual({ error: { code: "not_found", message: "Source observation not found." } });
  }
  expect(observeProbe(binary, { id, rows: result.rows })).toEqual({ statement, body: status === 200 ? body : null });
}

async function compareEvidence(db: PgQueryable, binary: string, id: string, status: 200 | 404, canManage: boolean) {
  const statements: ListRead[] = [];
  const replies: unknown[][] = [];
  const recording: PgQueryable = {
    async query<Row>(sql: string, parameters: readonly unknown[] = []) {
      const index = statements.push({ sql, parameters }) - 1;
      const result = await db.query<Row>(sql, parameters);
      replies[index] = result.rows;
      return result;
    },
  };
  const services: Partial<SourceObservationRouteServices> = {
    getSourceObservationDetail: (observationId) => getSourceObservationDetail(recording, observationId),
    listProductContentsEvidenceLabels: async () => {
      const [contentTypes, inclusionPolicies] = await Promise.all([
        listProductContentTypes(recording),
        listProductContentInclusionPolicies(recording),
      ]);
      return { contentTypes, inclusionPolicies };
    },
  } satisfies Pick<SourceObservationRouteServices, "getSourceObservationDetail" | "listProductContentsEvidenceLabels">;
  const app = buildApp(services as SourceObservationRouteServices, undefined, canManage ? manageActor : viewOnlyActor);
  const response = await app.request("/source-observations/" + encodeURIComponent(id) + "/evidence");
  expect(response.status).toBe(status);
  const body: unknown = await response.json();
  const [rows, contentTypes, inclusionPolicies] = replies;
  if (!rows) throw new Error("Expected the mounted observation read before any label read.");
  const [statement, ...labelStatements] = statements;
  // All SQL executed above came from mounted incumbent services. Only compare
  // probe statements; return raw replies, never the incumbent's mapped labels.
  if (status === 404) {
    expect(statements).toHaveLength(1);
    expect(rows).toHaveLength(0);
    expect(body).toEqual({ error: { code: "not_found", message: "Source observation not found." } });
    expect(observeEvidenceProbe(binary, id, rows, canManage, null)).toMatchObject({ statement, body: null });
    return;
  }
  expect(statements).toHaveLength(3);
  expect(rows).toHaveLength(1);
  if (!contentTypes || !inclusionPolicies) throw new Error("Expected both raw Catalog label replies.");
  expect(contentTypes).toHaveLength(2);
  expect(inclusionPolicies).toHaveLength(1);
  expect(body).toMatchObject({
    observationId: id,
    detail: {
      observedAt: "2026-01-02T01:04:05.000006Z",
      sourceUpdatedAt: null,
      productContentsEvidence: {
        state: "unresolved",
        rows: [
          { contentTypeLabel: "Stored pack", inclusionPolicyLabel: "sealed-default", state: "reviewable" },
          { contentTypeLabel: "legacy-key", inclusionPolicyLabel: null, state: "unresolved" },
        ],
      },
      promotionReadiness: canManage
        ? { state: "eligible", blockers: [] }
        : { state: "blocked", blockers: ["permission-denied"] },
    },
  });
  expect(JSON.stringify(body)).not.toMatch(/synthetic-seller|not-public|legacy scalar/u);
  expect(observeEvidenceProbe(binary, id, rows, canManage, { contentTypes, inclusionPolicies })).toStrictEqual({
    statement,
    labelStatements,
    body,
  });
}

async function seedMergeCandidates(db: PgQueryable) {
  await db.query(`INSERT INTO catalog_scope_records (
    scope_record_id, product_domain, scope_kind, reference_type_key, reference_record_id, reference_record_key, name
  ) VALUES ('scope-fixture', 'one-piece', 'set', 'set', 'test-set', 'SET', 'Test Set')`);
  for (const [id, name, members] of [
    ["cand-a", "A%_B first", ["obs-a", "obs-fr"]],
    ["cand-b", "a%_b second", ["obs-b"]],
    ["cand-split", "AXXB decoy", ["obs-fr", "obs-wrong-product"]],
    ["cand-empty", "No members", []],
  ] as const) {
    await db.query(
      `INSERT INTO catalog_merge_candidates (
        candidate_id, scope_record_id, identity_fingerprint, sync_run_ids_json, status, identity_json,
        matched_catalog_item_id, proposed_catalog_item_facts_json, promotion_intent, created_at, updated_at
      ) VALUES ($1,'scope-fixture',$1,'["run-shared"]'::jsonb,'ready','{"collectorNumber":"007"}'::jsonb,
        'cat-fixture',$2,'link-existing-catalog-item',$3,$3)`,
      [id, { name, expansionName: "set", productLineName: "One Piece" }, "2026-01-08T09:10:11.000012+02:00"],
    );
    for (const member of members) {
      await db.query(
        `INSERT INTO catalog_merge_candidate_observations (
          candidate_id, observation_id, provider_key, external_key, source_record_hash,
          source_profile_key, source_profile_version, source_mapping_fingerprint, observed_at, added_at
        ) SELECT $1, observation_id, provider_key, external_key, source_record_hash,
          source_profile_key, source_profile_version, source_mapping_fingerprint, observed_at, updated_at
          FROM catalog_source_observations WHERE observation_id = $2`,
        [id, member],
      );
    }
  }
}

async function compareMergeCandidates(
  db: PgQueryable,
  binary: string,
  search: string,
  expected: { ids: readonly string[]; total: number },
  verifyHead = false,
) {
  const statements: ListRead[] = [];
  const recording: PgQueryable = {
    query<Row>(sql: string, parameters: readonly unknown[] = []) {
      statements.push({ sql, parameters });
      return db.query<Row>(sql, parameters);
    },
  };
  const services = {
    listCatalogMergeCandidates: (params) => listCatalogMergeCandidates(recording, params),
  } satisfies Pick<SourceObservationRouteServices, "listCatalogMergeCandidates">;
  const actor = viewOnlyActor;
  if (!actor) throw new Error("Catalog merge candidate parity requires its view-only fixture actor.");
  const app = buildApp(services as SourceObservationRouteServices, undefined, actor);
  const path = "/source-observations/merge-candidates" + search;
  const response = await app.request(path);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")?.split(";")[0]).toBe("application/json");
  const body = (await response.json()) as { items: { candidate_id: string }[]; total: number };
  expect(Object.keys(body).sort()).toEqual(["items", "total"]);
  expect(body.total).toBe(expected.total);
  expect(body.items.map((row) => row.candidate_id)).toEqual(expected.ids);

  const input = { method: "GET", query: search, permissions: actor.permissions, failed: false };
  const plan = observeProbe(binary, { ...input, items: [], total: 0 });
  const [count, page] = admitMergeCandidateReads(plan, statements);
  // Only replay the original incumbent queries. The probe has no database
  // credentials, and none of its output is used as an executable statement.
  const countResult = await db.query<{ count: string }>(count.sql, count.parameters);
  const pageResult = await db.query(page.sql, page.parameters);
  expect(countResult.rows).toHaveLength(1);
  const fromDatabase = { ...input, total: Number(countResult.rows[0]?.count), items: pageResult.rows };
  expect(mergeCandidateWireJson(mergeCandidateWireBody(observeProbe(binary, fromDatabase), statements))).toEqual(body);
  if (verifyHead) {
    const head = await app.request(path, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")?.split(";")[0]).toBe("application/json");
    expect(await head.text()).toBe("");
    const headStatements = statements.slice(2);
    expect(headStatements).toStrictEqual([count, page]);
    const nativeHead = observeProbe(binary, { ...fromDatabase, method: "HEAD" });
    expect(mergeCandidateWireBody(nativeHead, headStatements)).toBe("");
  }
  return body.items;
}

it.skipIf(mergeCandidateWireBinary === undefined)(
  "exercises the combined fixture's mounted GET and HEAD exchange before opening PostgreSQL",
  async () => {
    if (!mergeCandidateWireBinary) throw new Error("Expected the detached Catalog wire probe.");
    const query = vi.fn(async (sql: string) => ({
      rows: sql.startsWith("SELECT COUNT(") ? [{ count: "3" }] : [{ candidate_id: "synthetic", stale_at: null }],
    }));
    await compareMergeCandidates(
      { query },
      mergeCandidateWireBinary,
      "?limit=1",
      { ids: ["synthetic"], total: 3 },
      true,
    );
    expect(query).toHaveBeenCalledTimes(6);
  },
);

it.skipIf(config === undefined)(
  "matches mounted Catalog observation list, detail, evidence and Corten merge candidate HTTP against the same PostgreSQL rows",
  async () => {
    if (!config) throw new Error("Catalog list requires its marked disposable PostgreSQL target.");
    const pools = createMultiContextTestPools({ catalog: config.url });
    try {
      const db = await pools.catalog.connect();
      try {
        await assertListParityDatabase(db, config.marker);
        await db.query("BEGIN");
        try {
          await db.query("SET LOCAL statement_timeout TO '5s'");
          await db.query("CREATE SCHEMA catalog_source_observation_list_parity");
          await db.query("SET LOCAL search_path TO catalog_source_observation_list_parity, pg_catalog");
          await db.query("SET LOCAL TIME ZONE 'Pacific/Honolulu'");
          await db.query(catalogScopeRegistrySchemaSql);
          await db.query(catalogSourceObservationSchemaSql);
          await db.query(catalogCatalogItemSchemaSql);
          await db.query(catalogProductContentsSchemaSql);
          await seedList(db);
          await seedEvidenceLabels(db);
          const first = await compareList(db, config.binary, "?limit=2", { ids: ["obs-a", "obs-b"], total: 8 });
          expect(first.items[0]).toMatchObject({
            observed_at: "2026-01-02T01:04:05.000006Z",
            source_updated_at: null,
            sync_run_id: null,
          });
          await compareList(
            db,
            config.binary,
            "?provider=tcgdex&language=en&productLineId=op&seriesId=s&expansionId=SET&status=eligible&search=Silver&limit=1&offset=1",
            { ids: ["obs-b"], total: 2 },
          );
          await compareList(db, config.binary, "?source=scryfall&setId=dmu&status=promoted", {
            ids: ["obs-scryfall"],
            total: 1,
          });
          await compareList(db, config.binary, "?provider=synthetic-absent", { ids: [], total: 0 });
          await compareDetail(db, config.detail, "obs-a", 200);
          await compareDetail(db, config.detail, " obs'/missing ", 404);
          await compareEvidence(db, config.evidence, "obs-a", 200, false);
          await compareEvidence(db, config.evidence, "obs-a", 200, true);
          await compareEvidence(db, config.evidence, " obs'/missing ", 404, true);
          await seedMergeCandidates(db);
          const [firstCandidate] = await compareMergeCandidates(
            db,
            config.mergeCandidateWire,
            "?search=A%25_B&limit=1",
            { ids: ["cand-a"], total: 2 },
            true,
          );
          expect(firstCandidate).toMatchObject({
            identity_json: {
              collectorNumber: "007",
              printedProductName: "A%_B first",
              setName: "set",
              productLineName: "One Piece",
            },
            created_at: "2026-01-08T07:10:11.000012Z",
            stale_at: null,
            observation_count: 2,
          });
          const scoped =
            "?provider=tcgdex&language=en&productLineId=op&setId=set&status=ready&status=rejected" +
            "&syncRunId=run-shared&scopeRecordId=scope-fixture&matchedCatalogItemId=cat-fixture";
          const [scopedCandidate] = await compareMergeCandidates(db, config.mergeCandidateWire, scoped, {
            ids: ["cand-a", "cand-b"],
            total: 2,
          });
          // A matching observation admits the candidate; it does not redact its other membership.
          expect(scopedCandidate).toMatchObject({
            membership_json: [{ observationId: "obs-a" }, { observationId: "obs-fr" }],
          });
          await compareMergeCandidates(db, config.mergeCandidateWire, scoped + "&limit=1&offset=1", {
            ids: ["cand-b"],
            total: 2,
          });
          const [noMembers] = await compareMergeCandidates(
            db,
            config.mergeCandidateWire,
            "?identityFingerprint=cand-empty",
            {
              ids: ["cand-empty"],
              total: 1,
            },
          );
          expect(noMembers).toMatchObject({ observation_count: 0, membership_json: [] });
          await compareMergeCandidates(db, config.mergeCandidateWire, "?syncRunId=missing-run", { ids: [], total: 0 });
        } finally {
          await db.query("ROLLBACK");
        }
        await assertListParityDatabase(db, config.marker);
      } finally {
        db.release();
      }
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  20_000,
);
