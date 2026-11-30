import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LoaderFunctionArgs } from "react-router";
import { ApiError as CatalogApiError } from "../../../../../support/shell-support/api/client";
import { catalogAttentionQueueReadModelFixture } from "../../../../attention-queue/api/attention-queue-test-fixtures";
import { buildCatalogAliasReviewReadModel } from "../../../../alias-equivalence/api/alias-review-admin-contracts";

const { mockCreateCatalogRequestApiClient } = vi.hoisted(() => ({
  mockCreateCatalogRequestApiClient: vi.fn(),
}));

vi.mock("../../../../../support/request-support/api-client", async () => {
  const actual = await vi.importActual<typeof import("../../../../../support/request-support/api-client")>(
    "../../../../../support/request-support/api-client",
  );
  return { ...actual, createCatalogRequestApiClient: mockCreateCatalogRequestApiClient };
});

const { loader } = await import("./scope-landing-loader");

const aliasFilter = {
  providerKey: null,
  sourceProfileVersion: null,
  aliasType: null,
  reviewStatuses: [],
  observationId: null,
  targetKind: null,
  targetId: null,
};

function scopeRow(overrides: Record<string, unknown> = {}) {
  return {
    scopeRecordId: "scope_expansion_paldean_fates",
    productDomain: "pokemon",
    scopeKind: "expansion",
    referenceTypeKey: "expansion",
    referenceRecordId: "ref_expansion_paldean_fates",
    referenceRecordKey: "paldean-fates",
    name: "Paldean Fates",
    parentScopeRecordId: null,
    productLineScopeRecordId: null,
    seriesScopeRecordId: null,
    releaseDate: "2024-01-26",
    officialSetCode: "PAF",
    languageEditions: ["en", "ja"],
    lifecycleStatus: "active",
    updatedAt: "2026-07-03T12:00:00.000Z",
    promotionReadiness: "live",
    syncFreshness: "fresh",
    ...overrides,
  };
}

function runLoader(url: string) {
  return loader({
    request: new Request(url),
    params: {},
    context: {},
  } as unknown as LoaderFunctionArgs);
}

describe("Catalog scope-landing route loader", () => {
  it("passes evidence demand through one existing surface read and omits it on ordinary home loads", async () => {
    const auditEvidence = {
      selection: { reference: "source-observation/obs-1", state: "resolved", deepLinkOpen: true },
    };
    const aliases = buildCatalogAliasReviewReadModel({
      generatedAt: "2026-11-16T00:00:00.000Z",
      filter: aliasFilter,
      candidateRows: [],
      catalogItemAliasRows: [],
      referenceRecordAliasRows: [],
    });
    const getCatalogAliasReviewReadModel = vi.fn().mockResolvedValue(aliases);
    const getCatalogPrimaryWorkbenchSurface = vi
      .fn()
      .mockResolvedValue({ readModel: { auditEvidence }, aliasReview: aliases });
    mockCreateCatalogRequestApiClient.mockReturnValue({
      listCatalogScopeRecords: vi.fn().mockResolvedValue({ items: [scopeRow()], total: 1, count: 1 }),
      getCatalogPrimaryWorkbenchSurface,
      getCatalogAliasReviewReadModel,
    });
    await runLoader("https://admin.example/catalog/scopes?search=paldean");
    expect(getCatalogPrimaryWorkbenchSurface).not.toHaveBeenCalled();
    const result = await runLoader(
      "https://admin.example/catalog/scopes?search=paldean&evidenceRef=source-observation/obs-1",
    );
    expect(getCatalogPrimaryWorkbenchSurface).toHaveBeenCalledExactlyOnceWith(
      "daily",
      "/catalog/scopes?search=paldean&evidenceRef=source-observation/obs-1",
    );
    expect(result.auditEvidence).toBe(auditEvidence);
    expect(result.generalAliasReview).toBe(aliases);
    expect(getCatalogAliasReviewReadModel).toHaveBeenCalledTimes(1);
    expect(result.error).toBeNull();
    getCatalogPrimaryWorkbenchSurface.mockRejectedValue(new Error("Synthetic unavailable evidence"));
    const failed = await runLoader("https://admin.example/catalog/scopes?evidenceRef=source-observation/obs-1");
    expect(failed.evidenceFailed).toBe(true);
    expect(failed.readModel.rows).toHaveLength(1);
  });
  it("keeps Catalog home general alias review unresolved rows non-actionable on reload", async () => {
    const aliases = buildCatalogAliasReviewReadModel({
      generatedAt: "2026-11-16T00:00:00.000Z",
      filter: aliasFilter,
      candidateRows: ["catalog-item", "reference-record"].map((kind) => ({
        alias_hash: `unresolved_${kind}`,
        target_kind: kind as "catalog-item" | "reference-record",
        target_id: null,
        target_key: "name",
        alias_text: "Sprigatito",
        normalized_alias_text: "sprigatito",
        alias_language_code: "en",
        source_language_code: "ja",
        alias_type: "official-equivalent",
        confidence: "high",
        review_status: "pending",
        provider_key: "tcgdex",
        observation_id: "obs_1",
        source_category: "provider-same-id-localized-endpoint",
        source_profile_key: "pokemon-tcg",
        source_profile_version: "1",
        mapping_fingerprint: "fp",
        evidence: {},
        first_observed_at: "2026-11-16T00:00:00.000Z",
        updated_at: "2026-11-16T00:00:00.000Z",
      })),
      catalogItemAliasRows: [],
      referenceRecordAliasRows: [],
    });
    mockCreateCatalogRequestApiClient.mockReturnValue({
      listCatalogScopeRecords: vi.fn().mockResolvedValue({ items: [], total: 0, count: 0 }),
      getCatalogAliasReviewReadModel: vi.fn().mockResolvedValue(aliases),
    });
    for (let reload = 0; reload < 2; reload += 1) {
      const data = await runLoader("https://admin.example/catalog/scopes");
      expect(data.generalAliasReview?.candidates).toHaveLength(2);
      for (const row of data.generalAliasReview?.candidates ?? []) {
        expect(row.availableActions).toEqual([]);
        expect(row.reviewable).toBe(false);
      }
    }
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("loads the scope record list and forwards product-domain / status / search filters and pagination to the API", async () => {
    const listCatalogScopeRecords = vi.fn().mockResolvedValue({ items: [scopeRow()], total: 1, count: 1 });
    mockCreateCatalogRequestApiClient.mockReturnValue({ listCatalogScopeRecords });

    const routeData = await runLoader(
      "https://admin.example/catalog/scopes?productDomain=pokemon&status=active&search=paldean&page=2",
    );

    expect(routeData.error).toBeNull();
    expect(routeData.readModel.rows).toHaveLength(1);
    expect(routeData.productDomain).toBe("pokemon");

    const query = new URLSearchParams(listCatalogScopeRecords.mock.calls[0]?.[0] ?? "");
    expect(query.get("productDomain")).toBe("pokemon");
    expect(query.get("status")).toBe("active");
    expect(query.get("search")).toBe("paldean");
    expect(query.get("limit")).toBe("50");
    // page 2 (1-based in the URL) → zero-based offset of one page.
    expect(query.get("offset")).toBe("50");
  });

  it("passes the API's promotion readiness, sync freshness and generation time through unchanged", async () => {
    // The verdicts deliberately disagree with lifecycleStatus and updatedAt: the
    // Catalog API derives both row facts, and the loader must not re-derive them.
    const listCatalogScopeRecords = vi.fn().mockResolvedValue({
      generatedAt: "2026-07-14T12:00:00.000Z",
      items: [
        scopeRow({
          scopeRecordId: "a",
          lifecycleStatus: "active",
          promotionReadiness: "archived",
          syncFreshness: "stale",
        }),
        scopeRow({
          scopeRecordId: "b",
          lifecycleStatus: "draft",
          updatedAt: "2020-01-01T00:00:00.000Z",
          promotionReadiness: "live",
          syncFreshness: "fresh",
        }),
      ],
      total: 2,
      count: 2,
    });
    mockCreateCatalogRequestApiClient.mockReturnValue({ listCatalogScopeRecords });

    const routeData = await runLoader("https://admin.example/catalog/scopes");

    expect(
      routeData.readModel.rows.map((row) => [row.scopeRecordId, row.promotionReadiness, row.syncFreshness]),
    ).toEqual([
      ["a", "archived", "stale"],
      ["b", "live", "fresh"],
    ]);
    expect(routeData.readModel.generatedAt).toBe("2026-07-14T12:00:00.000Z");
  });

  it("forwards the language edition to the API as the authoritative filter", async () => {
    const listCatalogScopeRecords = vi.fn().mockResolvedValue({ items: [scopeRow()], total: 1, count: 1 });
    mockCreateCatalogRequestApiClient.mockReturnValue({ listCatalogScopeRecords });

    await runLoader("https://admin.example/catalog/scopes?language=ja");

    const query = new URLSearchParams(listCatalogScopeRecords.mock.calls[0]?.[0] ?? "");
    expect(query.has("language")).toBe(false);
    expect(query.get("languageEdition")).toBe("ja");
  });

  it("forwards global facets and preserves the server total", async () => {
    const listCatalogScopeRecords = vi.fn().mockResolvedValue({
      items: [scopeRow()],
      total: 21,
      count: 1,
      facets: { languageEditions: ["en", "fr", "ja"] },
    });
    mockCreateCatalogRequestApiClient.mockReturnValue({ listCatalogScopeRecords });

    const routeData = await runLoader("https://admin.example/catalog/scopes?language=ja&page=2");

    const query = new URLSearchParams(listCatalogScopeRecords.mock.calls[0]?.[0] ?? "");
    expect(query.toString()).toBe("languageEdition=ja&limit=50&offset=50");
    expect(routeData.readModel.facets.languageEditions).toEqual(["en", "fr", "ja"]);
    expect(routeData.readModel.counts.total).toBe(21);
  });

  it("degrades to an empty list with a blocked error string when the list fetch fails", async () => {
    mockCreateCatalogRequestApiClient.mockReturnValue({
      listCatalogScopeRecords: vi.fn().mockRejectedValue(new CatalogApiError(503, { error: { code: "boom" } })),
    });

    const routeData = await runLoader("https://admin.example/catalog/scopes");

    expect(routeData.readModel.rows).toEqual([]);
    expect(routeData.readModel.counts.total).toBe(0);
    expect(routeData.error).toBeTruthy();
  });

  it("reads the queue and general aliases once without changing scope pagination", async () => {
    const rows = [
      scopeRow(),
      scopeRow({ scopeRecordId: "scope-2", name: "Base Set" }),
      scopeRow({ scopeRecordId: "scope-3", name: "Jungle" }),
    ];
    const listCatalogScopeRecords = vi.fn().mockResolvedValue({ items: rows, total: 103, count: 3 });
    const queue = catalogAttentionQueueReadModelFixture();
    const aliases = buildCatalogAliasReviewReadModel({
      generatedAt: "2026-07-09T12:00:00.000Z",
      filter: aliasFilter,
      candidateRows: [],
      catalogItemAliasRows: [],
      referenceRecordAliasRows: [],
    });
    const getCatalogAttentionQueueReadModel = vi.fn().mockResolvedValue(queue);
    const getCatalogAliasReviewReadModel = vi.fn().mockResolvedValue(aliases);
    const unusedDaily = Object.fromEntries(
      [
        "listSourceObservationIntegrationScopes",
        "listSourceObservationProviderProfiles",
        "getCatalogIntegrationControlPlaneOverview",
        "listSourceObservations",
        "listCatalogMergeCandidates",
        "getSourceObservationProviderProfileAuthoringModel",
        "listSourceObservationIntegrationOptions",
        "getSourceObservationProviderProfileLifecycleImpact",
        "getCatalogSyncScopeState",
      ].map((name) => [
        name,
        vi.fn(() => {
          throw new Error(`Unused daily API read: ${name}`);
        }),
      ]),
    );
    mockCreateCatalogRequestApiClient.mockReturnValue({
      ...unusedDaily,
      listCatalogScopeRecords,
      getCatalogAttentionQueueReadModel,
      getCatalogAliasReviewReadModel,
    });

    const routeData = await runLoader("https://admin.example/catalog/scopes?page=2");

    expect(listCatalogScopeRecords).toHaveBeenCalledOnce();
    expect(getCatalogAttentionQueueReadModel).toHaveBeenCalledOnce();
    expect(getCatalogAliasReviewReadModel).toHaveBeenCalledOnce();
    expect(routeData.readModel.rows).toHaveLength(3);
    expect(routeData.attentionQueue).toEqual({
      status: "ready",
      readModel: queue,
      navigation: { pathname: "/catalog/scopes", search: "page=2" },
    });
    // No attention parameters: the default twenty-per-kind summary.
    expect(getCatalogAttentionQueueReadModel).toHaveBeenCalledWith("");
    expect(routeData.generalAliasReview).toEqual(aliases);
    expect(routeData.generalAliasReviewFailed).toBe(false);
    expect(getCatalogAliasReviewReadModel).toHaveBeenCalledWith("limit=200");
    const query = new URLSearchParams(listCatalogScopeRecords.mock.calls[0]?.[0]);
    expect(query.get("limit")).toBe("50");
    expect(query.get("offset")).toBe("50");
    for (const spy of Object.values(unusedDaily)) expect(spy).not.toHaveBeenCalled();
  });

  it("keeps multiple paginated scopes and valid aliases when the queue transport fails", async () => {
    const rows = [scopeRow(), scopeRow({ scopeRecordId: "scope-2", name: "Base Set" })];
    const listCatalogScopeRecords = vi.fn().mockResolvedValue({ items: rows, total: 102, count: 2 });
    const getCatalogAttentionQueueReadModel = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
    const aliases = buildCatalogAliasReviewReadModel({
      generatedAt: "2026-07-09T12:00:00.000Z",
      filter: aliasFilter,
      candidateRows: [],
      catalogItemAliasRows: [],
      referenceRecordAliasRows: [],
    });
    const getCatalogAliasReviewReadModel = vi.fn().mockResolvedValue(aliases);
    mockCreateCatalogRequestApiClient.mockReturnValue({
      listCatalogScopeRecords,
      getCatalogAttentionQueueReadModel,
      getCatalogAliasReviewReadModel,
    });
    const data = await runLoader("https://admin.example/catalog/scopes?page=2");
    expect(data.error).toBeNull();
    expect(data.readModel.rows).toHaveLength(2);
    expect(data.attentionQueue).toEqual({ status: "unavailable" });
    expect(data.generalAliasReview).toEqual(aliases);
    expect(data.generalAliasReviewFailed).toBe(false);
    expect(listCatalogScopeRecords).toHaveBeenCalledOnce();
    expect(getCatalogAttentionQueueReadModel).toHaveBeenCalledOnce();
    expect(getCatalogAliasReviewReadModel).toHaveBeenCalledOnce();
    const query = new URLSearchParams(listCatalogScopeRecords.mock.calls[0]?.[0]);
    expect(query.get("limit")).toBe("50");
    expect(query.get("offset")).toBe("50");
  });

  it("pages the queue from its own parameters and keeps Scope Record filters and pager out of it", async () => {
    const listCatalogScopeRecords = vi.fn().mockResolvedValue({ items: [scopeRow()], total: 103, count: 1 });
    const window = { kind: "unmapped-scope", offset: 40, limit: 20 } as const;
    const queue = catalogAttentionQueueReadModelFixture([], undefined, {
      window,
      cohorts: { "unmapped-scope": { total: 40 } },
    });
    const getCatalogAttentionQueueReadModel = vi.fn().mockResolvedValue(queue);
    mockCreateCatalogRequestApiClient.mockReturnValue({ listCatalogScopeRecords, getCatalogAttentionQueueReadModel });

    const routeData = await runLoader(
      "https://admin.example/catalog/scopes?productDomain=pokemon&status=active&search=paldean&page=2&attentionKind=unmapped-scope&attentionOffset=40",
    );

    expect(getCatalogAttentionQueueReadModel).toHaveBeenCalledWith("kind=unmapped-scope&offset=40");
    expect(routeData.attentionQueue).toEqual({
      status: "ready",
      readModel: queue,
      navigation: {
        pathname: "/catalog/scopes",
        search: "productDomain=pokemon&status=active&search=paldean&page=2",
      },
    });

    // The Scope Record list keeps its own filters and pager and never sees the queue window.
    const query = new URLSearchParams(listCatalogScopeRecords.mock.calls[0]?.[0] ?? "");
    expect(query.get("productDomain")).toBe("pokemon");
    expect(query.get("status")).toBe("active");
    expect(query.get("search")).toBe("paldean");
    expect(query.get("offset")).toBe("50");
    expect([...query.keys()].some((key) => key.startsWith("attention") || key === "kind")).toBe(false);
  });

  it("falls back to the summary for an unknown attention kind instead of failing the page", async () => {
    const listCatalogScopeRecords = vi.fn().mockResolvedValue({ items: [scopeRow()], total: 1, count: 1 });
    const getCatalogAttentionQueueReadModel = vi.fn().mockResolvedValue(catalogAttentionQueueReadModelFixture());
    mockCreateCatalogRequestApiClient.mockReturnValue({ listCatalogScopeRecords, getCatalogAttentionQueueReadModel });

    const routeData = await runLoader(
      "https://admin.example/catalog/scopes?productDomain=pokemon&attentionKind=everything&attentionOffset=40",
    );

    expect(getCatalogAttentionQueueReadModel).toHaveBeenCalledWith("");
    expect(routeData.attentionQueue).toMatchObject({
      status: "ready",
      navigation: { pathname: "/catalog/scopes", search: "productDomain=pokemon" },
    });
    expect(routeData.readModel.rows).toHaveLength(1);
  });

  it("keeps scopes when the supplementary alias read fails", async () => {
    const listCatalogScopeRecords = vi.fn().mockResolvedValue({ items: [scopeRow()], total: 1, count: 1 });
    mockCreateCatalogRequestApiClient.mockReturnValue({
      listCatalogScopeRecords,
      getCatalogAttentionQueueReadModel: vi.fn().mockResolvedValue({ malformed: true }),
      getCatalogAliasReviewReadModel: vi.fn().mockRejectedValue(new CatalogApiError(503, { error: { code: "boom" } })),
    });

    const routeData = await runLoader("https://admin.example/catalog/scopes");

    expect(routeData.readModel.rows).toHaveLength(1);
    expect(routeData.generalAliasReview).toBeNull();
    expect(routeData.generalAliasReviewFailed).toBe(true);
  });

  it("keeps scopes when the supplementary alias read has a transport failure", async () => {
    const listCatalogScopeRecords = vi.fn().mockResolvedValue({ items: [scopeRow()], total: 1, count: 1 });
    mockCreateCatalogRequestApiClient.mockReturnValue({
      listCatalogScopeRecords,
      getCatalogAttentionQueueReadModel: vi.fn().mockResolvedValue({ malformed: true }),
      getCatalogAliasReviewReadModel: vi.fn().mockRejectedValue(new TypeError("fetch failed")),
    });

    const routeData = await runLoader("https://admin.example/catalog/scopes");

    expect(routeData.readModel.rows).toHaveLength(1);
    expect(routeData.generalAliasReviewFailed).toBe(true);
  });
});
