import { describe, expect, it, vi } from "vitest";
import type { SourceObservationRouteServices } from "../route";
import { CatalogMergeCandidateReviewCommandError } from "../runtime";
import type { CatalogProviderIntegrationProfileVersionStore } from "../providers/provider-integration-profile-store";
import { buildApp, context, profileVersion, promotionPreviewFixture, viewOnlyActor } from "./route-test-harness";
import {
  listSourceObservations,
  previewSourceObservationPromotionScope,
  listSourceObservationIdsForPromotion,
} from "../../read-model/queries";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { localizedTextMapFromEnglish } from "@chase-sets/localization";
import { sourceObservationListItem } from "../../ui/primary-workbench-test-fixtures";
import { sourceObservationEvidenceFor } from "../admin/source-observation-evidence-read";

const tcgdexPicture = "https://assets.tcgdex.net/en/base/base1/43/high.webp";

describe("source observation routes: review and control-plane reads", () => {
  it.each([0, 4])(
    "forwards promote version %s, reason, resolutions and audit context unchanged",
    async (expectedVersion) => {
      const promoteCatalogMergeCandidate = vi.fn(async () => ({ status: "promoted" }));
      const app = buildApp({ promoteCatalogMergeCandidate } as unknown as SourceObservationRouteServices);
      const conflictResolutions = [
        {
          conflictCode: "name",
          fieldPath: "name",
          chosenValue: "New",
          reason: "Correct name",
          observationIds: ["obs_1"],
        },
      ];
      const response = await app.request("/source-observations/admin/merge-candidates/cand_1/promote", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "Approve reviewed snapshot", expectedVersion, conflictResolutions }),
      });
      expect(response.status).toBe(200);
      expect(promoteCatalogMergeCandidate).toHaveBeenCalledWith({
        candidateId: "cand_1",
        expectedVersion,
        reason: "Approve reviewed snapshot",
        conflictResolutions,
        context,
      });
    },
  );

  it.each([undefined, null, "4", -1, 0.5, Number.MAX_SAFE_INTEGER + 1])(
    "refuses promote expectedVersion=%s before calling the service",
    async (expectedVersion) => {
      const promoteCatalogMergeCandidate = vi.fn(async () => ({ status: "promoted" }));
      const app = buildApp({ promoteCatalogMergeCandidate } as unknown as SourceObservationRouteServices);
      const response = await app.request("/source-observations/admin/merge-candidates/cand_1/promote", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "Approve reviewed snapshot", expectedVersion }),
      });
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ error: { code: "expected_version_required" } });
      expect(promoteCatalogMergeCandidate).not.toHaveBeenCalled();
    },
  );

  it("passes Eligible through the authorized list route to the bounded query and preserves promotion-scope parity", async () => {
    const rows = ["observed", "changed", "promoted", "rejected"].map((status) => ({
      observation_id: `synthetic-${status}`,
      status,
    }));
    const db: PgQueryable = {
      query: vi.fn(async (sql: string, values?: readonly unknown[]) => {
        expect(sql).toContain("provider_key = $1");
        expect(values?.[0]).toBe("tcgdex");
        expect(sql).toContain("status = ANY($2::text[])");
        expect(values?.[1]).toEqual(["observed", "changed"]);
        const matches = rows.filter((row) => (values?.[1] as readonly string[]).includes(row.status));
        const result = sql.includes("COUNT(*)")
          ? [{ count: String(matches.length) }]
          : sql.includes("LIMIT")
            ? matches.slice(Number(values?.[3]), Number(values?.[3]) + Number(values?.[2]))
            : matches;
        return { rows: result, rowCount: result.length };
      }),
    };
    const services = { listSourceObservations: (params) => listSourceObservations(db, params) } satisfies Pick<
      SourceObservationRouteServices,
      "listSourceObservations"
    >;
    const app = buildApp(services as SourceObservationRouteServices, undefined, viewOnlyActor);
    const response = await app.request("/source-observations?provider=tcgdex&status=eligible&limit=1&offset=1");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ items: [rows[1]], total: 2, count: 1 });
    const scope = { provider: "tcgdex", status: "eligible" };
    expect(await previewSourceObservationPromotionScope(db, scope)).toMatchObject({
      matched: 2,
      eligible: 2,
      terminal: 0,
    });
    expect(await listSourceObservationIdsForPromotion(db, scope)).toEqual(["synthetic-observed", "synthetic-changed"]);
    const denied = buildApp(services as SourceObservationRouteServices, undefined, null);
    expect((await denied.request("/source-observations?status=eligible")).status).toBe(401);
  });
  it("requires catalog.view for control-plane reads", async () => {
    const listSourceObservations = vi.fn(async () => ({ items: [], total: 0 }));
    const app = buildApp({ listSourceObservations } as unknown as SourceObservationRouteServices, undefined, null);

    const response = await app.request("/source-observations?source=tcgdex");

    expect(response.status).toBe(401);
    expect(listSourceObservations).not.toHaveBeenCalled();
  });

  it("allows catalog.view actors to inspect control-plane read endpoints", async () => {
    const getCatalogIntegrationControlPlaneReadiness = vi.fn(async () => ({
      generatedAt: "2026-06-08T00:00:00.000Z",
      overallStatus: "ready",
      providerReadiness: [],
      diagnostics: [],
    }));
    const app = buildApp(
      { getCatalogIntegrationControlPlaneReadiness } as unknown as SourceObservationRouteServices,
      undefined,
      viewOnlyActor,
    );

    const response = await app.request("/source-observations/integration-control-plane/readiness");

    expect(response.status).toBe(200);
    expect(getCatalogIntegrationControlPlaneReadiness).toHaveBeenCalledOnce();
  });

  it("allows catalog.view actors to record redaction-safe control-plane telemetry events", async () => {
    const recordControlPlaneTelemetry = vi.fn();
    const app = buildApp(
      { recordControlPlaneTelemetry } as unknown as SourceObservationRouteServices,
      undefined,
      viewOnlyActor,
    );

    const response = await app.request("/source-observations/control-plane-events", {
      method: "POST",
      body: JSON.stringify({
        eventName: "catalog_control_plane.primary_workbench_viewed",
        providerKey: "tcgdex",
        unitKey: "tcgdex:pokemon:single-card:source-observation-import",
        scopeId: "en:3:base:base1",
        profileRef: "pokemon-tcg:2026.06.04",
        roleBucket: "view-only",
      }),
      headers: { "content-type": "application/json" },
    });

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({ status: "recorded" });
    expect(recordControlPlaneTelemetry).toHaveBeenCalledWith({
      eventName: "catalog_control_plane.primary_workbench_viewed",
      providerKey: "tcgdex",
      unitKey: "tcgdex:pokemon:single-card:source-observation-import",
      scopeId: "en:3:base:base1",
      profileRef: "pokemon-tcg:2026.06.04",
      jobRefState: null,
      observationStatus: null,
      observationCount: null,
      promotionResult: null,
      promotionCount: null,
      blockerCategory: null,
      detourTarget: null,
      detourOutcome: null,
      roleBucket: "view-only",
      readModelFreshness: null,
    });
  });

  it("rejects unknown control-plane telemetry events before recording metrics", async () => {
    const recordControlPlaneTelemetry = vi.fn();
    const app = buildApp({ recordControlPlaneTelemetry } as unknown as SourceObservationRouteServices);

    const response = await app.request("/source-observations/control-plane-events", {
      method: "POST",
      body: JSON.stringify({
        eventName: "catalog_control_plane.raw_json_opened",
        providerKey: "tcgdex",
      }),
      headers: { "content-type": "application/json" },
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "invalid_control_plane_event",
        message: "Unknown Catalog control plane telemetry event.",
      },
    });
    expect(recordControlPlaneTelemetry).not.toHaveBeenCalled();
  });

  it("requires catalog.manage for destructive control-plane actions", async () => {
    const services = {
      enqueueIntegrationJob: vi.fn(),
      enqueueBulkReviewJob: vi.fn(),
      promoteObservation: vi.fn(),
      rejectObservation: vi.fn(),
      promoteCatalogMergeCandidate: vi.fn(),
      splitCatalogMergeCandidate: vi.fn(),
      updateCatalogMergeCandidate: vi.fn(),
      ignoreCatalogMergeCandidate: vi.fn(),
      deferCatalogMergeCandidate: vi.fn(),
    } as unknown as SourceObservationRouteServices;
    const app = buildApp(services, undefined, viewOnlyActor);
    const requests: Array<readonly [string, RequestInit | undefined]> = [
      ["/source-observations/provider-profiles", { method: "POST", body: "{}" }],
      ["/source-observations/provider-profiles/tcgdex/v1/sections/basics", { method: "PATCH", body: "{}" }],
      ["/source-observations/provider-profiles/tcgdex/v1/dry-run", { method: "POST", body: "{}" }],
      ["/source-observations/provider-profiles/tcgdex/v1/activate", { method: "POST" }],
      ["/source-observations/provider-profiles/tcgdex/v1/clone", { method: "POST", body: "{}" }],
      ["/source-observations/provider-profiles/tcgdex/v1/rollback", { method: "POST" }],
      ["/source-observations/provider-profiles/tcgdex/v1/retire", { method: "POST" }],
      ["/source-observations/provider-profiles/tcgdex/v1/deprecate", { method: "POST" }],
      ["/source-observations/integration-jobs", { method: "POST", body: "{}" }],
      ["/source-observations/integration-jobs/job_1/retry", { method: "POST" }],
      ["/source-observations/integration-jobs/job_1/resume", { method: "POST" }],
      ["/source-observations/integration-jobs/job_1/cancel", { method: "POST" }],
      ["/source-observations/bulk-promote/preview", { method: "POST", body: "{}" }],
      ["/source-observations/reapply/preview", { method: "POST", body: "{}" }],
      ["/source-observations/reapply/impact", { method: "POST", body: "{}" }],
      ["/source-observations/reapply", { method: "POST", body: "{}" }],
      ["/source-observations/bulk-promote", { method: "POST", body: "{}" }],
      ["/source-observations/bulk-reject", { method: "POST", body: '{"reason":"duplicate"}' }],
      ["/source-observations/bulk-promote/jobs", { method: "POST", body: "{}" }],
      ["/source-observations/bulk-reject/jobs", { method: "POST", body: '{"reason":"duplicate"}' }],
      ["/source-observations/bulk-defer/jobs", { method: "POST", body: "{}" }],
      ["/source-observations/catalog-sync-scope/runs", { method: "POST", body: "{}" }],
      ["/source-observations/merge-candidates/generate", { method: "POST", body: "{}" }],
      ["/source-observations/merge-candidate-bulk-jobs", { method: "POST", body: "{}" }],
      ["/source-observations/merge-candidate-bulk-jobs/job_1/cancel", { method: "POST" }],
      ["/source-observations/admin/merge-candidates/cand_1/promote", { method: "POST", body: "{}" }],
      ["/source-observations/admin/merge-candidates/cand_1/split", { method: "POST", body: "{}" }],
      ["/source-observations/admin/merge-candidates/cand_1/update", { method: "POST", body: "{}" }],
      ["/source-observations/admin/merge-candidates/cand_1/ignore", { method: "POST", body: "{}" }],
      ["/source-observations/admin/merge-candidates/cand_1/defer", { method: "POST", body: "{}" }],
      ["/source-observations/obs_1/promote", { method: "POST" }],
      ["/source-observations/obs_1/reject", { method: "POST", body: "{}" }],
    ];

    const responses = await Promise.all(
      requests.map(async ([path, init]) => ({ path, response: await app.request(path, init) })),
    );
    for (const { path, response } of responses) {
      expect(response.status, path).toBe(403);
    }
    expect(services.enqueueIntegrationJob).not.toHaveBeenCalled();
    expect(services.enqueueBulkReviewJob).not.toHaveBeenCalled();
    expect(services.promoteObservation).not.toHaveBeenCalled();
    expect(services.rejectObservation).not.toHaveBeenCalled();
    expect(services.promoteCatalogMergeCandidate).not.toHaveBeenCalled();
    expect(services.splitCatalogMergeCandidate).not.toHaveBeenCalled();
    expect(services.updateCatalogMergeCandidate).not.toHaveBeenCalled();
    expect(services.ignoreCatalogMergeCandidate).not.toHaveBeenCalled();
    expect(services.deferCatalogMergeCandidate).not.toHaveBeenCalled();
  });

  it("passes only an explicit boolean promote-as-draft choice to single Source Observation promotion", async () => {
    const promoteObservation = vi.fn(async () => ({ observationId: "obs_1", catalogItemId: "cat_1" }));
    const app = buildApp({ promoteObservation } as unknown as SourceObservationRouteServices);

    for (const body of [
      JSON.stringify({ promoteAsDraft: true }),
      JSON.stringify({ promoteAsDraft: "true" }),
      undefined,
    ]) {
      const response = await app.request("/source-observations/obs_1/promote", {
        method: "POST",
        ...(body ? { body, headers: { "content-type": "application/json" } } : {}),
      });
      expect(response.status).toBe(200);
    }

    expect(promoteObservation.mock.calls.map((call) => (call as unknown[])[0])).toEqual([
      expect.objectContaining({ observationId: "obs_1", promoteAsDraft: true }),
      expect.objectContaining({ observationId: "obs_1", promoteAsDraft: false }),
      expect.objectContaining({ observationId: "obs_1", promoteAsDraft: false }),
    ]);
  });

  it("requires a reason for single Source Observation rejection", async () => {
    const services = {
      rejectObservation: vi.fn(),
    } as unknown as SourceObservationRouteServices;
    const app = buildApp(services);

    const response = await app.request("/source-observations/obs_1/reject", {
      method: "POST",
      body: JSON.stringify({ reason: " " }),
      headers: { "content-type": "application/json" },
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: { code: "reason_required", message: "Rejection requires a reason." },
    });
    expect(services.rejectObservation).not.toHaveBeenCalled();
  });

  it("passes trimmed reasons through single Source Observation rejection", async () => {
    const result = { status: "rejected", observationId: "obs_1" };
    const rejectObservation = vi.fn(async () => result);
    const services = {
      rejectObservation,
    } as unknown as SourceObservationRouteServices;
    const app = buildApp(services);

    const response = await app.request("/source-observations/obs_1/reject", {
      method: "POST",
      body: JSON.stringify({ reason: " Duplicate provider row. " }),
      headers: { "content-type": "application/json" },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(result);
    expect(rejectObservation).toHaveBeenCalledWith({
      observationId: "obs_1",
      reason: "Duplicate provider row.",
      context,
    });
  });

  it("passes candidate review actions through with audit context and safe ignore language", async () => {
    const result = {
      candidateId: "cand_1",
      action: "ignore",
      version: 2,
      status: "rejected",
      statusReason: "Candidate ignored: Not a Catalog Item.",
      snapshot: null,
    };
    const ignoreCatalogMergeCandidate = vi.fn(async () => result);
    const services = {
      ignoreCatalogMergeCandidate,
    } as unknown as SourceObservationRouteServices;
    const app = buildApp(services);

    const response = await app.request("/source-observations/admin/merge-candidates/cand_1/ignore", {
      method: "POST",
      body: JSON.stringify({
        reason: " Not a Catalog Item. ",
        conflictResolutions: [
          {
            conflictCode: "provider-disagreement",
            fieldPath: null,
            chosenValue: "ignore",
            reason: "Grouping is unsafe.",
            observationIds: ["obs_1"],
          },
        ],
      }),
      headers: { "content-type": "application/json" },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(result);
    expect(ignoreCatalogMergeCandidate).toHaveBeenCalledWith({
      candidateId: "cand_1",
      reason: "Not a Catalog Item.",
      conflictResolutions: [
        {
          conflictCode: "provider-disagreement",
          fieldPath: null,
          chosenValue: "ignore",
          reason: "Grouping is unsafe.",
          observationIds: ["obs_1"],
        },
      ],
      context,
    });
  });

  it("requires candidate action reasons, the version the page read, and a typed edit or split", async () => {
    const services = {
      promoteCatalogMergeCandidate: vi.fn(),
      updateCatalogMergeCandidate: vi.fn(),
      splitCatalogMergeCandidate: vi.fn(),
    } as unknown as SourceObservationRouteServices;
    const app = buildApp(services);
    const post = (action: string, body: unknown) =>
      app.request(`/source-observations/admin/merge-candidates/cand_1/${action}`, {
        method: "POST",
        body: JSON.stringify(body),
        headers: { "content-type": "application/json" },
      });

    const promoteResponse = await post("promote", { reason: " " });
    expect(promoteResponse.status).toBe(400);
    await expect(promoteResponse.json()).resolves.toEqual({
      error: { code: "reason_required", message: "Promotion requires a reason." },
    });

    const unversioned = await post("update", { reason: "Correct identity.", edit: {} });
    expect(unversioned.status).toBe(400);
    await expect(unversioned.json()).resolves.toEqual({
      error: {
        code: "expected_version_required",
        message: "Promote, update and split require expectedVersion: the candidate version the page read.",
      },
    });

    // A whole snapshot is no longer an update: the Catalog API applies a typed edit to its own.
    const snapshotUpdate = await post("update", { reason: "Correct identity.", expectedVersion: 2, snapshot: {} });
    expect(snapshotUpdate.status).toBe(400);
    await expect(snapshotUpdate.json()).resolves.toMatchObject({ error: { code: "edit_required" } });

    for (const edit of [
      null,
      { productIds: 4 },
      { productIds: "prod_a" },
      { promotionIntent: "delete-everything" },
      { catalogItemId: 7 },
      { factOverrides: [{ key: "name" }] },
      { droppedExternalCatalogItemReferenceIndexes: [-1] },
      { droppedExternalProductReferenceIndexes: [0.5] },
    ]) {
      const badEdit = await post("update", { reason: "Correct identity.", expectedVersion: 2, edit });
      expect(badEdit.status).toBe(400);
      await expect(badEdit.json()).resolves.toMatchObject({ error: { code: "edit_required" } });
    }

    const snapshotSplit = await post("split", {
      reason: "Separate variants.",
      expectedVersion: 2,
      remainingSnapshot: {},
      splitCandidateId: "cand_2",
      splitSnapshot: {},
    });
    expect(snapshotSplit.status).toBe(400);
    await expect(snapshotSplit.json()).resolves.toEqual({
      error: {
        code: "split_observations_required",
        message: "Split requires splitObservationIds: the Source Observations to split off.",
      },
    });

    expect(services.promoteCatalogMergeCandidate).not.toHaveBeenCalled();
    expect(services.updateCatalogMergeCandidate).not.toHaveBeenCalled();
    expect(services.splitCatalogMergeCandidate).not.toHaveBeenCalled();
  });

  it("passes a typed edit and split through and answers a stale candidate with a 409", async () => {
    const services = {
      updateCatalogMergeCandidate: vi.fn(async () => ({ candidateId: "cand_1", action: "update" })),
      splitCatalogMergeCandidate: vi.fn(async () => {
        throw new CatalogMergeCandidateReviewCommandError("stale_merge_candidate", "stale");
      }),
    } as unknown as SourceObservationRouteServices;
    const app = buildApp(services);
    const post = (action: string, body: unknown) =>
      app.request(`/source-observations/admin/merge-candidates/cand_1/${action}`, {
        method: "POST",
        body: JSON.stringify(body),
        headers: { "content-type": "application/json" },
      });

    const update = await post("update", {
      reason: "Correct identity.",
      expectedVersion: 3,
      edit: {
        catalogItemId: null,
        factOverrides: [{ key: "name", value: "Charizard", ignored: true }],
        droppedExternalProductReferenceIndexes: [0],
        unknownField: "dropped",
      },
    });
    expect(update.status).toBe(200);
    // Only the edit's known fields reach the Catalog API, as sent; the rest keep stored values.
    expect(services.updateCatalogMergeCandidate).toHaveBeenCalledWith(
      expect.objectContaining({
        candidateId: "cand_1",
        expectedVersion: 3,
        edit: {
          catalogItemId: null,
          factOverrides: [{ key: "name", value: "Charizard" }],
          droppedExternalProductReferenceIndexes: [0],
        },
        reason: "Correct identity.",
      }),
    );

    const split = await post("split", {
      reason: "Separate variants.",
      expectedVersion: 3,
      splitObservationIds: ["obs_2"],
    });
    expect(split.status).toBe(409);
    await expect(split.json()).resolves.toEqual({
      error: {
        code: "stale_merge_candidate",
        message: "The candidate changed after this page read it. Read it again before acting on it.",
      },
    });
    expect(services.splitCatalogMergeCandidate).toHaveBeenCalledWith(
      expect.objectContaining({ candidateId: "cand_1", expectedVersion: 3, splitObservationIds: ["obs_2"] }),
    );
  });

  it("lists observations using the shared source query param as provider scope", async () => {
    const listSourceObservations = vi.fn(async () => ({
      items: [],
      total: 0,
    }));
    const services = {
      listSourceObservations,
    } as unknown as SourceObservationRouteServices;
    const app = buildApp(services);

    const response = await app.request("/source-observations?source=tcgdex&language=en&setId=base1&limit=50&offset=0");

    expect(response.status).toBe(200);
    expect(listSourceObservations).toHaveBeenCalledWith({
      search: undefined,
      status: undefined,
      limit: 50,
      offset: undefined,
      provider: "tcgdex",
      language: "en",
      setId: "base1",
    });
  });

  it("redacts governed provider payload fields on Source Observation detail reads", async () => {
    const getSourceObservationDetail = vi.fn(async () => ({
      observation_id: "obs_1",
      provider_key: "tcgplayer",
      external_key: "product:123",
      source_url: "https://provider.test/product/123",
      language_code: "en",
      source_record_hash: "sha256:abc",
      source_updated_at: null,
      observed_at: "2026-06-06T00:00:00.000Z",
      source_profile_key: "pokemon-tcg",
      source_profile_version: "2026.06.04",
      source_mapping_fingerprint: "fingerprint",
      normalized: { kind: "provider-product", name: "Furret" },
      status: "observed",
      status_reason: null,
      promoted_catalog_item_id: null,
      promoted_reference_record_id: null,
      promoted_at: null,
      promotion_profile_key: null,
      promotion_profile_version: null,
      promotion_plan_fingerprint: null,
      updated_at: "2026-06-06T00:00:00.000Z",
      source_payload: {
        id: 123,
        name: "Furret",
        authorization: "Bearer secret",
        sellerName: "Seller Name",
        price: 1.23,
        inventoryQuantity: 7,
      },
    }));
    const services = {
      getSourceObservationDetail,
    } as unknown as SourceObservationRouteServices;
    const app = buildApp(services);

    const response = await app.request("/source-observations/obs_1");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      observation_id: "obs_1",
      source_payload: {
        id: 123,
        name: "Furret",
        authorization: "<redacted>",
        sellerName: "<redacted>",
        price: "<redacted>",
        inventoryQuantity: "<redacted>",
      },
    });
    expect(getSourceObservationDetail).toHaveBeenCalledWith("obs_1");
  });

  it.each([
    ["the first on a known picture host", "tcgdex", ["https://synthetic.invalid/1.png", tcgdexPicture], tcgdexPicture],
    ["none on another provider's host", "lorcast", [tcgdexPicture], null],
    ["none at TCGplayer", "tcgplayer", ["https://tcgplayer-cdn.tcgplayer.com/product/1_200w.jpg"], null],
    ["none of a list that holds no address", "tcgdex", [7], null],
    ["none of what is no list", "tcgdex", tcgdexPicture, null],
    ["none of a record without pictures", "tcgdex", undefined, null],
  ])("names the picture a page may show: %s", async (_what, provider_key, imageUrls, picture_url) => {
    const normalized = { kind: "pokemon-card", name: "Synthetic", imageUrls };
    const services = {
      getSourceObservationDetail: vi.fn(async () => ({ provider_key, normalized, source_payload: {} })),
    };
    const app = buildApp(services as unknown as SourceObservationRouteServices);

    const body = await (await app.request("/source-observations/obs_1")).json();

    // The record itself stays as the provider gave it.
    expect(body).toEqual({
      provider_key,
      normalized: JSON.parse(JSON.stringify(normalized)),
      source_payload: {},
      picture_url,
    });
  });

  it("composes a Source Observation's evidence sheet for the actor and answers 404 for an unknown one", async () => {
    const observation = sourceObservationListItem({ observation_id: "obs_evidence", status: "changed" });
    const labels = {
      contentTypes: [
        {
          content_type_id: "pct_booster",
          key: "booster-pack",
          display_name: localizedTextMapFromEnglish("Booster pack"),
        },
      ],
      inclusionPolicies: [
        { inclusion_policy_id: "pip_sealed", key: "sealed", display_name: localizedTextMapFromEnglish("") },
      ],
    };
    const services = {
      getSourceObservationDetail: vi.fn(async (id: string) => (id === "obs_evidence" ? observation : null)),
      listProductContentsEvidenceLabels: vi.fn(async () => labels),
    } as unknown as SourceObservationRouteServices;

    const managed = await buildApp(services).request("/source-observations/obs_evidence/evidence");
    expect(managed.status).toBe(200);
    expect(await managed.json()).toEqual(
      JSON.parse(
        JSON.stringify({
          observationId: "obs_evidence",
          detail: sourceObservationEvidenceFor({ observation, canManage: true, labels }),
        }),
      ),
    );

    // Promotion readiness is the actor's: a viewer is not offered the commands.
    const viewed = await buildApp(services, undefined, viewOnlyActor).request(
      "/source-observations/obs_evidence/evidence",
    );
    expect(viewed.status).toBe(200);
    expect(await viewed.json()).toEqual(
      JSON.parse(
        JSON.stringify({
          observationId: "obs_evidence",
          detail: sourceObservationEvidenceFor({ observation, canManage: false, labels }),
        }),
      ),
    );

    const missing = await buildApp(services).request("/source-observations/obs_gone/evidence");
    expect(missing.status).toBe(404);
    await expect(missing.json()).resolves.toMatchObject({ error: { code: "not_found" } });
  });

  it("returns replay/reapply impact previews from the control-plane impact service", async () => {
    const previewReplayReapplyImpact = vi.fn(async () => ({
      generatedAt: "2026-06-08T00:00:00.000Z",
      unitKey: "tcgdex:pokemon:single-card:source-observation-import",
      profile: {
        schemaVersion: "catalog-provider-profile-version-v1",
        compatibilityPolicy: "provider-profile-version",
        providerKey: "tcgdex",
        profileKey: "pokemon-tcg",
        profileVersion: "v2",
        lifecycle: "test",
        active: false,
        connectorKind: "tcgdex-json",
        connectorSourceVersion: null,
        sourceMappingFingerprint: null,
      },
      matchedObservations: 4,
      eligibleObservations: 3,
      blockedObservations: 1,
      impactedCatalogItemCount: 2,
      impactedCatalogItemIds: ["cat_1"],
      externalReferenceCount: 2,
      externalReferenceSamples: [],
      sampleObservationIds: ["obs_1"],
      activeJobCount: 0,
      activeJobSamples: [],
      diagnostics: [],
    }));
    const app = buildApp({ previewReplayReapplyImpact } as unknown as SourceObservationRouteServices);

    const response = await app.request("/source-observations/reapply/impact", {
      method: "POST",
      body: JSON.stringify({
        providerKey: "tcgdex",
        profileVersion: "v2",
        scope: { provider: "tcgdex", language: "en", setId: "base1" },
      }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      matchedObservations: 4,
      impactedCatalogItemCount: 2,
    });
    expect(previewReplayReapplyImpact).toHaveBeenCalledWith({
      providerKey: "tcgdex",
      profileVersion: "v2",
      scope: { provider: "tcgdex", language: "en", setId: "base1", search: undefined, status: undefined },
      context,
    });
  });

  it("returns lifecycle impact previews before profile lifecycle actions", async () => {
    const previewProviderProfileLifecycleImpact = vi.fn(async () => ({
      generatedAt: "2026-06-08T00:00:00.000Z",
      unitKey: "tcgdex:pokemon:single-card:source-observation-import",
      profile: {
        schemaVersion: "catalog-provider-profile-version-v1",
        compatibilityPolicy: "provider-profile-version",
        providerKey: "tcgdex",
        profileKey: "pokemon-tcg",
        profileVersion: "v2",
        lifecycle: "test",
        active: false,
        connectorKind: "tcgdex-json",
        connectorSourceVersion: null,
        sourceMappingFingerprint: null,
      },
      operation: "retire",
      referencedObservationCount: 2,
      sourceProfileReferenceCount: 1,
      promotionProfileReferenceCount: 1,
      impactedCatalogItemCount: 1,
      impactedCatalogItemIds: ["cat_1"],
      externalReferenceCount: 1,
      externalReferenceSamples: [],
      sampleObservationIds: ["obs_1"],
      impactedJobCount: 0,
      allowed: false,
      blockers: [],
    }));
    const app = buildApp({ previewProviderProfileLifecycleImpact } as unknown as SourceObservationRouteServices);

    const response = await app.request(
      "/source-observations/provider-profiles/tcgdex/v2/lifecycle-impact?operation=retire",
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      operation: "retire",
      referencedObservationCount: 2,
      allowed: false,
    });
    expect(previewProviderProfileLifecycleImpact).toHaveBeenCalledWith({
      providerKey: "tcgdex",
      profileVersion: "v2",
      operation: "retire",
      context,
    });
  });

  it("returns a structured error when a provider profile section command fails shared contract parsing", async () => {
    const app = buildApp({} as SourceObservationRouteServices, {} as CatalogProviderIntegrationProfileVersionStore);

    const response = await app.request(
      "/source-observations/provider-profiles/tcgdex/2026.06.04/sections/provider-options",
      {
        method: "PATCH",
        headers: { "if-match": '"section-fingerprint"' },
        body: JSON.stringify({
          fields: {
            optionQueryIndex: 1,
          },
        }),
      },
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "invalid_profile_section_command",
        message: "fields.optionQueryIndex must be a string.",
      },
    });
  });

  it("previews filter-scoped bulk promotion", async () => {
    const previewPromoteObservationScope = vi.fn(async () =>
      promotionPreviewFixture({
        matched: 102,
        eligible: 100,
        terminal: 2,
        scope: {
          search: "",
          status: "observed",
          provider: "",
          language: "en",
          setId: "base1",
        },
      }),
    );
    const services = {
      previewPromoteObservationScope,
    } as unknown as SourceObservationRouteServices;
    const app = buildApp(services);

    const response = await app.request("/source-observations/bulk-promote/preview", {
      method: "POST",
      body: JSON.stringify({
        scope: { status: "observed", source: "tcgdex", language: "en", setId: "base1" },
      }),
      headers: { "content-type": "application/json" },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      matched: 102,
      eligible: 100,
      terminal: 2,
      previewToken: expect.stringMatching(/^spp1\./),
    });
    expect(previewPromoteObservationScope).toHaveBeenCalledWith({
      scope: {
        search: undefined,
        status: "observed",
        provider: "tcgdex",
        language: "en",
        setId: "base1",
      },
      promoteAsDraft: false,
      validationAfter: null,
    });
  });

  it("passes only a literal true promote-as-draft choice and the validation cursor to the read-only preview", async () => {
    const validation = {
      promoteAsDraft: true,
      pageLimit: 100,
      coveredObservationIds: ["obs_1"],
      coverage: "complete",
      continuation: null,
      diagnostics: [
        {
          observationId: "obs_1",
          code: "display-identity-unresolvable",
          path: "displayIdentity",
          diagnosticText: "No display template targets this item.",
          blocking: false,
          displayIdentity: {
            missingTokens: ["template"],
            templateKey: null,
            templateTargetKind: null,
            templateTargetId: null,
            templateReason: "no-targeted-template",
          },
        },
      ],
    };
    const previewPromoteObservations = vi.fn(async () => ({
      matched: 1,
      eligible: 1,
      terminal: 0,
      scope: { search: "", status: "", provider: "", language: "", setId: "" },
      fingerprint: "abc",
      validation,
    }));
    const enqueueBulkReviewJob = vi.fn();
    const services = {
      previewPromoteObservations,
      previewPromoteObservationScope: vi.fn(),
      enqueueBulkReviewJob,
    } as unknown as SourceObservationRouteServices;
    const app = buildApp(services);

    const explicit = await app.request("/source-observations/bulk-promote/preview", {
      method: "POST",
      body: JSON.stringify({ observationIds: ["obs_1"], promoteAsDraft: true, validationAfter: " obs_0 " }),
      headers: { "content-type": "application/json" },
    });
    await app.request("/source-observations/bulk-promote/preview", {
      method: "POST",
      body: JSON.stringify({ observationIds: ["obs_1"], promoteAsDraft: "true" }),
      headers: { "content-type": "application/json" },
    });

    expect(explicit.status).toBe(200);
    await expect(explicit.json()).resolves.toMatchObject({ validation });
    expect(previewPromoteObservations).toHaveBeenNthCalledWith(1, {
      observationIds: ["obs_1"],
      promoteAsDraft: true,
      validationAfter: "obs_0",
    });
    // A string "true" is not the explicit boolean choice: it fails closed.
    expect(previewPromoteObservations).toHaveBeenNthCalledWith(2, {
      observationIds: ["obs_1"],
      promoteAsDraft: false,
      validationAfter: null,
    });
    // The preview route never enqueues or executes anything.
    expect(enqueueBulkReviewJob).not.toHaveBeenCalled();
  });

  it("previews selected Source Observation promotion without using the filter scope", async () => {
    const previewPromoteObservations = vi.fn(async () =>
      promotionPreviewFixture({
        matched: 2,
        eligible: 1,
        terminal: 1,
      }),
    );
    const previewPromoteObservationScope = vi.fn();
    const services = {
      previewPromoteObservations,
      previewPromoteObservationScope,
    } as unknown as SourceObservationRouteServices;
    const app = buildApp(services);

    const response = await app.request("/source-observations/bulk-promote/preview", {
      method: "POST",
      body: JSON.stringify({
        observationIds: [" obs_1 ", "obs_2", "obs_1", " "],
        scope: { status: "observed", source: "tcgdex", language: "en", setId: "base1" },
      }),
      headers: { "content-type": "application/json" },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      matched: 2,
      eligible: 1,
      terminal: 1,
    });
    expect(previewPromoteObservations).toHaveBeenCalledWith({
      observationIds: ["obs_1", "obs_2"],
      promoteAsDraft: false,
      validationAfter: null,
    });
    expect(previewPromoteObservationScope).not.toHaveBeenCalled();
  });
});
