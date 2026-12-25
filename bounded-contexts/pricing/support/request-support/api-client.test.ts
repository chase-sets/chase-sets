import { describe, expect, it, vi } from "vitest";
import {
  createPricingApiClient,
  createPricingRequestApiClient,
  PricingApiError,
  pricingValidationMessages,
} from "./api-client";
import { dryRunBody } from "../../features/repricing-engine/tests/dry-run-fixture";
import { getResponseMetadata } from "@chase-sets/http/responses";

const policy = {
  ...dryRunBody,
  excludedListingIds: [],
  policyId: "rpp_synthetic",
  accountId: "acc_synthetic",
  name: "Installed",
  status: "active",
  createdAt: "2026-11-17T00:00:00Z",
  updatedAt: "2026-11-17T00:00:00Z",
};

function createRecordingPricingClient() {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const api = createPricingApiClient({
    baseUrl: "https://synthetic.test/api/marketplace",
    fetch,
    headers: () => ({ "X-Request-Id": "synthetic-request" }),
  });
  async function expectRequest(method: string, path: string, body?: unknown, idempotencyKey?: string) {
    const call = fetch.mock.lastCall;
    if (!call) throw new Error("No Pricing request was recorded.");
    const request = new Request(...call);
    expect(request.url).toBe(`https://synthetic.test/api/marketplace${path}`);
    expect(request.method).toBe(method);
    expect(request.credentials).toBe("include");
    expect(Object.fromEntries(request.headers)).toEqual({
      "x-request-id": "synthetic-request",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(idempotencyKey === undefined ? {} : { "idempotency-key": idempotencyKey }),
    });
    expect(await request.text()).toBe(body === undefined ? "" : JSON.stringify(body));
  }
  fetch.mockImplementation(() => Promise.reject(new Error("No synthetic Pricing response was queued.")));
  return { api, fetch, expectRequest };
}

async function expectPricingError(result: Promise<unknown>, status: number, body: unknown) {
  await expect(result).rejects.toBeInstanceOf(PricingApiError);
  await expect(result).rejects.toMatchObject({ status, body });
}

describe("Pricing feature requests", () => {
  it("sends health filters, compute and both comparison request shapes", async () => {
    const { api, fetch, expectRequest } = createRecordingPricingClient();
    const health = { canCompute: true, computing: false };
    const run = { dryRunId: "synthetic-run" };
    const goals = [{ goalId: "fixed-percentile", goalVersion: 1, parameters: { percentile: 65 } }];
    const comparison = { runs: [{ goalId: "fixed-percentile", goalVersion: 1, ...run }] };

    fetch.mockResolvedValueOnce(Response.json(health));
    expect(await api.getPricingHealth()).toEqual(health);
    await expectRequest("GET", "/account/pricing-health");

    fetch.mockResolvedValueOnce(Response.json(health));
    expect(await api.getPricingHealth("policy/one", goals)).toEqual(health);
    await expectRequest(
      "GET",
      `/account/pricing-health?${new URLSearchParams({ policyId: "policy/one", goals: JSON.stringify(goals) })}`,
    );

    fetch.mockResolvedValueOnce(Response.json(run, { status: 202 }));
    expect(await api.computePricingHealth("policy_one")).toEqual(run);
    await expectRequest("POST", "/account/pricing-health/policy_one/compute");

    fetch.mockResolvedValueOnce(Response.json(comparison, { status: 202 }));
    expect(await api.comparePricingHealth("policy_one")).toEqual(comparison);
    await expectRequest("POST", "/account/pricing-health/policy_one/compare");

    fetch.mockResolvedValueOnce(Response.json(comparison, { status: 202 }));
    expect(await api.comparePricingHealth("policy_one", goals)).toEqual(comparison);
    await expectRequest("POST", "/account/pricing-health/policy_one/compare", { goals });

    const error = { error: { code: "not_found" } };
    fetch.mockResolvedValueOnce(Response.json(error, { status: 404 }));
    await expectPricingError(api.computePricingHealth("missing"), 404, error);
  });

  it("uses the existing recommendation and recommendation-job paths and payloads", async () => {
    const { api, fetch, expectRequest } = createRecordingPricingClient();
    const recommendation = { id: "rec_synthetic" };
    const list = { items: [recommendation], count: 1 };
    const job = { jobId: "job_synthetic", status: "queued" };
    const recommendationIds = [recommendation.id];

    fetch.mockResolvedValueOnce(Response.json(list));
    expect(await api.listAccountRecommendations()).toEqual(list);
    await expectRequest("GET", "/account/recommendations");

    fetch.mockResolvedValueOnce(Response.json(list));
    expect(await api.listAccountRecommendations("?limit=1&limit=2&after=last+item")).toEqual(list);
    await expectRequest("GET", "/account/recommendations?limit=2&after=last+item");

    fetch.mockResolvedValueOnce(Response.json(recommendation));
    expect(await api.getAccountRecommendation(recommendation.id)).toEqual(recommendation);
    await expectRequest("GET", "/account/recommendations/rec_synthetic");

    fetch.mockResolvedValueOnce(Response.json(job));
    expect(await api.getRecommendationJob(job.jobId)).toEqual(job);
    await expectRequest("GET", "/account/recommendation-jobs/job_synthetic");

    fetch.mockResolvedValueOnce(Response.json(job, { status: 202 }));
    expect(await api.refreshRecommendations()).toEqual(job);
    await expectRequest("POST", "/account/recommendations/refresh", {});

    fetch.mockResolvedValueOnce(Response.json(job, { status: 202 }));
    const approvedPrices = [
      {
        recommendationId: recommendation.id,
        priceAmount: "17.99",
        priceCurrencyCode: "USD",
        currentPriceAmount: "20.00",
      },
    ];
    expect(await api.applyRecommendations(approvedPrices)).toEqual(job);
    await expectRequest("POST", "/account/recommendations/apply", { recommendationIds, approvedPrices });

    fetch.mockResolvedValueOnce(Response.json(job, { status: 202 }));
    expect(await api.dismissRecommendations(recommendationIds)).toEqual(job);
    await expectRequest("POST", "/account/recommendations/dismiss", { recommendationIds });

    const error = { error: { code: "not_found" } };
    fetch.mockResolvedValueOnce(Response.json(error, { status: 404 }));
    await expectPricingError(api.getRecommendationJob("missing"), 404, error);
  });

  it("returns null only for missing market page detail and keeps the sitemap limit optional", async () => {
    const { api, fetch, expectRequest } = createRecordingPricingClient();
    const page = { slug: "market-synthetic" };
    const sitemap = { items: [page], count: 1 };

    fetch.mockResolvedValueOnce(Response.json(page));
    expect(await api.getPublicMarketPage(page.slug)).toEqual(page);
    await expectRequest("GET", "/public/market-pages/market-synthetic");

    fetch.mockResolvedValueOnce(new Response("not JSON", { status: 404 }));
    expect(await api.getPublicMarketPage("missing")).toBeNull();

    fetch.mockResolvedValueOnce(new Response("not JSON", { status: 503 }));
    await expectPricingError(api.getPublicMarketPage(page.slug), 503, null);

    for (const limit of [undefined, 0, 2]) {
      fetch.mockResolvedValueOnce(Response.json(sitemap));
      expect(await api.listPublicMarketPageSlugs(limit)).toEqual(sitemap);
      await expectRequest("GET", `/public/market-pages${limit === 2 ? "?limit=2" : ""}`);
    }

    const error = { error: { code: "not_found" } };
    fetch.mockResolvedValueOnce(Response.json(error, { status: 404 }));
    await expectPricingError(api.listPublicMarketPageSlugs(), 404, error);
  });
});

describe("Pricing authoring client", () => {
  it("separates installed reads from pending requests and retains read freshness metadata", async () => {
    const { api, fetch, expectRequest } = createRecordingPricingClient();
    const request = { requestKey: "synthetic-pending", requestedRevision: 2, status: "accepted-pending" };
    const configuration = { installedRevision: 1, installedState: null, requestedRevision: 2, request };
    const headers = { "Chase-Sets-Consistency": "eventual" };
    fetch.mockResolvedValueOnce(Response.json([{ ...policy, configuration, changesUsedToday: 0 }], { headers }));
    const list = await api.listRepricingPolicies();
    expect(list[0]).toMatchObject({ name: "Installed", configuration });
    expect(getResponseMetadata(list)?.consistency?.mode).toBe("eventual");
    await expectRequest("GET", "/account/repricing-policies");
    fetch.mockResolvedValueOnce(Response.json({ ...policy, configuration }, { headers }));
    const detail = await api.getRepricingPolicy("rpp_synthetic");
    expect(detail).toMatchObject({ name: "Installed", configuration });
    expect(getResponseMetadata(detail)?.consistency?.mode).toBe("eventual");
    await expectRequest("GET", "/account/repricing-policies/rpp_synthetic");
    fetch.mockResolvedValueOnce(
      Response.json({ engaged: true, engagedAt: "2026-11-17T00:00:00Z", releasedAt: null, configuration }),
    );
    expect(await api.getRepricingHalt()).toMatchObject({ engaged: true, configuration });
    await expectRequest("GET", "/account/repricing-policies/halt");
    for (const malformed of [
      { ...configuration, requestedRevision: Number.MAX_SAFE_INTEGER },
      { ...configuration, request: { ...request, state: policy } },
      { ...configuration, request: null },
      {
        ...configuration,
        request: { ...request, status: "applied", installedRevision: 2, state: { ...policy, rules: [] } },
      },
    ]) {
      fetch.mockResolvedValueOnce(Response.json({ ...policy, configuration: malformed }));
      await expect(api.getRepricingPolicy("rpp_synthetic")).rejects.toThrow();
    }
  });
  it("apply-goal pending and superseded results are receipts, not successful goal application", async () => {
    const { api, fetch, expectRequest } = createRecordingPricingClient();
    const body = {
      dryRunId: "synthetic-run",
      targetRevision: 1,
      targetBodyHash: "target",
      candidateBodyHash: "candidate",
      goalId: "fixed-percentile",
      goalVersion: 1,
      parameters: { percentile: 65 },
    };
    for (const status of ["accepted-pending", "superseded-by-revision"] as const) {
      const receipt = {
        requestKey: "synthetic-goal",
        requestedRevision: 2,
        status,
        ...(status === "superseded-by-revision" ? { replacingRevision: 3 } : {}),
      };
      fetch.mockResolvedValueOnce(Response.json(receipt, { status: status === "accepted-pending" ? 202 : 409 }));
      expect(await api.applyPricingHealthGoal("rpp_synthetic", body)).toEqual(receipt);
      await expectRequest("POST", "/account/pricing-health/rpp_synthetic/apply-goal", body);
      fetch.mockResolvedValueOnce(Response.json(receipt));
      await expect(api.applyPricingHealthGoal("rpp_synthetic", body)).rejects.toMatchObject({ status: 502 });
    }
    const applied = {
      ...body,
      status: "applied",
      requestKey: "synthetic-goal",
      requestedRevision: 2,
      installedRevision: 2,
      state: policy,
      policyId: policy.policyId,
      previousRevision: 1,
      revision: 2,
      bodyHash: "candidate",
      movement: { raised: 1, lowered: 0, held: 0 },
      alerts: { floorBinding: 0, evidenceFloorBinding: 0 },
    };
    fetch.mockResolvedValueOnce(Response.json(applied, { headers: { "Chase-Sets-Consistency": "eventual" } }));
    const result = await api.applyPricingHealthGoal(policy.policyId, body);
    expect(result).toMatchObject(applied);
    expect(getResponseMetadata(result)?.consistency?.mode).toBe("eventual");
    fetch.mockResolvedValueOnce(Response.json({ ...applied, movement: { raised: -1, lowered: 0, held: 0 } }));
    await expect(api.applyPricingHealthGoal(policy.policyId, body)).rejects.toMatchObject({ status: 502 });
  });
  it("all six writes distinguish pending, installed and superseded receipts, including typed HTTP 409", async () => {
    const { api, fetch, expectRequest } = createRecordingPricingClient();
    const key = "synthetic-key";
    const create = { dryRunId: "synthetic-run", name: "Requested" };
    const revise = { ...dryRunBody, name: "Requested" };
    const writes = [
      [() => api.createRepricingPolicy(create, key), "", create],
      [() => api.reviseRepricingPolicy("rpp_synthetic", revise, key), "/rpp_synthetic/revise", revise],
      [() => api.pauseRepricingPolicy("rpp_synthetic", key), "/rpp_synthetic/pause"],
      [() => api.resumeRepricingPolicy("rpp_synthetic", key), "/rpp_synthetic/resume"],
      [() => api.deleteRepricingPolicy("rpp_synthetic", key), "/rpp_synthetic/delete"],
      [() => api.setRepricingHalt(false, key), "/halt", { engaged: false }],
    ] as const;
    for (const [index, [write, path, body]] of writes.entries()) {
      const pending = { requestKey: key, requestedRevision: 2, status: "accepted-pending" };
      fetch.mockResolvedValueOnce(Response.json(pending, { status: 202 }));
      expect(await write()).toMatchObject(pending);
      const superseded = {
        requestKey: key,
        requestedRevision: 2,
        status: "superseded-by-revision",
        replacingRevision: 3,
      };
      fetch.mockResolvedValueOnce(Response.json(superseded, { status: 409 }));
      expect(await write()).toMatchObject(superseded);
      const applied = {
        requestKey: key,
        requestedRevision: 2,
        status: "applied",
        installedRevision: 2,
        state: index === 5 ? { engaged: false, engagedAt: null, releasedAt: "2026-11-17T00:00:00Z" } : policy,
      };
      fetch.mockResolvedValueOnce(
        Response.json(applied, { status: index === 0 ? 201 : 200, headers: { "Chase-Sets-Consistency": "eventual" } }),
      );
      const receipt = await write();
      expect(receipt).toMatchObject(applied);
      expect(getResponseMetadata(receipt)?.consistency?.mode).toBe("eventual");
      await expectRequest("POST", `/account/repricing-policies${path}`, body, key);
      fetch.mockResolvedValueOnce(Response.json(pending));
      await expect(write()).rejects.toMatchObject({ status: 502 });
    }
  });
  it("keeps a refusal distinct from a superseded receipt, and generates a key when omitted", async () => {
    const { api, fetch } = createRecordingPricingClient();
    const body = { error: { code: "dry_run_required" } };
    fetch.mockResolvedValueOnce(Response.json(body, { status: 409 }));
    await expectPricingError(api.createRepricingPolicy({ name: "Synthetic", dryRunId: "missing" }), 409, body);
    expect(new Headers(fetch.mock.lastCall?.[1]?.headers).get("Idempotency-Key")).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });
  it("reads mixed configuration requests and refuses a list above the receipt bound", async () => {
    const { api, fetch, expectRequest } = createRecordingPricingClient();
    const applied = { status: "applied", requestedRevision: 2, installedRevision: 2 };
    const receipts = [
      { ...applied, requestKey: "policy-write", state: policy },
      { ...applied, requestKey: "halt-write", state: { engaged: false, engagedAt: null, releasedAt: null } },
    ];
    fetch.mockResolvedValueOnce(Response.json(receipts));
    expect(await api.listRepricingConfigurationRequests()).toMatchObject(receipts);
    await expectRequest("GET", "/account/repricing-policies/configuration-requests");
    fetch.mockResolvedValueOnce(Response.json(Array(101).fill(receipts[0])));
    await expectPricingError(api.listRepricingConfigurationRequests(), 502, {
      error: { code: "invalid_configuration_status" },
    });
  });
  it("preserves category, budget and scope-preview reads", async () => {
    const { api, fetch, expectRequest } = createRecordingPricingClient();
    const categories = [
      { id: "cat_synthetic", name: "Synthetic", status: "active", listingCount: 1, path: [], label: "Synthetic" },
    ];
    const budget = { day: "2026-11-17", changesUsed: 0 };
    const body = { scope: dryRunBody.scope, excludedListingIds: ["listing_a"], replacingPolicyId: policy.policyId };
    const preview = { matching: 1, governed: 1, shadowedBy: [], takenFrom: [] };
    fetch.mockResolvedValueOnce(Response.json(categories));
    expect(await api.listRepricingCategories()).toEqual(categories);
    await expectRequest("GET", "/account/repricing-policies/categories");
    fetch.mockResolvedValueOnce(Response.json(budget));
    expect(await api.getRepricingBudget()).toEqual(budget);
    await expectRequest("GET", "/account/repricing-policies/budget");
    fetch.mockResolvedValueOnce(Response.json(preview));
    expect(await api.previewRepricingScope(body)).toEqual(preview);
    await expectRequest("POST", "/account/repricing-policies/scope-preview", body);
  });
  it("refuses malformed nested receipts and unsafe revisions instead of coercing HTTP success into installed state", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const api = createPricingApiClient({ baseUrl: "https://synthetic.test", fetch });
    for (const body of [
      policy,
      { requestKey: "x", requestedRevision: Number.MAX_SAFE_INTEGER, status: "accepted-pending" },
      { requestKey: "x", requestedRevision: 2, status: "accepted-pending", state: policy },
      { requestKey: "x", requestedRevision: 2, status: "applied", installedRevision: 1, state: policy },
      {
        requestKey: "x",
        requestedRevision: 2,
        status: "applied",
        installedRevision: 2,
        state: { ...policy, rules: [] },
      },
    ]) {
      fetch.mockResolvedValueOnce(Response.json(body));
      await expect(api.pauseRepricingPolicy("rpp_synthetic")).rejects.toBeInstanceOf(PricingApiError);
    }
  });
  it("authoring prerequisites use the account route without selectors and preserve empty facts", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ listingCurrencyCodes: [], hasCostBasis: false }),
    );
    const api = createPricingApiClient({ baseUrl: "https://synthetic.test", fetch });
    expect(await api.getRepricingAuthoringPrerequisites()).toMatchObject({
      listingCurrencyCodes: [],
      hasCostBasis: false,
    });
    expect(String(fetch.mock.calls[0]![0])).toBe(
      "https://synthetic.test/account/repricing-policies/authoring-prerequisites",
    );
    fetch.mockResolvedValueOnce(Response.json({ error: { code: "not_found" } }, { status: 404 }));
    await expect(api.getRepricingAuthoringPrerequisites()).rejects.toMatchObject({ status: 404 });
  });
  it("domain validation details survive the client and code-only errors do not become raw UI text", async () => {
    const message = "A repricing policy must define at least one rule.";
    const body = { error: { code: "validation_failed", message: "Invalid policy command.", details: [{ message }] } };
    const api = createPricingApiClient({
      baseUrl: "https://synthetic.test",
      fetch: async () => Response.json(body, { status: 400 }),
    });
    try {
      await api.reviseRepricingPolicy("rpp_synthetic", {
        name: "Synthetic",
        scope: { kind: "all-listings" },
        rules: [],
        maxChangesPerDay: 250,
      });
      expect.fail("must reject");
    } catch (error) {
      expect(error).toBeInstanceOf(PricingApiError);
      expect((error as PricingApiError).body).toEqual(body);
      expect(pricingValidationMessages(error)).toEqual([message]);
    }
    for (const error of [
      new Error("internal-sentinel"),
      new PricingApiError(400, { error: { code: "validation_failed", message: "internal-sentinel" } }),
      new PricingApiError(500, body),
    ]) {
      expect(pricingValidationMessages(error)).toEqual([]);
    }
  });
});

describe("Bulk reprice upload client", () => {
  it("sends the upload attempt as Idempotency-Key, and no key without one", async () => {
    const { api, fetch, expectRequest } = createRecordingPricingClient();
    const job = { jobId: "job_bri_synthetic", status: "queued" };
    const body = { csvText: "sku,price", sourceFilename: "prices.csv" };
    for (const key of ["attempt-1", undefined]) {
      fetch.mockResolvedValueOnce(Response.json(job, { status: 202 }));
      expect(await api.createBulkRepriceJob(body, key)).toEqual(job);
      await expectRequest("POST", "/account/bulk-reprice", body, key);
    }
  });
  it("treats only an availability 404 as disabled and cancels the unused body", async () => {
    const { api, fetch, expectRequest } = createRecordingPricingClient();
    fetch.mockResolvedValueOnce(Response.json({ enabled: true }));
    expect(await api.isBulkRepriceAvailable()).toBe(true);
    await expectRequest("GET", "/account/bulk-reprice");
    const cancel = vi.fn();
    fetch.mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), { status: 404 }));
    expect(await api.isBulkRepriceAvailable()).toBe(false);
    expect(cancel).toHaveBeenCalledOnce();
    fetch.mockResolvedValueOnce(new Response("Unavailable", { status: 503 }));
    await expectPricingError(api.isBulkRepriceAvailable(), 503, null);
  });
  it("gets and cancels jobs without swallowing missing-job errors", async () => {
    const { api, fetch, expectRequest } = createRecordingPricingClient();
    const job = { jobId: "job_bri_synthetic", status: "running" };
    const canceled = { ...job, status: "canceled" };
    const path = `/account/bulk-reprice/jobs/${job.jobId}`;
    fetch.mockResolvedValueOnce(Response.json(job));
    expect(await api.getBulkRepriceJob(job.jobId)).toEqual(job);
    await expectRequest("GET", path);
    fetch.mockResolvedValueOnce(Response.json(canceled));
    expect(await api.cancelBulkRepriceJob(job.jobId)).toEqual(canceled);
    await expectRequest("POST", `${path}/cancel`, {});
    const notFound = { error: { code: "not_found" } };
    fetch.mockResolvedValueOnce(Response.json(notFound, { status: 404 }));
    await expectPricingError(api.getBulkRepriceJob("missing"), 404, notFound);
  });
});

describe("Repricing engine requests", () => {
  it("starts, reads and lists dry runs and traces at their policy-scoped paths", async () => {
    const { api, fetch, expectRequest } = createRecordingPricingClient();
    const run = { dryRunId: "synthetic-run", status: "queued" };
    const body = { ...dryRunBody, replacingPolicyId: policy.policyId };
    const path = "/account/repricing-policies/dry-runs";
    fetch.mockResolvedValueOnce(Response.json(run, { status: 202 }));
    expect(await api.startRepricingDryRun(body)).toEqual(run);
    await expectRequest("POST", path, body);
    fetch.mockResolvedValueOnce(Response.json(run));
    expect(await api.getRepricingDryRun(run.dryRunId)).toEqual(run);
    await expectRequest("GET", `${path}/${run.dryRunId}`);
    for (const limit of [undefined, 7]) {
      fetch.mockResolvedValueOnce(Response.json([run]));
      expect(await api.listRepricingDryRuns(limit)).toEqual([run]);
      await expectRequest("GET", `${path}?limit=${limit ?? 5}`);
    }
    for (const after of [undefined, "listing+a"]) {
      fetch.mockResolvedValueOnce(Response.json([]));
      expect(await api.listRepricingDryRunTraces(run.dryRunId, after)).toEqual([]);
      await expectRequest("GET", `${path}/${run.dryRunId}/traces?limit=100${after ? "&after=listing%2Ba" : ""}`);
    }
  });
  it("omits unset activity queries, preserves filters and cursors, and uses the relative browser base", async () => {
    const page = { rows: [], next: null, filterCounts: {} };
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(page));
    const api = createPricingApiClient({ fetch, credentials: "omit" });
    const path = `/api/marketplace/account/repricing-policies/${policy.policyId}/activity`;
    expect(await api.listRepricingActivity(policy.policyId)).toEqual(page);
    expect(fetch).toHaveBeenLastCalledWith(path, expect.objectContaining({ method: "GET", credentials: "omit" }));
    expect(
      await api.listRepricingActivity(policy.policyId, { filter: "changed", after: "listing+a", limit: 3 }),
    ).toEqual(page);
    expect(fetch).toHaveBeenLastCalledWith(`${path}?filter=changed&after=listing%2Ba&limit=3`, expect.anything());
  });
  it("forwards auth and preserves response metadata through the Request client", async () => {
    const run = { dryRunId: "synthetic-run", status: "queued" };
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json(run, { headers: { "Chase-Sets-Consistency": "eventual" } }),
    );
    vi.stubGlobal("fetch", fetch);
    vi.stubEnv("CHASE_SETS_INTERNAL_API_ORIGIN", "https://synthetic.test");
    try {
      const api = createPricingRequestApiClient(
        new Request("https://market.test/pricing", {
          headers: { Cookie: "session=synthetic", Authorization: "Bearer synthetic" },
        }),
      );
      const result = await api.getRepricingDryRun(run.dryRunId);
      expect(result).toEqual(run);
      expect(getResponseMetadata(result)?.consistency?.mode).toBe("eventual");
      const request = new Request(...fetch.mock.calls[0]!);
      expect(request.url).toBe(
        "https://synthetic.test/api/marketplace/account/repricing-policies/dry-runs/synthetic-run",
      );
      expect(request.credentials).toBe("include");
      expect(request.headers.get("Cookie")).toBe("session=synthetic");
      expect(request.headers.get("Authorization")).toBe("Bearer synthetic");
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });
});
