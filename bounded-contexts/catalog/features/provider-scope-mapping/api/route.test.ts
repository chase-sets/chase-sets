import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { AccountId, TenantId, UserId } from "@chase-sets/primitives/typed-ids";
import type { CatalogAuthoringEnv } from "../../../support/authoring-support/api";
import { CatalogDomainError } from "../../../support/runtime-support/common";
import { CATALOG_PROVIDER_SCOPE_MAPPING_STREAM_PREFIX } from "../domain/domain";
import { parseProviderScopeMappingReviewInput, providerScopeMappingRoutes } from "./route";
import type { ProviderScopeMappingServices } from "./runtime";
import type { UnmappedScopeInboxReadModel, ScopeCoverageMatrix } from "./scope-coverage-admin-contracts";
import { buildScopeCoverageMatrix, mapProviderScopeMappingCandidate } from "./scope-coverage-admin-contracts";
import type { ProviderScopeMappingRow } from "../read-model/queries";

const context: EventStoreContext = {
  tenantId: "tnt_test" as TenantId,
  audit: {
    performedByUserId: "usr_reviewer" as UserId,
    forAccountId: "acc_test" as AccountId,
  },
};

const manageActor: CatalogAuthoringEnv["Variables"]["actor"] = {
  permissions: ["catalog.view", "catalog.manage"],
};
const viewOnlyActor: CatalogAuthoringEnv["Variables"]["actor"] = {
  permissions: ["catalog.view"],
};

function emptyInbox(): UnmappedScopeInboxReadModel {
  return {
    schemaVersion: "catalog-scope-coverage-v1",
    generatedAt: "2026-07-13T00:00:00.000Z",
    groups: [],
    counts: { totalGroups: 0, totalCandidates: 0, highConfidenceCandidates: 0 },
  };
}

function emptyMatrix(scopeRecordId: string): ScopeCoverageMatrix {
  return {
    schemaVersion: "catalog-scope-coverage-v1",
    generatedAt: "2026-07-13T00:00:00.000Z",
    scopeRecordId,
    scopeName: "Paldean Fates",
    productDomain: "pokemon",
    scopeKind: "expansion",
    officialSetCode: "PAF",
    releaseDate: "2024-01-26",
    lifecycleStatus: "active",
    providers: [],
  };
}

function servicesStub(overrides: Partial<ProviderScopeMappingServices> = {}): ProviderScopeMappingServices {
  return {
    commandHandler: commandHandlerStub("proposed"),
    listAcceptedMappingsByScopeRecord: vi.fn().mockResolvedValue([]),
    listAcceptedMappingsByProviderUnit: vi.fn().mockResolvedValue([]),
    getMapping: vi.fn().mockResolvedValue(null),
    getUnmappedScopeInbox: vi.fn().mockResolvedValue(emptyInbox()),
    getScopeCoverageMatrix: vi.fn().mockResolvedValue(emptyMatrix("ref_expansion_paldean_fates")),
    countItemsWithProductId: vi.fn().mockResolvedValue(0),
    projectors: [],
    ...overrides,
  };
}

function commandHandlerStub(reviewStatus: string) {
  return vi.fn().mockResolvedValue({
    state: { reviewStatus },
    version: 2,
    newEvents: [],
    storedEvents: [],
  });
}

function handled(reviewStatus: string, version: number, events: readonly string[]) {
  return vi.fn().mockResolvedValue({
    state: { reviewStatus },
    version,
    newEvents: events.map((name) => ({ type: `catalog.provider-scope-mapping.${name}` })),
    storedEvents: [],
  });
}

function buildApp(
  services: ProviderScopeMappingServices,
  actor: CatalogAuthoringEnv["Variables"]["actor"] = manageActor,
) {
  const app = new Hono<CatalogAuthoringEnv>();
  app.use("/provider-scope-mappings/*", async (c, next) => {
    c.set("actor", actor);
    c.set("context", context);
    await next();
  });
  app.route("/provider-scope-mappings", providerScopeMappingRoutes(services));
  return app;
}

describe("Provider Scope Mapping review route", () => {
  it("returns the unmapped-scope inbox for catalog.view operators", async () => {
    const getUnmappedScopeInbox = vi.fn().mockResolvedValue(emptyInbox());
    const app = buildApp(servicesStub({ getUnmappedScopeInbox }), viewOnlyActor);

    const response = await app.request("/provider-scope-mappings/inbox?limit=25&productDomain=pokemon");

    expect(response.status).toBe(200);
    expect(getUnmappedScopeInbox).toHaveBeenCalledWith({ limit: 25, productDomain: "pokemon" });
  });

  it("returns 404 when the coverage matrix scope record does not exist", async () => {
    const getScopeCoverageMatrix = vi.fn().mockResolvedValue(null);
    const app = buildApp(servicesStub({ getScopeCoverageMatrix }), viewOnlyActor);

    const response = await app.request("/provider-scope-mappings/coverage/ref_missing");

    expect(response.status).toBe(404);
  });

  it("returns the coverage matrix for a known scope record", async () => {
    const matrix = emptyMatrix("ref_expansion_paldean_fates");
    const getScopeCoverageMatrix = vi.fn().mockResolvedValue(matrix);
    const app = buildApp(servicesStub({ getScopeCoverageMatrix }), viewOnlyActor);

    const response = await app.request("/provider-scope-mappings/coverage/ref_expansion_paldean_fates");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(matrix);
  });

  it("serializes every accepted unit mapping from the real builder", async () => {
    const mappingRows: ProviderScopeMappingRow[] = ["set", "sealed", "card"].map((unit, index) => ({
      mapping_id: `map_${unit}`,
      scope_record_id: "ref_expansion_paldean_fates",
      provider_key: "scrydex",
      unit_key: unit,
      product_line_id: `pokemon-${unit}`,
      series_id: `series-${unit}`,
      set_id: `set-${unit}`,
      set_name: `Paldean Fates ${unit}`,
      language_coordinates: { languageCode: "en", providerLocale: `en-${unit}` },
      confidence: "exact",
      review_status: index === 0 ? "auto-accepted" : "accepted",
      provenance: { source: "option-sync", sourceId: `source-${unit}` },
      evidence: { unit },
      last_actor: "usr_reviewer",
      last_reason: null,
      policy_version: "provider-scope-mapping-v1",
      proposed_at: "2026-07-01T00:00:00.000Z",
      reviewed_at: "2026-07-02T00:00:00.000Z",
      updated_at: `2026-07-0${index + 3}T00:00:00.000Z`,
    }));
    const commandHandler = commandHandlerStub("accepted");
    const getScopeCoverageMatrix: ProviderScopeMappingServices["getScopeCoverageMatrix"] = (scopeRecordId) =>
      buildScopeCoverageMatrix({
        generatedAt: "2026-07-13T00:00:00.000Z",
        scope: {
          scope_record_id: scopeRecordId,
          product_domain: "pokemon",
          scope_kind: "expansion",
          name: "Paldean Fates",
          official_set_code: "PAF",
          release_date: "2024-01-26",
          lifecycle_status: "active",
        },
        mappingRows,
        loadSyncStatus: async () => ({ totalObservations: 7, promotedObservations: 2 }),
      });
    const app = buildApp(servicesStub({ getScopeCoverageMatrix, commandHandler }), viewOnlyActor);
    const fetch = vi.fn().mockRejectedValue(new Error("Provider fetch denied in coverage tests."));
    vi.stubGlobal("fetch", fetch);
    try {
      const response = await app.request("/provider-scope-mappings/coverage/ref_expansion_paldean_fates");

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        ...emptyMatrix("ref_expansion_paldean_fates"),
        providers: [
          {
            providerKey: "scrydex",
            unitKey: "set",
            state: "settled",
            mapping: mapProviderScopeMappingCandidate(mappingRows[0]),
            acceptedMappings: [mappingRows[2], mappingRows[1], mappingRows[0]].map(mapProviderScopeMappingCandidate),
            unitsWithoutMapping: [],
            mappings: [mappingRows[2], mappingRows[1], mappingRows[0]].map(mapProviderScopeMappingCandidate),
            syncedObservations: 7,
            promotedObservations: 2,
          },
        ],
      });
      expect(fetch).not.toHaveBeenCalled();
      expect(commandHandler).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("refuses coverage reads for an actor without catalog.view", async () => {
    const getScopeCoverageMatrix = vi.fn().mockResolvedValue(emptyMatrix("ref_expansion_paldean_fates"));
    const commandHandler = commandHandlerStub("accepted");
    const app = buildApp(servicesStub({ getScopeCoverageMatrix, commandHandler }), { permissions: [] });

    const response = await app.request("/provider-scope-mappings/coverage/ref_expansion_paldean_fates");

    expect(response.status).toBe(403);
    expect(getScopeCoverageMatrix).not.toHaveBeenCalled();
    expect(commandHandler).not.toHaveBeenCalled();
  });

  it("dispatches AcceptProviderScopeMapping per mapping id and returns the committed snapshot", async () => {
    const commandHandler = commandHandlerStub("accepted");
    const app = buildApp(servicesStub({ commandHandler }));

    const response = await app.request("/provider-scope-mappings/commands", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ intent: "accept", mappingIds: ["map_a", "map_b"] }),
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as { intent: string; count: number };
    expect(body.intent).toBe("accept");
    expect(body.count).toBe(2);
    expect(commandHandler).toHaveBeenCalledTimes(2);
    expect(commandHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        streamId: `${CATALOG_PROVIDER_SCOPE_MAPPING_STREAM_PREFIX}map_a`,
        command: { type: "AcceptProviderScopeMapping", actor: "usr_reviewer", reason: null },
        context,
      }),
    );
  });

  it("accepts only what still waits when asked to, and refuses a flag that is not a boolean", async () => {
    const commandHandler = commandHandlerStub("rejected");
    const app = buildApp(servicesStub({ commandHandler }));
    const accept = (waitingOnly: unknown) =>
      app.request("/provider-scope-mappings/commands", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ intent: "accept", mappingIds: ["map_a"], waitingOnly }),
      });

    expect((await accept("true")).ok).toBe(false);
    const empty = await app.request("/provider-scope-mappings/commands", { method: "POST", body: "null" });
    expect(empty.status).toBe(400);
    expect(() =>
      parseProviderScopeMappingReviewInput({ intent: "accept", mappingIds: ["map_a"], waitingOnly: "true" }),
    ).toThrow(CatalogDomainError);
    expect(commandHandler).not.toHaveBeenCalled();

    const response = await accept(true);
    expect(await response.json()).toMatchObject({ applied: [{ mappingId: "map_a", reviewStatus: "rejected" }] });
    expect(commandHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        command: { type: "AcceptProviderScopeMapping", actor: "usr_reviewer", reason: null, waitingOnly: true },
      }),
    );
  });

  it("dispatches RejectProviderScopeMapping with the operator reason", async () => {
    const commandHandler = commandHandlerStub("rejected");
    const app = buildApp(servicesStub({ commandHandler }));

    const response = await app.request("/provider-scope-mappings/commands", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ intent: "reject", mappingIds: ["map_a"], reason: "Wrong expansion" }),
    });

    expect(response.status).toBe(200);
    expect(commandHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        command: { type: "RejectProviderScopeMapping", actor: "usr_reviewer", reason: "Wrong expansion" },
      }),
    );
  });

  it("dispatches RevokeProviderScopeMapping with the operator reason", async () => {
    const commandHandler = commandHandlerStub("revoked");
    const app = buildApp(servicesStub({ commandHandler }));

    const response = await app.request("/provider-scope-mappings/commands", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ intent: "revoke", mappingIds: ["map_a"], reason: "Provider retired the set" }),
    });

    expect(response.status).toBe(200);
    expect(commandHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        command: { type: "RevokeProviderScopeMapping", actor: "usr_reviewer", reason: "Provider retired the set" },
      }),
    );
  });

  it("rejects a reject command without a reason", async () => {
    const commandHandler = commandHandlerStub("proposed");
    const app = buildApp(servicesStub({ commandHandler }));

    const response = await app.request("/provider-scope-mappings/commands", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ intent: "reject", mappingIds: ["map_a"] }),
    });

    expect(response.status).toBe(400);
    expect(commandHandler).not.toHaveBeenCalled();
  });

  it("rejects an unknown command intent", async () => {
    const app = buildApp(servicesStub());

    const response = await app.request("/provider-scope-mappings/commands", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ intent: "promote", mappingIds: ["map_a"] }),
    });

    expect(response.status).toBe(400);
  });

  it("denies review commands for catalog.view-only operators", async () => {
    const commandHandler = commandHandlerStub("proposed");
    const app = buildApp(servicesStub({ commandHandler }), viewOnlyActor);

    const response = await app.request("/provider-scope-mappings/commands", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ intent: "accept", mappingIds: ["map_a"] }),
    });

    expect(response.status).toBe(403);
    expect(commandHandler).not.toHaveBeenCalled();
  });

  it("proposes a manual mapping and leaves it pending review by default", async () => {
    const commandHandler = commandHandlerStub("proposed");
    const app = buildApp(servicesStub({ commandHandler }));

    const response = await app.request("/provider-scope-mappings/propose", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        scopeRecordId: "ref_expansion_paldean_fates",
        providerKey: "tcgdex",
        unitKey: "pokemon-card-import",
        coordinates: { setId: "sv4-5", setName: "Paldean Fates" },
      }),
    });

    expect(response.status).toBe(201);
    expect(commandHandler).toHaveBeenCalledTimes(1);
    expect(commandHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        command: expect.objectContaining({
          type: "CorrectProviderScopeMapping",
          accept: false,
          actor: "usr_reviewer",
        }),
      }),
    );
  });

  it("proposes and immediately accepts a manual mapping when autoAccept is set", async () => {
    const commandHandler = handled("accepted", 2, ["proposed", "accepted"]);
    const app = buildApp(servicesStub({ commandHandler }));

    const response = await app.request("/provider-scope-mappings/propose", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        scopeRecordId: "ref_expansion_paldean_fates",
        providerKey: "tcgdex",
        unitKey: "pokemon-card-import",
        coordinates: { setId: "sv4-5" },
        autoAccept: true,
      }),
    });

    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ reviewStatus: "accepted", changed: true, replaced: false });
    expect(commandHandler).toHaveBeenCalledTimes(1);
    expect(commandHandler.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        command: expect.objectContaining({ type: "CorrectProviderScopeMapping", accept: true }),
      }),
    );
  });

  it("says that a mapping was replaced and how many Items keep a product id, or that nothing changed", async () => {
    const countItemsWithProductId = vi.fn().mockResolvedValue(125);
    const send = (commandHandler: ReturnType<typeof handled>) =>
      buildApp(servicesStub({ commandHandler, countItemsWithProductId })).request("/provider-scope-mappings/propose", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          scopeRecordId: "ref_set",
          providerKey: "tcgplayer",
          unitKey: "tcgplayer:one-piece:single-card:source-observation-import",
          coordinates: { setName: "OP01: Romance Dawn" },
          autoAccept: true,
        }),
      });
    expect(await (await send(handled("accepted", 5, ["proposed", "accepted"]))).json()).toMatchObject({
      changed: true,
      replaced: true,
      itemsWithProductId: 125,
    });
    expect(countItemsWithProductId).toHaveBeenCalledWith("ref_set", "tcgplayer");
    countItemsWithProductId.mockClear();
    expect(await (await send(handled("accepted", 5, []))).json()).toMatchObject({
      reviewStatus: "accepted",
      changed: false,
      replaced: false,
      itemsWithProductId: 0,
    });
    expect(countItemsWithProductId).not.toHaveBeenCalled();
  });

  it.each(["false", {}, 1])("refuses %j as autoAccept instead of reading it as yes", async (autoAccept) => {
    const commandHandler = commandHandlerStub("accepted");
    const response = await buildApp(servicesStub({ commandHandler })).request("/provider-scope-mappings/propose", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        scopeRecordId: "ref_set",
        providerKey: "tcgplayer",
        unitKey: "cards",
        coordinates: { setName: "OP01" },
        autoAccept,
      }),
    });
    expect(response.ok).toBe(false);
    expect(commandHandler).not.toHaveBeenCalled();
  });

  it("rejects a manual proposal missing required fields", async () => {
    const commandHandler = commandHandlerStub("proposed");
    const app = buildApp(servicesStub({ commandHandler }));

    const response = await app.request("/provider-scope-mappings/propose", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scopeRecordId: "ref_expansion_paldean_fates" }),
    });

    expect(response.status).toBe(400);
    expect(commandHandler).not.toHaveBeenCalled();
  });

  it("denies manual proposals for catalog.view-only operators", async () => {
    const commandHandler = commandHandlerStub("proposed");
    const app = buildApp(servicesStub({ commandHandler }), viewOnlyActor);

    const response = await app.request("/provider-scope-mappings/propose", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        scopeRecordId: "ref_expansion_paldean_fates",
        providerKey: "tcgdex",
        unitKey: "pokemon-card-import",
        coordinates: { setId: "sv4-5" },
      }),
    });

    expect(response.status).toBe(403);
    expect(commandHandler).not.toHaveBeenCalled();
  });
});
