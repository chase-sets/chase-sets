import { describe, expect, it, vi } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { SourceObservationRouteServices } from "../route";
import { catalogProviderIntegrationProfileVersions } from "../provider-integration-profiles";
import { ProviderAdapterRegistry } from "../provider-adapters/registry";
import { CatalogProviderOptionQueryUnavailableError } from "../providers/provider-option-query-cache";
import { CatalogProviderOptionQueryInvalidRequestError } from "../providers/provider-option-query-resolver";
import { queryProviderIntegrationOptions } from "../providers/provider-option-queries";
import { getActiveCatalogProviderIntegrationProfileVersion } from "../providers/registry";
import { createTcgdexProviderAdapter } from "../providers/tcgdex/adapter";
import {
  buildApp,
  bulkJobFixture,
  context,
  integrationJobFixture,
  jobEvent,
  mutableProfileStore,
  profileVersion,
  readSseData,
  rolloutDenied,
} from "./route-test-harness";
import {
  buildCatalogPrimaryWorkbenchReadModel,
  profileReview,
  sourceObservationScope,
} from "../../ui/primary-workbench-read-model-test-support";
import type { CatalogIntegrationControlPlaneOverview } from "../../ui/contracts";
import type { CatalogProviderIntegrationProfileVersionStore } from "../providers/provider-integration-profile-store";
import { catalogProviderProfileEditableSectionFingerprint } from "../providers/provider-profile-section-fingerprint";
import type { CatalogProviderProfileEditableSectionKey } from "../providers/provider-profile-section-registry";

type RouteControlPlaneOverview = CatalogIntegrationControlPlaneOverview & {
  activeJobs: NonNullable<CatalogIntegrationControlPlaneOverview["activeJobs"]>;
};

describe("source observation routes: integration discovery and profile administration", () => {
  describe.each(["rollback", "deprecate", "retire"] as const)("%s confirmation boundary", (operation) => {
    const providerKey = "tcgdex";
    const version = "synthetic version:1";
    const confirmation = `confirm:provider-profile.${operation}:${providerKey}:${version}`;
    const path = `/source-observations/provider-profiles/${providerKey}/${encodeURIComponent(version)}/${operation}`;

    it.each([
      ["missing body", undefined],
      ["empty body", ""],
      ["missing field", "{}"],
      ["empty field", JSON.stringify({ lifecycleConfirmation: "" })],
      ["null field", JSON.stringify({ lifecycleConfirmation: null })],
      ["number field", JSON.stringify({ lifecycleConfirmation: 1 })],
      ["boolean field", JSON.stringify({ lifecycleConfirmation: true })],
      ["object field", JSON.stringify({ lifecycleConfirmation: {} })],
      ["array field", JSON.stringify({ lifecycleConfirmation: [confirmation] })],
      ["malformed JSON", "{"],
      ["null body", "null"],
      ["array body", JSON.stringify([confirmation])],
      ["string body", JSON.stringify(confirmation)],
      ["number body", "1"],
      ["boolean body", "true"],
      [
        "different operation",
        JSON.stringify({
          lifecycleConfirmation: `confirm:provider-profile.${operation === "rollback" ? "retire" : "rollback"}:${providerKey}:${version}`,
        }),
      ],
      [
        "different provider",
        JSON.stringify({ lifecycleConfirmation: `confirm:provider-profile.${operation}:other-provider:${version}` }),
      ],
      [
        "different version",
        JSON.stringify({ lifecycleConfirmation: `confirm:provider-profile.${operation}:${providerKey}:other-version` }),
      ],
      ["padded confirmation", JSON.stringify({ lifecycleConfirmation: ` ${confirmation} ` })],
    ])("rejects %s without lifecycle mutation", async (_name, body) => {
      const store = mutableProfileStore([
        profileVersion(providerKey, { profileVersion: version, lifecycle: "deprecated", active: false }),
      ]);
      const mutations = [
        "rollbackProfileVersion",
        "deprecateProfileVersion",
        "upsertProfileVersion",
        "activateProfileVersion",
      ] as const;
      const spies = mutations.map((method) => vi.spyOn(store, method));
      const app = buildApp({} as SourceObservationRouteServices, store);
      const before = await store.listProfileVersions();

      const response = await app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: { code: "lifecycle_confirmation_required", message: expect.stringMatching(/\S/) },
      });
      expect(await store.listProfileVersions()).toEqual(before);
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    });

    it("performs the existing transition with exact confirmation and decoded path parameters", async () => {
      const store = mutableProfileStore([
        profileVersion(providerKey, {
          profileVersion: version,
          lifecycle: operation === "deprecate" ? "active" : "deprecated",
          active: operation === "deprecate",
        }),
      ]);
      const app = buildApp({} as SourceObservationRouteServices, store);
      const response = await app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ lifecycleConfirmation: confirmation }),
      });
      const lifecycle = operation === "rollback" ? "active" : operation === "deprecate" ? "deprecated" : "retired";

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        providerKey,
        profileVersion: version,
        lifecycle,
        active: operation === "rollback",
      });
      await expect(store.getProfileVersion(providerKey, version)).resolves.toMatchObject({
        lifecycle,
        active: operation === "rollback",
      });
    });

    it("retains active-job refusal after exact confirmation", async () => {
      const store = mutableProfileStore([
        profileVersion(providerKey, { profileVersion: version, lifecycle: "deprecated", active: false }),
      ]);
      const before = await store.listProfileVersions();
      const listActiveIntegrationJobs = vi.fn(async () => [
        integrationJobFixture({ jobId: "job_synthetic_blocker", status: "running", scope: { provider: providerKey } }),
      ]);
      const app = buildApp({ listActiveIntegrationJobs } as unknown as SourceObservationRouteServices, store);
      const response = await app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ lifecycleConfirmation: confirmation }),
      });
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({ error: { code: "profile_lifecycle_job_conflict" } });
      expect(await store.listProfileVersions()).toEqual(before);
    });
  });

  it("lists integration scopes using provider language and expansion filters", async () => {
    const listIntegrationScopes = vi.fn(async () => [
      {
        provider_key: "tcgdex",
        language_code: "en",
        expansion_id: "base1",
        expansion_name: "Base Set",
        series_id: "base",
        series_name: "Base",
        total_observations: 102,
        observed_observations: 100,
        changed_observations: 0,
        promoted_observations: 2,
        rejected_observations: 0,
        first_observed_at: "2026-05-16T00:00:00.000Z",
        latest_observed_at: "2026-05-16T00:01:00.000Z",
        latest_source_updated_at: null,
      },
    ]);
    const services = {
      listIntegrationScopes,
    } as unknown as SourceObservationRouteServices;
    const app = buildApp(services);

    const response = await app.request("/source-observations/integration-scopes?source=tcgdex&language=en&setId=base1");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      total: 1,
      count: 1,
      items: [
        {
          provider_key: "tcgdex",
          language_code: "en",
          expansion_id: "base1",
          series_name: "Base",
        },
      ],
    });
    expect(listIntegrationScopes).toHaveBeenCalledWith({
      provider: "tcgdex",
      language: "en",
      setId: "base1",
    });
  });

  it("streams TCGdex import job status events", async () => {
    const job = integrationJobFixture({
      jobId: "job_import_base1",
      action: "import",
      scope: { provider: "tcgdex", language: "en", setId: "base1" },
      status: "completed",
      progress: {
        phase: "completed",
        completed: 1,
        total: 1,
        currentName: null,
        status: "imported",
      },
      result: {
        requested: 1,
        imported: 1,
        observed: 2,
        reapplied: 0,
        skipped: 0,
        failed: 0,
        outcomes: [],
      },
    });
    const getIntegrationJob = vi.fn(async () => job);
    const listIntegrationJobEvents = vi.fn(async () => [jobEvent(job)]);
    const services = {
      getIntegrationJob,
      listIntegrationJobEvents,
    } as unknown as SourceObservationRouteServices;
    const app = buildApp(services);

    const response = await app.request("/source-observations/integration-jobs/job_import_base1/events");

    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain("id: 1");
    expect(text).toContain("event: status");
    expect(readSseData(text)).toEqual([job]);
    expect(getIntegrationJob).toHaveBeenCalledWith("job_import_base1", context);
    expect(listIntegrationJobEvents).toHaveBeenCalledWith("job_import_base1", 0);
  });

  it("lists provider-neutral integration options for Catalog import selectors", async () => {
    const listIntegrationOptions = vi.fn(async () => [
      {
        providerKey: "tcgdex",
        queryKind: "expansions",
        value: "me02.5",
        label: "Ascended Heroes",
        description: "Mega Evolution - 217 official cards",
        parentValue: "me",
        imageUrl: null,
        metadata: {
          languageCode: "en",
          expansionId: "me02.5",
        },
      },
    ]);
    const services = {
      listIntegrationOptions,
    } as unknown as SourceObservationRouteServices;
    const app = buildApp(services);

    const response = await app.request(
      "/source-observations/integration-options?provider=tcgdex&kind=expansions&language=en&seriesId=me",
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      items: [
        {
          providerKey: "tcgdex",
          queryKind: "expansions",
          value: "me02.5",
          label: "Ascended Heroes",
        },
      ],
      total: 1,
      count: 1,
    });
    expect(listIntegrationOptions).toHaveBeenCalledWith({
      providerKey: "tcgdex",
      queryKind: "expansions",
      languageCode: "en",
      parentValue: "me",
    });
  });

  it("returns cache and cursor metadata for provider-neutral integration options", async () => {
    const queryIntegrationOptions = vi.fn(async () => ({
      items: [
        {
          providerKey: "tcgdex",
          queryKind: "expansions",
          value: "me02.5",
          label: "Ascended Heroes",
          description: null,
          parentValue: "me",
          imageUrl: null,
          metadata: {},
        },
      ],
      total: 2,
      count: 1,
      page: {
        cursor: "offset:1",
        nextCursor: null,
        limit: 1,
        hasMore: false,
      },
      cache: {
        status: "stale",
        source: "cache",
        cacheKey: "sha256:test",
        fetchedAt: "2026-06-08T09:00:00.000Z",
        expiresAt: "2026-06-08T09:15:00.000Z",
        staleUntil: "2026-06-09T09:00:00.000Z",
        cacheOnly: true,
        forceRefresh: true,
        degraded: true,
        diagnostics: [
          {
            code: "provider-option-query-stale-cache-used",
            severity: "warning",
            message: "provider rate limited",
            retryAfterSeconds: null,
          },
        ],
      },
    }));
    const services = {
      queryIntegrationOptions,
    } as unknown as SourceObservationRouteServices;
    const app = buildApp(services);

    const response = await app.request(
      "/source-observations/integration-options?provider=tcgdex&kind=expansions&language=en&seriesId=me&cursor=offset:1&limit=1&forceRefresh=true&cacheOnly=true",
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      items: [{ value: "me02.5" }],
      total: 2,
      count: 1,
      page: { cursor: "offset:1", limit: 1, hasMore: false },
      cache: { status: "stale", source: "cache", cacheOnly: true, degraded: true },
    });
    expect(queryIntegrationOptions).toHaveBeenCalledWith({
      providerKey: "tcgdex",
      queryKind: "expansions",
      languageCode: "en",
      parentValue: "me",
      cursor: "offset:1",
      limit: 1,
      forceRefresh: true,
      cacheOnly: true,
    });
  });

  describe("TCGdex Korean expansion option queries", () => {
    const path = "/source-observations/integration-options?provider=tcgdex&kind=expansions&language=ko&parentValue=SV";
    const seriesUrl = "https://api.tcgdex.net/v2/ko/series/sv";

    function optionQueryServices(fetch: typeof globalThis.fetch, db: PgQueryable | null = null) {
      const registry = new ProviderAdapterRegistry([
        createTcgdexProviderAdapter({
          fetch,
          loadActiveProfileVersion: async () => {
            const profile = getActiveCatalogProviderIntegrationProfileVersion("tcgdex");
            if (!profile) throw new Error("Missing active TCGdex profile.");
            return profile;
          },
        }),
      ]);
      const recordProviderOptionQuery = vi.fn();
      const services = {
        queryIntegrationOptions: (input) =>
          queryProviderIntegrationOptions(input, db, null, undefined, registry, { recordProviderOptionQuery }),
      } satisfies Pick<SourceObservationRouteServices, "queryIntegrationOptions">;
      return { services: services as SourceObservationRouteServices, recordProviderOptionQuery };
    }

    it.each([503, 502])("returns unavailable for upstream HTTP %i without usable cache", async (status) => {
      const upstreamBody = "synthetic upstream failure body";
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(upstreamBody, { status }));
      const { services, recordProviderOptionQuery } = optionQueryServices(fetch);
      const response = await buildApp(services).request(path);

      expect(fetch).toHaveBeenCalledExactlyOnceWith(seriesUrl, undefined);
      expect(response.status).toBe(503);
      const body = await response.text();
      expect(JSON.parse(body)).toMatchObject({ error: { code: "catalog_provider_option_query_unavailable" } });
      expect(body).not.toContain("api.tcgdex.net");
      expect(body).not.toContain(upstreamBody);
      expect(recordProviderOptionQuery).toHaveBeenCalledWith(
        expect.objectContaining({ providerKey: "tcgdex", queryKind: "expansions", result: "failure" }),
      );
    });

    it("returns a live page for valid upstream series detail", async () => {
      const fetch = vi.fn<typeof globalThis.fetch>(async (url) => {
        if (url === seriesUrl) {
          return Response.json({
            id: "sv",
            name: "Fixture series",
            sets: [{ id: "fixture-set", name: "Fixture set" }],
          });
        }
        expect(url).toBe("https://api.tcgdex.net/v2/en/sets/fixture-set");
        return new Response(null, { status: 404 });
      });
      const { services } = optionQueryServices(fetch);
      const response = await buildApp(services).request(path);

      expect(fetch).toHaveBeenCalledWith(seriesUrl, undefined);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        items: [{ value: "fixture-set", label: "Fixture set", parentValue: "sv" }],
        total: 1,
        count: 1,
        cache: { status: "miss", source: "live", degraded: false },
      });
    });

    it("returns a degraded stale page after an upstream 5xx", async () => {
      const now = Date.now();
      const query = vi.fn<PgQueryable["query"]>().mockResolvedValueOnce({
        rows: [
          {
            cache_key: "sha256:fixture",
            fetched_at: new Date(now - 60 * 60_000),
            expires_at: new Date(now - 45 * 60_000),
            stale_until: new Date(now + 23 * 60 * 60_000),
            items_json: [
              {
                providerKey: "tcgdex",
                queryKind: "expansions",
                value: "cached-set",
                label: "Cached set",
                description: null,
                parentValue: "sv",
                imageUrl: null,
                metadata: {},
              },
            ],
          },
        ],
      });
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 503 }));
      const { services } = optionQueryServices(fetch, { query });
      const response = await buildApp(services).request(path);

      expect(fetch).toHaveBeenCalledExactlyOnceWith(seriesUrl, undefined);
      expect(query).toHaveBeenCalledTimes(1);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        items: [{ value: "cached-set" }],
        total: 1,
        count: 1,
        cache: {
          status: "stale",
          source: "cache",
          degraded: true,
          diagnostics: [{ code: "provider-option-query-stale-cache-used" }],
        },
      });
    });

    it.each([
      ["an upstream 404", 404],
      ["an unrelated exception mentioning 503", new Error("Fixture transport exception mentioning HTTP 503.")],
    ] as const)("leaves %s unclassified", async (_label, failure) => {
      const fetch = vi.fn<typeof globalThis.fetch>();
      if (typeof failure === "number") {
        fetch.mockResolvedValue(new Response(null, { status: failure }));
      } else {
        fetch.mockRejectedValue(failure);
      }
      const { services } = optionQueryServices(fetch);
      const response = await buildApp(services).request(path);

      expect(fetch).toHaveBeenCalledExactlyOnceWith(seriesUrl, undefined);
      expect(response.status).toBe(500);
      await expect(response.text()).resolves.toBe("Internal Server Error");
    });

    it("denies a request without catalog.view before calling the provider", async () => {
      const fetch = vi.fn<typeof globalThis.fetch>();
      const { services } = optionQueryServices(fetch);
      const response = await buildApp(services, undefined, { permissions: [] }).request(path);

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toMatchObject({ error: { code: "authorization_forbidden" } });
      expect(fetch).not.toHaveBeenCalled();
    });
  });

  it("forwards profile and ingestion unit selectors for provider option queries", async () => {
    const queryIntegrationOptions = vi.fn(async () => ({
      items: [],
      total: 0,
      count: 0,
      page: {
        cursor: null,
        nextCursor: null,
        limit: 25,
        hasMore: false,
      },
      cache: {
        status: "fresh",
        source: "cache",
        cacheKey: "sha256:empty",
        fetchedAt: "2026-06-19T00:00:00.000Z",
        expiresAt: "2026-06-19T00:15:00.000Z",
        staleUntil: "2026-06-20T00:00:00.000Z",
        cacheOnly: true,
        forceRefresh: false,
        degraded: false,
        diagnostics: [],
      },
    }));
    const services = {
      queryIntegrationOptions,
    } as unknown as SourceObservationRouteServices;
    const app = buildApp(services);

    const response = await app.request(
      "/source-observations/integration-options?provider=tcgplayer&kind=set-names&profileKey=mtg-sealed-product-sku&ingestionUnitKey=tcgplayer:mtg:sealed-product:source-observation-import&parentValue=1&cacheOnly=true",
    );

    expect(response.status).toBe(200);
    expect(queryIntegrationOptions).toHaveBeenCalledWith({
      providerKey: "tcgplayer",
      profileKey: "mtg-sealed-product-sku",
      ingestionUnitKey: "tcgplayer:mtg:sealed-product:source-observation-import",
      queryKind: "set-names",
      languageCode: undefined,
      parentValue: "1",
      cursor: undefined,
      limit: null,
      forceRefresh: false,
      cacheOnly: true,
    });
  });

  it("returns a client error when provider option queries require a missing parent value", async () => {
    const queryIntegrationOptions = vi.fn(async () => {
      throw new CatalogProviderOptionQueryInvalidRequestError(
        "catalog_provider_option_query_parent_required",
        "TCGplayer set-name option queries require a productLineId/categoryId parent value.",
      );
    });
    const services = {
      queryIntegrationOptions,
    } as unknown as SourceObservationRouteServices;
    const app = buildApp(services);

    const response = await app.request(
      "/source-observations/integration-options?provider=tcgplayer&kind=set-names&profileKey=yugioh-single-card-product-sku&ingestionUnitKey=tcgplayer:yugioh:single-card:source-observation-import&cacheOnly=true",
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: "catalog_provider_option_query_parent_required",
        message: "TCGplayer set-name option queries require a productLineId/categoryId parent value.",
      },
    });
    expect(queryIntegrationOptions).toHaveBeenCalledWith({
      providerKey: "tcgplayer",
      profileKey: "yugioh-single-card-product-sku",
      ingestionUnitKey: "tcgplayer:yugioh:single-card:source-observation-import",
      queryKind: "set-names",
      languageCode: undefined,
      parentValue: undefined,
      cursor: undefined,
      limit: null,
      forceRefresh: false,
      cacheOnly: true,
    });
  });

  it("returns unavailable when cache-only provider option queries have no cached page", async () => {
    const services = {
      queryIntegrationOptions: vi.fn(async () => {
        throw new CatalogProviderOptionQueryUnavailableError(
          "Provider option query cache is empty for cache-only mode.",
        );
      }),
    } as unknown as SourceObservationRouteServices;
    const app = buildApp(services);

    const response = await app.request("/source-observations/integration-options?provider=tcgdex&kind=series");

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: "catalog_provider_option_query_unavailable",
        message: "Provider option query cache is empty for cache-only mode.",
      },
    });
  });

  it("returns Catalog integration control-plane readiness grouped by ingestion unit", async () => {
    const getCatalogIntegrationControlPlaneReadiness = vi.fn(async () => ({
      generatedAt: "2026-06-05T00:00:00.000Z",
      providerUsage: [],
      units: [
        {
          unitKey: "reference-cards:pokemon:single-card:source-observation-proof",
          providerKey: "reference-cards",
          displayName: "Reference Pokemon single-card Source Observation proof",
          productDomain: "pokemon",
          productForm: "single-card",
          ingestionPurpose: "source-observation-proof",
          profileVersion: "reference-proof-2026.06.05",
          semanticReadiness: "ready",
          credentialReadiness: "not-required",
          credentialReadinessState: "not-required",
          credentialDiagnosticCode: null,
          transportReadiness: "ready",
          fixtureValidationStatus: "ready",
          dryRunStatus: "completed",
          observationFacts: 1,
          diagnosticCounts: { info: 1, warning: 0, error: 0 },
          latestDiagnosticText:
            "Reference provider uses fixture-backed payloads and does not require live provider transport.",
          dryRunEvidence: [
            {
              externalKey: "pokemon:abra-43",
              sourceUrl: "fixture://reference-cards/pokemon/abra-43.json",
              sourceHash: "sha256:reference-cards-abra-43",
              normalizedFacts: {
                name: "Abra",
                cardNumber: "43",
                expansionName: "Reference Proof",
                rarity: "Common",
              },
            },
          ],
        },
      ],
    }));
    const services = {
      getCatalogIntegrationControlPlaneReadiness,
    } as unknown as SourceObservationRouteServices;
    const app = buildApp(services);

    const response = await app.request("/source-observations/integration-control-plane/readiness");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      units: [
        {
          unitKey: "reference-cards:pokemon:single-card:source-observation-proof",
          semanticReadiness: "ready",
          credentialReadiness: "not-required",
          dryRunStatus: "completed",
          dryRunEvidence: [expect.objectContaining({ externalKey: "pokemon:abra-43" })],
        },
      ],
    });
    expect(getCatalogIntegrationControlPlaneReadiness).toHaveBeenCalledOnce();
  });

  it("returns the Admin Control Plane overview with adapter readiness and lifecycle audit entries", async () => {
    const getCatalogIntegrationControlPlaneReadiness = vi.fn(async () => ({
      generatedAt: "2026-06-05T00:00:00.000Z",
      providerUsage: [],
      units: [
        {
          unitKey: "tcgdex:pokemon:single-card:source-observation-import",
          providerKey: "tcgdex",
          displayName: "TCGdex Pokemon single-card Source Observation import",
          productDomain: "pokemon",
          productForm: "single-card",
          ingestionPurpose: "source-observation-import",
          profileVersion: "2026.06.04",
          semanticReadiness: "ready",
          credentialReadiness: "not-required",
          credentialReadinessState: "not-required",
          credentialRequirement: "not-required",
          credentialDiagnosticCode: null,
          transportReadiness: "ready",
          fixtureValidationStatus: "ready",
          dryRunStatus: "completed",
          observationFacts: 1,
          diagnosticCounts: { info: 1, warning: 0, error: 0 },
          diagnostics: [
            {
              code: "tcgdex-payload-fetch-ready",
              severity: "info",
              message: "TCGdex payload acquisition is ready.",
              unitKey: "tcgdex:pokemon:single-card:source-observation-import",
              retryAfterSeconds: null,
              source: "provider-adapter",
            },
          ],
          latestDiagnosticText: "TCGdex payload acquisition is ready.",
          dryRunEvidence: [],
        },
      ],
    }));
    const listRecentIntegrationJobs = vi.fn(async () => [
      integrationJobFixture({
        jobId: "job_import_base",
        action: "import",
        scope: { provider: "tcgdex", language: "en", setId: "base1" },
        profileSnapshot: {
          providerKey: "tcgdex",
          profileKey: "pokemon-tcg",
          profileVersion: "2026.06.04",
          lifecycle: "active",
          connectorKind: "tcgdex-json",
          connectorSourceVersion: null,
          sourceMappingFingerprint: "fingerprint",
        },
        status: "completed",
        operatorStatus: "completed",
        progress: {
          phase: "completed",
          completed: 2,
          total: 2,
          currentName: null,
          status: "imported",
        },
        result: {
          requested: 2,
          imported: 1,
          observed: 102,
          reapplied: 0,
          skipped: 0,
          failed: 1,
          outcomes: [
            {
              providerKey: "tcgdex",
              languageCode: "en",
              expansionId: "base1",
              status: "imported",
              observed: 102,
              reapplied: 0,
              reason: null,
            },
            {
              providerKey: "tcgdex",
              languageCode: "en",
              expansionId: "jungle",
              status: "failed",
              observed: 0,
              reapplied: 0,
              reason: "Provider timeout while fetching expansion.",
            },
          ],
        },
        startedAt: "2026-06-05T00:01:00.000Z",
        completedAt: "2026-06-05T00:01:05.000Z",
      }),
    ]);
    const services = {
      getCatalogIntegrationControlPlaneReadiness,
      listRecentIntegrationJobs,
      getProviderSendWindow: vi.fn(async () => ({
        state: "unavailable" as const,
        refusal: "authority-unavailable" as const,
      })),
    } as unknown as SourceObservationRouteServices;
    const store = mutableProfileStore([
      profileVersion("tcgdex", {
        profileVersion: "2026.06.04",
        lifecycle: "active",
        active: true,
        authoringAudit: {
          createdAt: "2026-06-05T00:00:00.000Z",
          createdByUserId: "usr_test",
          createdForAccountId: "acc_test",
        },
      }),
    ]);
    const app = buildApp(services, store);

    const response = await app.request("/source-observations/integration-control-plane/overview");

    const beforeReadiness = getCatalogIntegrationControlPlaneReadiness.mock.calls.length;
    const quotaReadout = await app.request(
      "/source-observations/integration-control-plane/overview?provider-send-window=true",
    );
    expect(quotaReadout.status).toBe(503);
    await expect(quotaReadout.json()).resolves.toEqual({
      providerSendWindow: { state: "unavailable", refusal: "authority-unavailable" },
    });
    expect(getCatalogIntegrationControlPlaneReadiness).toHaveBeenCalledTimes(beforeReadiness);

    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json).toMatchObject({
      readiness: {
        units: [
          {
            unitKey: "tcgdex:pokemon:single-card:source-observation-import",
            semanticReadiness: "ready",
          },
        ],
      },
      unitActivity: {
        units: [
          {
            unitKey: "tcgdex:pokemon:single-card:source-observation-import",
            recentJobs: [
              {
                jobId: "job_import_base",
                action: "import",
                operatorStatus: "completed",
                completed: 2,
                total: 2,
                result: {
                  requested: 2,
                  imported: 1,
                  observed: 102,
                  reapplied: 0,
                  skipped: 0,
                  failed: 1,
                  outcomeCount: 2,
                },
              },
            ],
          },
        ],
      },
      providerReadiness: {
        providers: [
          {
            providerKey: "tcgdex",
            readiness: "ready",
            payloadAcquisition: {
              status: "ready",
              diagnosticCodes: ["tcgdex-payload-fetch-ready"],
            },
          },
        ],
      },
      auditLifecycle: {
        projectionStatus: "partial",
        entries: expect.arrayContaining([
          expect.objectContaining({
            eventName: "profile-created",
            unitKey: "tcgdex:pokemon:single-card:source-observation-import",
            profileVersion: "2026.06.04",
          }),
          expect.objectContaining({
            eventName: "import-job-started",
            relatedJobId: "job_import_base",
          }),
        ]),
      },
    });
    expect(json.unitActivity.units[0].recentJobs[0].result).not.toHaveProperty("outcomes");
    expect(listRecentIntegrationJobs).toHaveBeenCalledWith({ context });
  });

  it("marks the legacy active-job fallback incomplete and blocks Admin import", async () => {
    const getCatalogIntegrationControlPlaneReadiness = vi.fn(async () => ({
      generatedAt: "2026-06-05T00:00:00.000Z",
      providerUsage: [],
      rolloutControls: {
        generatedAt: "2026-06-05T00:00:00.000Z",
        controls: [],
      },
      units: [],
    }));
    const listRecentIntegrationJobs = vi.fn(async () => []);
    const listActiveIntegrationJobs = vi.fn(async () => []);
    const app = buildApp({
      getCatalogIntegrationControlPlaneReadiness,
      listRecentIntegrationJobs,
      listActiveIntegrationJobs,
    } as unknown as SourceObservationRouteServices);

    const response = await app.request("/source-observations/integration-control-plane/overview");

    expect(response.status).toBe(200);
    const overview = (await response.json()) as RouteControlPlaneOverview;
    expect(overview.activeJobs.completeness).toBe("incomplete");

    const readModel = buildCatalogPrimaryWorkbenchReadModel({
      requestUrl: "https://admin.example/catalog/integrations?providerKey=tcgdex",
      scopes: { items: [sourceObservationScope()], total: 1, count: 1 },
      profileReviews: { items: [profileReview({ active: true, lifecycle: "active" })], total: 1, count: 1 },
      controlPlaneOverview: overview,
      canManageCatalog: true,
    });
    expect(readModel.actions.find((action) => action.key === "scope.import")).toMatchObject({
      state: "blocked",
      blockers: expect.arrayContaining(["read-model-unavailable"]),
    });
    expect(listActiveIntegrationJobs).toHaveBeenCalledWith({ context });
  });

  it("keeps active TCGplayer jobs scoped to their selected profile unit", async () => {
    const mtgUnit = "tcgplayer:mtg:single-card:source-observation-import";
    const yugiohUnit = "tcgplayer:yugioh:single-card:source-observation-import";
    const getCatalogIntegrationControlPlaneReadiness = vi.fn(async () => ({
      generatedAt: "2026-06-22T05:00:00.000Z",
      providerUsage: [],
      units: [
        {
          unitKey: mtgUnit,
          providerKey: "tcgplayer",
          displayName: "TCGplayer Magic Single Cards",
          productDomain: "mtg",
          productForm: "single-card",
          ingestionPurpose: "source-observation-import",
          profileVersion: "2026.06.19",
          semanticReadiness: "ready",
          credentialReadiness: "ready",
          credentialReadinessState: "configured",
          credentialRequirement: "required",
          credentialDiagnosticCode: null,
          transportReadiness: "ready",
          fixtureValidationStatus: "ready",
          dryRunStatus: "completed",
          observationFacts: 1,
          diagnosticCounts: { info: 0, warning: 0, error: 0 },
          diagnostics: [],
          latestDiagnosticText: null,
          dryRunEvidence: [],
        },
        {
          unitKey: yugiohUnit,
          providerKey: "tcgplayer",
          displayName: "TCGplayer Yu-Gi-Oh Single Cards",
          productDomain: "yugioh",
          productForm: "single-card",
          ingestionPurpose: "source-observation-import",
          profileVersion: "2026.06.20",
          semanticReadiness: "ready",
          credentialReadiness: "ready",
          credentialReadinessState: "configured",
          credentialRequirement: "required",
          credentialDiagnosticCode: null,
          transportReadiness: "ready",
          fixtureValidationStatus: "ready",
          dryRunStatus: "completed",
          observationFacts: 1,
          diagnosticCounts: { info: 0, warning: 0, error: 0 },
          diagnostics: [],
          latestDiagnosticText: null,
          dryRunEvidence: [],
        },
      ],
    }));
    const listRecentIntegrationJobs = vi.fn(async () => [
      integrationJobFixture({
        jobId: "job_running_mtg_scope",
        action: "import",
        scope: {
          provider: "tcgplayer",
          profileKey: "mtg-single-card-product-sku",
          ingestionUnitKey: mtgUnit,
          language: "en",
          productLineId: "1",
        },
        profileSnapshot: {
          providerKey: "tcgplayer",
          profileKey: "mtg-single-card-product-sku",
          profileVersion: "2026.06.19",
          ingestionUnitKey: mtgUnit,
          lifecycle: "active",
          connectorKind: "tcgplayer-automation-client",
          connectorSourceVersion: null,
          sourceMappingFingerprint: "fingerprint",
        },
        operatorStatus: "running",
        progress: { phase: "processing", completed: 331, total: 450 },
        startedAt: "2026-06-22T05:23:46.301Z",
      }),
    ]);
    const services = {
      getCatalogIntegrationControlPlaneReadiness,
      listRecentIntegrationJobs,
    } as unknown as SourceObservationRouteServices;
    const app = buildApp(services);

    const response = await app.request("/source-observations/integration-control-plane/overview");

    expect(response.status).toBe(200);
    const json = await response.json();
    const mtgActivity = json.unitActivity.units.find((unit: { unitKey: string }) => unit.unitKey === mtgUnit);
    const yugiohActivity = json.unitActivity.units.find((unit: { unitKey: string }) => unit.unitKey === yugiohUnit);
    expect(mtgActivity?.recentJobs).toMatchObject([
      {
        jobId: "job_running_mtg_scope",
        unitKey: mtgUnit,
        providerKey: "tcgplayer",
        profileVersion: "2026.06.19",
      },
    ]);
    expect(yugiohActivity?.recentJobs).toEqual([]);
    expect(
      json.auditLifecycle.entries.find(
        (entry: { relatedJobId: string }) => entry.relatedJobId === "job_running_mtg_scope",
      ),
    ).toMatchObject({
      unitKey: mtgUnit,
      providerKey: "tcgplayer",
      profileVersion: "2026.06.19",
    });
  });

  it("trims the audit-lifecycle projection from the daily-audience overview while keeping the daily slices", async () => {
    const getCatalogIntegrationControlPlaneReadiness = vi.fn(async () => ({
      generatedAt: "2026-06-05T00:00:00.000Z",
      providerUsage: [],
      units: [
        {
          unitKey: "tcgdex:pokemon:single-card:source-observation-import",
          providerKey: "tcgdex",
          displayName: "TCGdex Pokemon single-card Source Observation import",
          productDomain: "pokemon",
          productForm: "single-card",
          ingestionPurpose: "source-observation-import",
          profileVersion: "2026.06.04",
          semanticReadiness: "ready",
          credentialReadiness: "not-required",
          credentialReadinessState: "not-required",
          credentialRequirement: "not-required",
          credentialDiagnosticCode: null,
          transportReadiness: "ready",
          fixtureValidationStatus: "ready",
          dryRunStatus: "completed",
          observationFacts: 1,
          diagnosticCounts: { info: 0, warning: 0, error: 0 },
          diagnostics: [],
          latestDiagnosticText: null,
          dryRunEvidence: [],
        },
      ],
    }));
    const listRecentIntegrationJobs = vi.fn(async () => [
      integrationJobFixture({
        jobId: "job_import_base",
        action: "import",
        scope: { provider: "tcgdex", language: "en", setId: "base1" },
        profileSnapshot: {
          providerKey: "tcgdex",
          profileKey: "pokemon-tcg",
          profileVersion: "2026.06.04",
          lifecycle: "active",
          connectorKind: "tcgdex-json",
          connectorSourceVersion: null,
          sourceMappingFingerprint: "fingerprint",
        },
        operatorStatus: "running",
        progress: { phase: "processing", completed: 1, total: 2 },
        startedAt: "2026-06-05T00:01:00.000Z",
      }),
    ]);
    const services = {
      getCatalogIntegrationControlPlaneReadiness,
      listRecentIntegrationJobs,
    } as unknown as SourceObservationRouteServices;
    const store = mutableProfileStore([
      profileVersion("tcgdex", {
        profileVersion: "2026.06.04",
        lifecycle: "active",
        active: true,
        authoringAudit: {
          createdAt: "2026-06-05T00:00:00.000Z",
          createdByUserId: "usr_test",
          createdForAccountId: "acc_test",
        },
      }),
    ]);
    const app = buildApp(services, store);

    const response = await app.request("/source-observations/integration-control-plane/overview?audience=daily");

    expect(response.status).toBe(200);
    const json = await response.json();
    // The daily surface still receives the slices it renders: the metric/blocker
    // strip (readiness), the import-jobs activity strip (unitActivity), and the
    // provider-scope selector (providerReadiness).
    expect(json.readiness.units).toHaveLength(1);
    expect(json.unitActivity.units[0].recentJobs).toHaveLength(1);
    expect(json.providerReadiness.providers[0].providerKey).toBe("tcgdex");
    // The audit-lifecycle projection it never renders collapses to its trimmed
    // "unavailable" sentinel — no entries assembled or serialized.
    expect(json.auditLifecycle.projectionStatus).toBe("unavailable");
    expect(json.auditLifecycle.entries).toEqual([]);
  });

  it("clones provider profile versions through the admin API", async () => {
    const services = {} as SourceObservationRouteServices;
    const store = mutableProfileStore();
    const app = buildApp(services, store);

    const response = await app.request("/source-observations/provider-profiles/tcgdex/2026.06.03/clone", {
      method: "POST",
      body: JSON.stringify({ targetProfileVersion: "2026.06.04" }),
      headers: { "content-type": "application/json" },
    });

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toMatchObject({
      providerKey: "tcgdex",
      profileVersion: "2026.06.04",
      lifecycle: "draft",
      active: false,
      authoringAudit: {
        createdByUserId: "usr_test",
        createdForAccountId: "acc_test",
      },
    });
    await expect(store.getProfileVersion("tcgdex", "2026.06.04")).resolves.toMatchObject({
      executableMappingContract: {
        profileVersion: "2026.06.04",
        lifecycle: "draft",
      },
    });
  });

  it("updates a provider profile section from the operator's fields", async () => {
    const services = {} as SourceObservationRouteServices;
    const store = mutableProfileStore([
      ...catalogProviderIntegrationProfileVersions,
      profileVersion("tcgdex", {
        profileVersion: "2026.06.04",
        lifecycle: "draft",
        active: false,
      }),
    ]);
    const app = buildApp(services, store);

    const response = await app.request("/source-observations/provider-profiles/tcgdex/2026.06.04/sections/basics", {
      method: "PATCH",
      body: JSON.stringify({
        fields: {
          displayName: " TCGdex Admin Candidate ",
          lifecycle: "test",
          languageOptions: "en, fr",
        },
      }),
      headers: { "content-type": "application/json", "if-match": await sectionIfMatch(store, "2026.06.04", "basics") },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      displayName: "TCGdex Admin Candidate",
      lifecycle: "test",
      languageOptions: ["en", "fr"],
      authoringAudit: {
        updatedByUserId: "usr_test",
        updatedForAccountId: "acc_test",
      },
    });
  });

  it("records migration evidence with Catalog's time, author and fingerprints, not the client's", async () => {
    const store = mutableProfileStore([
      ...catalogProviderIntegrationProfileVersions,
      profileVersion("tcgdex", { profileVersion: "2026.06.04", lifecycle: "draft", active: false }),
    ]);
    const app = buildApp({} as SourceObservationRouteServices, store);
    const before = Date.now();

    const response = await app.request(
      "/source-observations/provider-profiles/tcgdex/2026.06.04/sections/migration-evidence",
      {
        method: "PATCH",
        body: JSON.stringify({
          fields: { migrationEvidenceText: "  Replayed the changed fixtures.  ", migrationFixtureRunId: " run_1 " },
        }),
        headers: {
          "content-type": "application/json",
          "if-match": await sectionIfMatch(store, "2026.06.04", "migration-evidence"),
        },
      },
    );

    expect(response.status).toBe(200);
    const saved = await store.getProfileVersion("tcgdex", "2026.06.04");
    const evidence = saved?.migrationEvidence;
    expect(evidence).toMatchObject({
      evidenceText: "Replayed the changed fixtures.",
      fixtureRunId: "run_1",
      recordedByUserId: "usr_test",
      recordedForAccountId: "acc_test",
    });
    expect(Date.parse(evidence?.recordedAt ?? "")).toBeGreaterThanOrEqual(before);
    expect(evidence?.mappingFingerprintAfter).toMatch(/\S/);
  });

  it.each([
    ["migration-evidence", { migrationRecordedAt: "1970-01-01T00:00:00.000Z" }, "has no field 'migrationRecordedAt'"],
    ["fixtures", { liveProviderCallsAllowed: "true" }, "fields.liveProviderCallsAllowed must remain false."],
    ["promotion-plan", { promotionRequiresReview: "false" }, "fields.promotionRequiresReview must remain true."],
    ["basics", { capabilities: ["source-observation-import"] }, "fields.capabilities must be a string."],
  ] as const)("refuses a %s edit that sets what Catalog owns, and writes nothing", async (section, fields, message) => {
    const store = mutableProfileStore([
      ...catalogProviderIntegrationProfileVersions,
      profileVersion("tcgdex", { profileVersion: "2026.06.04", lifecycle: "draft", active: false }),
    ]);
    const upsert = vi.spyOn(store, "upsertProfileVersion");
    const app = buildApp({} as SourceObservationRouteServices, store);

    const response = await app.request(`/source-observations/provider-profiles/tcgdex/2026.06.04/sections/${section}`, {
      method: "PATCH",
      body: JSON.stringify({ fields }),
      headers: {
        "content-type": "application/json",
        "if-match": await sectionIfMatch(store, "2026.06.04", section),
      },
    });

    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("invalid_profile_section_command");
    expect(body.error.message).toContain(message);
    expect(upsert).not.toHaveBeenCalled();
  });

  it("refuses migration evidence with a blank text", async () => {
    const store = mutableProfileStore([
      ...catalogProviderIntegrationProfileVersions,
      profileVersion("tcgdex", { profileVersion: "2026.06.04", lifecycle: "draft", active: false }),
    ]);
    const app = buildApp({} as SourceObservationRouteServices, store);

    const response = await app.request(
      "/source-observations/provider-profiles/tcgdex/2026.06.04/sections/migration-evidence",
      {
        method: "PATCH",
        body: JSON.stringify({ fields: { migrationEvidenceText: "  " } }),
        headers: {
          "content-type": "application/json",
          "if-match": await sectionIfMatch(store, "2026.06.04", "migration-evidence"),
        },
      },
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: "invalid_profile_section_command",
        message: "migrationEvidence.evidenceText must be a non-empty string.",
      },
    });
    expect((await store.getProfileVersion("tcgdex", "2026.06.04"))?.migrationEvidence ?? null).toBeNull();
  });

  it("returns a typed provider profile authoring model through the admin API", async () => {
    const getSelectedOptionAuthoringSchema = vi.fn(async () => ({
      dimensions: [
        {
          dimensionId: "dim_condition",
          dimensionKey: "condition",
          dimensionName: "Condition",
          status: "active",
          options: [
            {
              optionId: "opt_near_mint",
              optionKey: "near-mint",
              optionLabel: "Near Mint",
              status: "active",
            },
          ],
        },
      ],
    }));
    const getPromotionTargetAuthoringSchema = vi.fn(async () => ({
      blueprints: [{ id: "bp_pokemon", key: "pokemon-card-single", name: "Pokemon Card", status: "active" }],
      categories: [{ id: "cat_singles", key: "trading-card-singles", name: "Singles", status: "active" }],
      fields: [{ id: "fld_name", key: "card-name", name: "Card Name", status: "active" }],
    }));
    const services = {
      getSelectedOptionAuthoringSchema,
      getPromotionTargetAuthoringSchema,
    } as unknown as SourceObservationRouteServices;
    const store = mutableProfileStore([
      ...catalogProviderIntegrationProfileVersions,
      profileVersion("tcgdex", {
        profileVersion: "2026.06.04",
        lifecycle: "draft",
        active: false,
      }),
    ]);
    const app = buildApp(services, store);

    const response = await app.request("/source-observations/provider-profiles/tcgdex/2026.06.04/authoring");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      review: {
        providerKey: "tcgdex",
        profileVersion: "2026.06.04",
      },
      editableSections: expect.arrayContaining([
        expect.objectContaining({
          section: "provider-options",
          rawJsonBacked: false,
        }),
      ]),
      dryRunInputTemplate: {
        defaultFlow: "normal",
      },
      activationReadiness: {
        status: "blocked",
      },
      selectedOptionSchema: {
        dimensions: [
          expect.objectContaining({
            dimensionKey: "condition",
            options: [expect.objectContaining({ optionKey: "near-mint" })],
          }),
        ],
      },
      promotionTargetSchema: {
        blueprints: [expect.objectContaining({ key: "pokemon-card-single" })],
        categories: [expect.objectContaining({ key: "trading-card-singles" })],
        fields: [expect.objectContaining({ key: "card-name" })],
      },
    });
    expect(getSelectedOptionAuthoringSchema).toHaveBeenCalledOnce();
    expect(getPromotionTargetAuthoringSchema).toHaveBeenCalledOnce();
  });

  it("answers the authoring-model fetch with 404 when the profile version does not resolve", async () => {
    // A deep-link can carry a stale/unknown profileVersion. The endpoint must
    // signal not-found distinctly (404) rather than a server error (500) so the
    // admin loader can recover into the absent-authoring-model state.
    const services = {
      getSelectedOptionAuthoringSchema: vi.fn(async () => ({ dimensions: [] })),
      getPromotionTargetAuthoringSchema: vi.fn(async () => ({ blueprints: [], categories: [], fields: [] })),
    } as unknown as SourceObservationRouteServices;
    const store = mutableProfileStore([...catalogProviderIntegrationProfileVersions]);
    const app = buildApp(services, store);

    const response = await app.request("/source-observations/provider-profiles/tcgdex/2099.01.01-unknown/authoring");

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "profile_version_not_found" },
    });
  });

  it("enriches provider profile dry-runs with duplicate-prevention candidate previews", async () => {
    const previewDuplicatePreventionCandidates = vi.fn(async () => ({
      status: "blocked" as const,
      ruleKey: "deterministic-card",
      candidateCount: 2,
      candidateCatalogItemIds: ["cat_existing_1", "cat_existing_2"],
      diagnosticText: "Duplicate-prevention rule produced multiple reusable candidates.",
      evidenceSummary: {
        ruleKey: "deterministic-card",
        matchKind: "deterministic-pokemon-card-field-match",
        evidenceText: "deterministic Pokemon card field identity",
        candidateCatalogItemIds: ["cat_existing_1", "cat_existing_2"],
      },
      evidenceSummaries: [],
    }));
    const services = { previewDuplicatePreventionCandidates } as unknown as SourceObservationRouteServices;
    const store = mutableProfileStore([
      ...catalogProviderIntegrationProfileVersions,
      profileVersion("tcgdex", {
        profileVersion: "2026.06.04",
        lifecycle: "draft",
        active: false,
      }),
    ]);
    const app = buildApp(services, store);

    const response = await app.request("/source-observations/provider-profiles/tcgdex/2026.06.04/dry-run", {
      method: "POST",
      body: JSON.stringify({ payload: { id: "fixture_1" } }),
      headers: { "content-type": "application/json" },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      duplicatePreventionCandidatePreview: {
        status: "blocked",
        ruleKey: "deterministic-card",
        candidateCount: 2,
        candidateCatalogItemIds: ["cat_existing_1", "cat_existing_2"],
      },
    });
    expect(previewDuplicatePreventionCandidates).toHaveBeenCalledWith({
      providerKey: "tcgdex",
      profileVersion: "2026.06.04",
      payload: { id: "fixture_1" },
      observedAt: "1970-01-01T00:00:00.000Z",
    });
  });

  it("returns structured bad requests for invalid profile section commands", async () => {
    const services = {} as SourceObservationRouteServices;
    const store = mutableProfileStore([
      profileVersion("tcgdex", {
        profileVersion: "2026.06.04",
        lifecycle: "draft",
        active: false,
      }),
    ]);
    const app = buildApp(services, store);

    const response = await app.request("/source-observations/provider-profiles/tcgdex/2026.06.04/sections/fixtures", {
      method: "PATCH",
      body: JSON.stringify({
        fields: {
          fixtureRoot: "bounded-contexts/catalog/fixtures/source-observations/tcgdex",
          coveredFlows: "normal",
          liveProviderCallsAllowed: "true",
        },
      }),
      headers: {
        "content-type": "application/json",
        "if-match": await sectionIfMatch(store, "2026.06.04", "fixtures"),
      },
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: "invalid_profile_section_command",
        message: "fields.liveProviderCallsAllowed must remain false.",
      },
    });
  });

  it.each(["active", "deprecated", "retired"] as const)(
    "refuses a section edit on a %s profile version without a write",
    async (lifecycle) => {
      const store = mutableProfileStore([
        profileVersion("tcgdex", { profileVersion: "2026.06.03", lifecycle, active: lifecycle === "active" }),
      ]);
      const upsert = vi.spyOn(store, "upsertProfileVersion");
      const app = buildApp({} as SourceObservationRouteServices, store);

      const response = await app.request(
        "/source-observations/provider-profiles/tcgdex/2026.06.03/sections/migration-evidence",
        {
          method: "PATCH",
          body: JSON.stringify({ fields: { migrationEvidenceText: "Synthetic evidence." } }),
          headers: {
            "content-type": "application/json",
            "if-match": await sectionIfMatch(store, "2026.06.03", "migration-evidence"),
          },
        },
      );

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        error: {
          code: "profile_version_immutable",
          message: `Only draft or test Catalog provider profile versions can be edited; '${lifecycle}' is immutable.`,
          lifecycle,
        },
      });
      expect(upsert).not.toHaveBeenCalled();
    },
  );

  it("answers a section edit on an unknown profile version with not found", async () => {
    const app = buildApp({} as SourceObservationRouteServices, mutableProfileStore([]));

    const response = await app.request("/source-observations/provider-profiles/tcgdex/missing/sections/basics", {
      method: "PATCH",
      body: JSON.stringify({ fields: { displayName: "Synthetic" } }),
      headers: { "content-type": "application/json", "if-match": '"sha256:unread"' },
    });

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "profile_version_not_found" } });
  });

  describe("section revisions", () => {
    const basicsPath = "/source-observations/provider-profiles/tcgdex/2026.06.04/sections/basics";
    const draftStore = () =>
      mutableProfileStore([
        ...catalogProviderIntegrationProfileVersions,
        profileVersion("tcgdex", { profileVersion: "2026.06.04", lifecycle: "draft", active: false }),
      ]);
    const renameTo = (displayName: string) => JSON.stringify({ fields: { displayName } });

    it.each([
      ["no If-Match", {}],
      ["an empty If-Match", { "if-match": '""' }],
      ["a wildcard If-Match", { "if-match": "*" }],
    ])("refuses a section save with %s and writes nothing", async (_case, ifMatch: Record<string, string>) => {
      const store = draftStore();
      const upsert = vi.spyOn(store, "upsertProfileVersion");
      const app = buildApp({} as SourceObservationRouteServices, store);

      const response = await app.request(basicsPath, {
        method: "PATCH",
        body: renameTo("Synthetic"),
        headers: { "content-type": "application/json", ...ifMatch },
      });

      expect(response.status).toBe(428);
      await expect(response.json()).resolves.toMatchObject({
        error: { code: "profile_section_fingerprint_required" },
      });
      expect(upsert).not.toHaveBeenCalled();
    });

    it("answers a section save drawn from a replaced revision with 409 and keeps the newer save", async () => {
      const store = draftStore();
      const app = buildApp({} as SourceObservationRouteServices, store);
      const read = await sectionIfMatch(store, "2026.06.04", "basics");
      const save = (displayName: string) =>
        app.request(basicsPath, {
          method: "PATCH",
          body: renameTo(displayName),
          headers: { "content-type": "application/json", "if-match": read },
        });

      expect((await save("First operator")).status).toBe(200);
      const stale = await save("Second operator");

      expect(stale.status).toBe(409);
      await expect(stale.json()).resolves.toEqual({
        error: {
          code: "profile_section_changed",
          message: "This section changed after the page read it. Read the profile again before saving.",
        },
      });
      expect((await store.getProfileVersion("tcgdex", "2026.06.04"))?.profile.displayName).toBe("First operator");
    });

    it("takes a section's revision bare or as a quoted entity tag, and answers with the new one", async () => {
      const store = draftStore();
      const app = buildApp({} as SourceObservationRouteServices, store);
      const quoted = await sectionIfMatch(store, "2026.06.04", "basics");

      const first = await app.request(basicsPath, {
        method: "PATCH",
        body: renameTo("Quoted"),
        headers: { "content-type": "application/json", "if-match": quoted },
      });
      expect(first.status).toBe(200);
      const review = (await first.json()) as { sectionFingerprints: Record<string, string> };
      expect(`"${review.sectionFingerprints.basics}"`).toBe(await sectionIfMatch(store, "2026.06.04", "basics"));
      expect(`"${review.sectionFingerprints.basics}"`).not.toBe(quoted);

      const second = await app.request(basicsPath, {
        method: "PATCH",
        body: renameTo("Bare"),
        headers: { "content-type": "application/json", "if-match": review.sectionFingerprints.basics },
      });
      expect(second.status).toBe(200);
    });
  });

  it("refuses to create a profile version that is not draft or test", async () => {
    const store = mutableProfileStore([]);
    const upsert = vi.spyOn(store, "upsertProfileVersion");
    const app = buildApp({} as SourceObservationRouteServices, store);

    const response = await app.request("/source-observations/provider-profiles", {
      method: "POST",
      body: JSON.stringify({
        version: profileVersion("tcgdex", { profileVersion: "2026.11.06", lifecycle: "active" }),
      }),
      headers: { "content-type": "application/json" },
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "profile_version_immutable" } });
    expect(upsert).not.toHaveBeenCalled();
  });

  describe.each(["active", "deprecated", "retired"] as const)("onto an existing %s profile version", (lifecycle) => {
    const evidence = { evidenceText: "Recorded before activation.", recordedAt: "2026-11-01T00:00:00.000Z" };
    const destination = () =>
      profileVersion("tcgdex", {
        profileVersion: "2026.11.01",
        lifecycle,
        active: lifecycle === "active",
        migrationEvidence: evidence,
      });

    it("refuses a create with a 409 and leaves the version as it was", async () => {
      const store = mutableProfileStore([destination()]);
      const app = buildApp({} as SourceObservationRouteServices, store);

      const response = await app.request("/source-observations/provider-profiles", {
        method: "POST",
        body: JSON.stringify({
          version: profileVersion("tcgdex", { profileVersion: "2026.11.01", lifecycle: "draft" }),
        }),
        headers: { "content-type": "application/json" },
      });

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        error: {
          code: "profile_version_immutable",
          message: `Only draft or test Catalog provider profile versions can be edited; '${lifecycle}' is immutable.`,
          lifecycle,
        },
      });
      await expect(store.getProfileVersion("tcgdex", "2026.11.01")).resolves.toMatchObject({
        lifecycle,
        active: lifecycle === "active",
        migrationEvidence: evidence,
      });
    });

    it("refuses a clone with a 409 and leaves the version as it was", async () => {
      const store = mutableProfileStore([profileVersion("tcgdex", { profileVersion: "2026.06.03" }), destination()]);
      const app = buildApp({} as SourceObservationRouteServices, store);

      const response = await app.request("/source-observations/provider-profiles/tcgdex/2026.06.03/clone", {
        method: "POST",
        body: JSON.stringify({ targetProfileVersion: "2026.11.01" }),
        headers: { "content-type": "application/json" },
      });

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({ error: { code: "profile_version_immutable", lifecycle } });
      await expect(store.getProfileVersion("tcgdex", "2026.11.01")).resolves.toMatchObject({
        lifecycle,
        active: lifecycle === "active",
        migrationEvidence: evidence,
      });
    });
  });

  it("still replaces a draft profile version on create", async () => {
    const store = mutableProfileStore([profileVersion("tcgdex", { profileVersion: "2026.11.01", lifecycle: "draft" })]);
    const app = buildApp({} as SourceObservationRouteServices, store);

    const response = await app.request("/source-observations/provider-profiles", {
      method: "POST",
      body: JSON.stringify({ version: profileVersion("tcgdex", { profileVersion: "2026.11.01", lifecycle: "test" }) }),
      headers: { "content-type": "application/json" },
    });

    expect(response.status).toBe(201);
    await expect(store.getProfileVersion("tcgdex", "2026.11.01")).resolves.toMatchObject({ lifecycle: "test" });
  });

  it("answers a clone of an unknown profile version with not found", async () => {
    const app = buildApp({} as SourceObservationRouteServices, mutableProfileStore([]));

    const response = await app.request("/source-observations/provider-profiles/tcgdex/missing/clone", {
      method: "POST",
      body: JSON.stringify({ targetProfileVersion: "2026.11.01" }),
      headers: { "content-type": "application/json" },
    });

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "profile_version_not_found" } });
  });

  it("refuses a whole-section command, which no longer carries the operator's fields", async () => {
    const services = {} as SourceObservationRouteServices;
    const store = mutableProfileStore([
      profileVersion("tcgdex", {
        profileVersion: "2026.06.04",
        lifecycle: "draft",
        active: false,
      }),
    ]);
    const app = buildApp(services, store);

    const response = await app.request(
      "/source-observations/provider-profiles/tcgdex/2026.06.04/sections/normalized-observation",
      {
        method: "PATCH",
        body: JSON.stringify({ command: { section: "normalized-observation", normalizedObservationContract: {} } }),
        headers: {
          "content-type": "application/json",
          "if-match": await sectionIfMatch(store, "2026.06.04", "normalized-observation"),
        },
      },
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: "invalid_profile_section_command",
        message: "fields must be a JSON object of the section's fields.",
      },
    });
  });

  it("returns a structured bad request for invalid provider profile authoring JSON", async () => {
    const services = {} as SourceObservationRouteServices;
    const app = buildApp(services, mutableProfileStore());

    const response = await app.request("/source-observations/provider-profiles/tcgdex/2026.06.03/clone", {
      method: "POST",
      body: "{",
      headers: { "content-type": "application/json" },
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: "invalid_json_body",
        message: "Expected a valid JSON object request body.",
      },
    });
  });

  it("returns structured diagnostics when provider profile activation is blocked", async () => {
    const services = {} as SourceObservationRouteServices;
    const store = mutableProfileStore();
    const app = buildApp(services, store);
    await app.request("/source-observations/provider-profiles/tcgdex/2026.06.03/clone", {
      method: "POST",
      body: JSON.stringify({ targetProfileVersion: "2026.06.04" }),
      headers: { "content-type": "application/json" },
    });

    const response = await app.request("/source-observations/provider-profiles/tcgdex/2026.06.04/activate", {
      method: "POST",
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: "profile_activation_blocked",
        diagnostics: expect.arrayContaining([
          expect.objectContaining({
            code: "fixture-harness-failure",
            path: "fixtures.coveredFlows.normal",
            severity: "error",
          }),
        ]),
      },
    });
  });

  it("returns a conflict when provider profile activation races active provider jobs", async () => {
    const listActiveIntegrationJobs = vi.fn(async () => [
      integrationJobFixture({
        jobId: "job_import_tcgdex",
        action: "import",
        status: "running",
        scope: { provider: "tcgdex", language: "en" },
        profileSnapshot: {
          providerKey: "tcgdex",
          profileKey: "pokemon-tcg",
          profileVersion: "2026.06.03",
          lifecycle: "active",
          connectorKind: "tcgdex-json",
          connectorSourceVersion: null,
          sourceMappingFingerprint: "sha256:before",
        },
      }),
    ]);
    const listActiveBulkReviewJobs = vi.fn(async () => [
      bulkJobFixture({
        jobId: "job_promote_selected",
        action: "promote",
        status: "queued",
        scope: { provider: "tcgdex" },
      }),
    ]);
    const services = {
      listActiveIntegrationJobs,
      listActiveBulkReviewJobs,
    } as unknown as SourceObservationRouteServices;
    const store = mutableProfileStore();
    const app = buildApp(services, store);
    await app.request("/source-observations/provider-profiles/tcgdex/2026.06.03/clone", {
      method: "POST",
      body: JSON.stringify({ targetProfileVersion: "2026.06.04" }),
      headers: { "content-type": "application/json" },
    });

    const response = await app.request("/source-observations/provider-profiles/tcgdex/2026.06.04/activate", {
      method: "POST",
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: "profile_lifecycle_job_conflict",
        blockingJobs: [
          expect.objectContaining({
            jobId: "job_import_tcgdex",
            jobKind: "integration",
            action: "import",
            profileVersion: "2026.06.03",
          }),
          expect.objectContaining({
            jobId: "job_promote_selected",
            jobKind: "bulk-review",
            action: "promote",
          }),
        ],
      },
    });
    expect(listActiveIntegrationJobs).toHaveBeenCalledWith({ context });
    expect(listActiveBulkReviewJobs).toHaveBeenCalledWith({ context });
  });

  it("returns rollout evidence when provider profile activation is disabled", async () => {
    const assertCatalogIntegrationRolloutAllowed = vi.fn(() => {
      throw rolloutDenied({ capability: "activation", providerKey: "tcgdex", profileLifecycle: "test" });
    });
    const services = {
      assertCatalogIntegrationRolloutAllowed,
    } as unknown as SourceObservationRouteServices;
    const store = mutableProfileStore();
    const app = buildApp(services, store);

    const response = await app.request("/source-observations/provider-profiles/tcgdex/2026.06.03/activate", {
      method: "POST",
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: "catalog_integration_rollout_control_denied",
        capability: "activation",
        controlId: "activation-disabled",
      },
    });
    expect(assertCatalogIntegrationRolloutAllowed).toHaveBeenCalledWith(
      expect.objectContaining({
        capability: "activation",
        providerKey: "tcgdex",
        profileLifecycle: "active",
      }),
    );
  });
});

describe("source observation routes: provider profiles that share a version", () => {
  const providerKey = "scryfall";
  const version = "2026.06.19";
  const path = `/source-observations/provider-profiles/${providerKey}/${version}`;
  const confirmed = (operation: string) => ({
    lifecycleConfirmation: `confirm:provider-profile.${operation}:${providerKey}:${version}`,
  });
  const services = {
    getSelectedOptionAuthoringSchema: async () => null,
    getPromotionTargetAuthoringSchema: async () => null,
    assertCatalogIntegrationRolloutAllowed: vi.fn(),
  } as unknown as SourceObservationRouteServices;

  it.each([
    ["GET", "authoring", undefined],
    ["PATCH", "sections/basics", { fields: { displayName: "Renamed" } }],
    ["POST", "dry-run", { payload: {} }],
    ["POST", "clone", { targetProfileVersion: "2026.12.01" }],
    ["POST", "activate", undefined],
    ["POST", "rollback", confirmed("rollback")],
    ["POST", "deprecate", confirmed("deprecate")],
    ["POST", "retire", confirmed("retire")],
  ])("refuses %s %s that does not say which profile it means", async (method, action, body) => {
    const store = mutableProfileStore();
    const before = await store.listProfileVersions();

    const response = await buildApp(services, store).request(`${path}/${action}`, {
      method,
      body: body && JSON.stringify(body),
      headers: { "content-type": "application/json", "if-match": '"section-fingerprint"' },
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: { code: "profile_version_ambiguous", message: expect.stringContaining("Select a profileKey") },
    });
    expect(await store.listProfileVersions()).toEqual(before);
  });

  it("deprecates only the profile the request names", async () => {
    const store = mutableProfileStore();

    const response = await buildApp(services, store).request(
      `${path}/deprecate?profileKey=mtg-card-print-reference-data`,
      {
        method: "POST",
        body: JSON.stringify(confirmed("deprecate")),
        headers: { "content-type": "application/json" },
      },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ profileKey: "mtg-card-print-reference-data" });
    expect(
      Object.fromEntries((await store.listProfileVersions(providerKey)).map((row) => [row.profileKey, row.lifecycle])),
    ).toEqual({ "mtg-card-image-evidence": "active", "mtg-card-print-reference-data": "deprecated" });
  });
});

describe("source observation routes: provider profile review without a profile store", () => {
  it.each([
    ["/source-observations/provider-profiles", "{}"],
    ["/source-observations/provider-profiles/tcgdex/v1/dry-run", "{}"],
  ])("answers %s with the error envelope", async (path, body) => {
    const app = buildApp({} as SourceObservationRouteServices);

    const response = await app.request(path, {
      method: "POST",
      body,
      headers: { "content-type": "application/json" },
    });

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "profile_review_unavailable", message: expect.any(String) },
    });
  });
});

async function sectionIfMatch(
  store: CatalogProviderIntegrationProfileVersionStore,
  version: string,
  section: CatalogProviderProfileEditableSectionKey,
): Promise<string> {
  const record = await store.getProfileVersion("tcgdex", version);
  if (!record) {
    throw new Error(`Expected TCGdex profile version ${version}.`);
  }
  return `"${catalogProviderProfileEditableSectionFingerprint(record, section)}"`;
}
