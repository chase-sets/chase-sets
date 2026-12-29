import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CatalogAuthoringEnv } from "../../../support/authoring-support/api";
import { catalogScopeRegistryRoutes, scopeRecordDetailFromRow, type CatalogScopeRegistryRouteServices } from "./route";
import type { CatalogScopeRecordRow } from "../read-model/queries";
import { CATALOG_SCOPE_STALE_SYNC_MS } from "../domain/scope-row-status";

const viewActor: CatalogAuthoringEnv["Variables"]["actor"] = { permissions: ["catalog.view"] };

function paldeanFatesRow(overrides: Partial<CatalogScopeRecordRow> = {}): CatalogScopeRecordRow {
  return {
    scope_record_id: "ref_expansion_paldean_fates",
    product_domain: "pokemon",
    scope_kind: "expansion",
    reference_type_key: "expansion",
    reference_record_id: "ref_expansion_paldean_fates",
    reference_record_key: "paldean-fates",
    name_i18n: {},
    name: "Paldean Fates",
    parent_scope_record_id: "ref_series_scarlet_violet",
    product_line_scope_record_id: "ref_product_line_pokemon",
    series_scope_record_id: "ref_series_scarlet_violet",
    release_date: "2024-01-26",
    official_set_code: "PAF",
    language_editions: ["en", "ja"],
    attributes: {},
    relationships: [],
    lifecycle_status: "active",
    updated_at: "2026-07-03T12:00:00.000Z",
    ...overrides,
  };
}

const noCards = { total: 0, ready: 0, blocked: 0, stale: 0, promoted: 0 };

function buildApp(
  services: Omit<CatalogScopeRegistryRouteServices, "countScopeCandidates"> &
    Partial<CatalogScopeRegistryRouteServices>,
  actor: CatalogAuthoringEnv["Variables"]["actor"] | null,
  getAliasReview?: Parameters<typeof catalogScopeRegistryRoutes>[1],
) {
  const app = new Hono<CatalogAuthoringEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", actor);
    await next();
  });
  app.route(
    "/scope-records",
    catalogScopeRegistryRoutes({ countScopeCandidates: async () => noCards, ...services }, getAliasReview),
  );
  return app;
}

describe("scopeRecordDetailFromRow", () => {
  it("maps the DB row to the camelCase client contract, including language editions", () => {
    expect(scopeRecordDetailFromRow(paldeanFatesRow(), "2026-07-14T12:00:00.000Z")).toEqual({
      scopeRecordId: "ref_expansion_paldean_fates",
      productDomain: "pokemon",
      scopeKind: "expansion",
      referenceTypeKey: "expansion",
      referenceRecordId: "ref_expansion_paldean_fates",
      referenceRecordKey: "paldean-fates",
      name: "Paldean Fates",
      parentScopeRecordId: "ref_series_scarlet_violet",
      productLineScopeRecordId: "ref_product_line_pokemon",
      seriesScopeRecordId: "ref_series_scarlet_violet",
      releaseDate: "2024-01-26",
      officialSetCode: "PAF",
      languageEditions: ["en", "ja"],
      lifecycleStatus: "active",
      updatedAt: "2026-07-03T12:00:00.000Z",
      promotionReadiness: "live",
      syncFreshness: "fresh",
    });
  });

  it("normalizes a non-array language_editions column to an empty list", () => {
    expect(
      scopeRecordDetailFromRow(paldeanFatesRow({ language_editions: null }), "2026-07-14T12:00:00.000Z")
        .languageEditions,
    ).toEqual([]);
  });
});

describe("Catalog scope registry route", () => {
  it("returns the scope record for catalog.view operators", async () => {
    const getScopeRecord = vi.fn().mockResolvedValue(paldeanFatesRow());
    const app = buildApp({ getScopeRecord, listScopeRecords: vi.fn() }, viewActor);

    const response = await app.request("/scope-records/ref_expansion_paldean_fates");

    expect(response.status).toBe(200);
    expect(getScopeRecord).toHaveBeenCalledWith("ref_expansion_paldean_fates");
    const body = await response.json();
    expect(body.languageEditions).toEqual(["en", "ja"]);
  });

  it("returns 404 when the scope record does not exist", async () => {
    const getScopeRecord = vi.fn().mockResolvedValue(null);
    const app = buildApp({ getScopeRecord, listScopeRecords: vi.fn() }, viewActor);

    const response = await app.request("/scope-records/ref_missing");

    expect(response.status).toBe(404);
  });

  it("returns 401 when no actor is present", async () => {
    const getScopeRecord = vi.fn();
    const app = buildApp({ getScopeRecord, listScopeRecords: vi.fn() }, null);

    const response = await app.request("/scope-records/ref_expansion_paldean_fates");

    expect(response.status).toBe(401);
    expect(getScopeRecord).not.toHaveBeenCalled();
  });

  it("returns 403 when the actor lacks catalog.view", async () => {
    const getScopeRecord = vi.fn();
    const app = buildApp({ getScopeRecord, listScopeRecords: vi.fn() }, { permissions: [] });

    const response = await app.request("/scope-records/ref_expansion_paldean_fates");

    expect(response.status).toBe(403);
    expect(getScopeRecord).not.toHaveBeenCalled();
  });
});

describe("Catalog scope registry journey route", () => {
  const pendingJapaneseAlias = {
    aliasHash: "hash_ja",
    targetKind: "reference-record",
    targetId: "ref_expansion_paldean_fates",
    aliasLanguageCode: "ja",
    reviewStatus: "pending",
  };

  it("returns the scope with its language editions and journey, read from its Reference Record's aliases", async () => {
    const getScopeRecord = vi.fn().mockResolvedValue(paldeanFatesRow());
    const getAliasReview = vi.fn().mockResolvedValue({ candidates: [pendingJapaneseAlias] });
    const app = buildApp({ getScopeRecord, listScopeRecords: vi.fn() }, viewActor, getAliasReview);

    const response = await app.request("/scope-records/ref_expansion_paldean_fates/journey");

    expect(response.status).toBe(200);
    expect(getScopeRecord).toHaveBeenCalledWith("ref_expansion_paldean_fates");
    expect(getAliasReview).toHaveBeenCalledExactlyOnceWith({
      generatedAt: expect.any(String),
      filter: { targetKind: "reference-record", targetId: "ref_expansion_paldean_fates" },
    });
    const body = await response.json();
    expect(body.scope.officialSetCode).toBe("PAF");
    expect(body.languageEditionReviewFailed).toBe(false);
    expect(
      body.languageEditions.editions.map((edition: { languageCode: string; linkState: string }) => [
        edition.languageCode,
        edition.linkState,
      ]),
    ).toEqual([
      ["en", "linked"],
      ["ja", "pending-review"],
    ]);
    expect(body.overview.condition).toBe("conflict");
    expect(body.overview.stages).toContainEqual({ key: "candidates", status: "current" });
  });

  it("reports a failed alias review instead of failing the read", async () => {
    const getScopeRecord = vi.fn().mockResolvedValue(paldeanFatesRow());
    const getAliasReview = vi.fn().mockRejectedValue(new Error("alias review down"));
    const app = buildApp({ getScopeRecord, listScopeRecords: vi.fn() }, viewActor, getAliasReview);

    const response = await app.request("/scope-records/ref_expansion_paldean_fates/journey");

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.languageEditionReviewFailed).toBe(true);
    expect(body.overview.condition).toBe("partial-failure");
  });

  it("returns 404 when the scope record does not exist", async () => {
    const getAliasReview = vi.fn();
    const app = buildApp(
      { getScopeRecord: vi.fn().mockResolvedValue(null), listScopeRecords: vi.fn() },
      viewActor,
      getAliasReview,
    );

    const response = await app.request("/scope-records/ref_missing/journey");

    expect(response.status).toBe(404);
    expect(getAliasReview).not.toHaveBeenCalled();
  });

  it("returns 403 when the actor lacks catalog.view", async () => {
    const getScopeRecord = vi.fn();
    const app = buildApp({ getScopeRecord, listScopeRecords: vi.fn() }, { permissions: [] }, vi.fn());

    const response = await app.request("/scope-records/ref_expansion_paldean_fates/journey");

    expect(response.status).toBe(403);
    expect(getScopeRecord).not.toHaveBeenCalled();
  });
});

describe("Catalog scope registry list route", () => {
  it("returns the canonical scope record list for catalog.view operators", async () => {
    const listScopeRecords = vi
      .fn()
      .mockResolvedValue({ items: [paldeanFatesRow()], total: 1, facets: { languageEditions: ["en", "ja"] } });
    const app = buildApp({ getScopeRecord: vi.fn(), listScopeRecords }, viewActor);

    const response = await app.request("/scope-records");

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.total).toBe(1);
    expect(body.count).toBe(1);
    expect(body.items[0].officialSetCode).toBe("PAF");
    expect(body.items[0].languageEditions).toEqual(["en", "ja"]);
  });

  it("parses product domain / scope kind / status / search / pagination into the query params", async () => {
    const listScopeRecords = vi.fn().mockResolvedValue({ items: [], total: 0, facets: { languageEditions: [] } });
    const app = buildApp({ getScopeRecord: vi.fn(), listScopeRecords }, viewActor);

    await app.request(
      "/scope-records?productDomain=pokemon&scopeKind=expansion&status=active&languageEdition=ja&search=paldean&limit=25&offset=50",
    );

    expect(listScopeRecords).toHaveBeenCalledWith({
      productDomain: "pokemon",
      scopeKind: "expansion",
      lifecycleStatus: "active",
      languageEdition: "ja",
      search: "paldean",
      limit: 25,
      offset: 50,
    });
  });

  it.each([
    ["languageEdition=%20ja%20", "ja"],
    ["languageEdition=", undefined],
    ["languageEdition=%20%20", undefined],
  ])("trims or omits the language edition filter for %s", async (search, expected) => {
    const listScopeRecords = vi.fn().mockResolvedValue({ items: [], total: 0, facets: { languageEditions: [] } });
    const app = buildApp({ getScopeRecord: vi.fn(), listScopeRecords }, viewActor);

    await app.request(`/scope-records?${search}`);

    expect(listScopeRecords.mock.calls[0]?.[0].languageEdition).toBe(expected);
  });

  it("ignores unknown enum filter values rather than forwarding them", async () => {
    const listScopeRecords = vi.fn().mockResolvedValue({ items: [], total: 0, facets: { languageEditions: [] } });
    const app = buildApp({ getScopeRecord: vi.fn(), listScopeRecords }, viewActor);

    await app.request("/scope-records?productDomain=not-a-domain&status=not-a-status");

    expect(listScopeRecords).toHaveBeenCalledWith({ limit: 50, offset: 0 });
  });

  it("clamps the page limit to the maximum", async () => {
    const listScopeRecords = vi.fn().mockResolvedValue({ items: [], total: 0, facets: { languageEditions: [] } });
    const app = buildApp({ getScopeRecord: vi.fn(), listScopeRecords }, viewActor);

    await app.request("/scope-records?limit=100000");

    expect(listScopeRecords.mock.calls[0]?.[0].limit).toBe(200);
  });

  it("returns 401 when no actor is present", async () => {
    const listScopeRecords = vi.fn();
    const app = buildApp({ getScopeRecord: vi.fn(), listScopeRecords }, null);

    const response = await app.request("/scope-records");

    expect(response.status).toBe(401);
    expect(listScopeRecords).not.toHaveBeenCalled();
  });

  it("returns 403 when the actor lacks catalog.view", async () => {
    const listScopeRecords = vi.fn();
    const app = buildApp({ getScopeRecord: vi.fn(), listScopeRecords }, { permissions: [] });

    const response = await app.request("/scope-records");

    expect(response.status).toBe(403);
    expect(listScopeRecords).not.toHaveBeenCalled();
  });
});

describe("Catalog scope registry row status", () => {
  const GENERATED_AT = "2026-07-14T12:00:00.000Z";
  const generatedMs = Date.parse(GENERATED_AT);

  afterEach(() => {
    vi.useRealTimers();
  });

  async function listRows(rows: CatalogScopeRecordRow[]) {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(GENERATED_AT));
    const listScopeRecords = vi.fn().mockResolvedValue({ items: rows, total: rows.length });
    const app = buildApp({ getScopeRecord: vi.fn(), listScopeRecords }, viewActor);
    const response = await app.request("/scope-records");
    expect(response.status).toBe(200);
    return (await response.json()) as {
      generatedAt: string;
      items: { scopeRecordId: string; promotionReadiness: string; syncFreshness: string }[];
    };
  }

  it("maps every lifecycle status to its promotion readiness over HTTP", async () => {
    const body = await listRows(
      (["draft", "active", "deprecated", "archived"] as const).map((status) =>
        paldeanFatesRow({ scope_record_id: status, lifecycle_status: status, updated_at: GENERATED_AT }),
      ),
    );

    expect(Object.fromEntries(body.items.map((item) => [item.scopeRecordId, item.promotionReadiness]))).toEqual({
      draft: "unpublished",
      active: "live",
      deprecated: "deprecated",
      archived: "archived",
    });
  });

  it("measures sync freshness against the response's generatedAt at the 14-day boundary", async () => {
    const at = (offsetMs: number) => new Date(generatedMs - offsetMs).toISOString();
    const body = await listRows([
      paldeanFatesRow({ scope_record_id: "inside", updated_at: at(CATALOG_SCOPE_STALE_SYNC_MS - 1) }),
      paldeanFatesRow({ scope_record_id: "boundary", updated_at: at(CATALOG_SCOPE_STALE_SYNC_MS) }),
      paldeanFatesRow({ scope_record_id: "outside", updated_at: at(CATALOG_SCOPE_STALE_SYNC_MS + 1) }),
    ]);

    expect(body.generatedAt).toBe(GENERATED_AT);
    expect(CATALOG_SCOPE_STALE_SYNC_MS).toBe(14 * 24 * 60 * 60 * 1000);
    expect(Object.fromEntries(body.items.map((item) => [item.scopeRecordId, item.syncFreshness]))).toEqual({
      inside: "fresh",
      boundary: "fresh",
      outside: "stale",
    });
  });

  it("reads a malformed updatedAt as a stale sync so it surfaces for review", async () => {
    const body = await listRows([
      paldeanFatesRow({ scope_record_id: "garbage", updated_at: "not-a-timestamp" }),
      paldeanFatesRow({ scope_record_id: "empty", updated_at: "" }),
    ]);

    expect(body.items.map((item) => item.syncFreshness)).toEqual(["stale", "stale"]);
  });

  it("includes both row facts on the single-record read", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(GENERATED_AT));
    const getScopeRecord = vi
      .fn()
      .mockResolvedValue(paldeanFatesRow({ lifecycle_status: "draft", updated_at: "2026-01-01T00:00:00.000Z" }));
    const app = buildApp({ getScopeRecord, listScopeRecords: vi.fn() }, viewActor);

    const response = await app.request("/scope-records/ref_expansion_paldean_fates");
    const body = await response.json();

    expect(body.promotionReadiness).toBe("unpublished");
    expect(body.syncFreshness).toBe("stale");
  });
});
