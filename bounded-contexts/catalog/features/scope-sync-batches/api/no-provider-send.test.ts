import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { ResolvedActor } from "@chase-sets/auth-context";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { ProviderAdapterRegistry } from "../../source-observations/api/provider-adapters/registry";
import { previewCatalogSyncProviderParticipation } from "../../source-observations/api/catalog-sync-scope-planner";
import { catalogProviderIntegrationProfileVersions } from "../../source-observations/api/provider-integration-profiles";
import { catalogFixtureTransports } from "../../source-observations/api/providers/catalog-fixture-transports";
import { runCountCaptureRequest } from "../../source-observations/api/providers/count-capture-transport";
import {
  createProviderSendAdmission,
  ProviderSendRequiredError,
  runCatalogProviderWork,
  runCatalogWithoutProviderSends,
  sendCatalogProviderRequest,
  type ProviderSendLedger,
} from "../../source-observations/api/providers/provider-send-admission";
import {
  createScrydexOnePieceProviderAdapter,
  SCRYDEX_LORCANA_SINGLE_CARD_SOURCE_OBSERVATION_IMPORT_UNIT_KEY,
} from "../../source-observations/api/providers/scrydex/adapter";
import type { CountCaptureLifecycle } from "./count-capture-lifecycle";
import { createScopeSyncBatchPlanner } from "./planner";
import { scopeSyncBatchRoutes } from "./route";
import type { ScopeSyncBatchServices } from "./runtime";
import {
  captureCountQuery,
  captureScopeRecordId,
  createCapturePlannerFixture,
  createCaptureReaderFixture,
} from "../tests/count-capture-planner-fixture";

const context: EventStoreContext = {
  tenantId: "tnt_test",
  audit: { performedByUserId: "usr_test", forAccountId: "acc_test" },
};
const admin: ResolvedActor = {
  roleKey: "platform-admin",
  permissions: ["catalog.manage"],
  tenantId: "tnt_test",
  sessionId: "synthetic-session",
  userId: "usr_test",
  accountId: "acc_test",
  membershipId: "synthetic-membership",
};
const scopeRecordId = "ref_test";
const path = "/scope-batches/diagnostics/no-provider-send";
const previewResult = {
  status: "ready",
  confirmAllowed: true,
  planFingerprint: "not-a-diagnostic-token",
  counts: { scopes: 1, readyScopes: 1, blockedScopes: 0, providerUnits: 2 },
  blockers: [],
};

function mount(preview: unknown, actor: ResolvedActor | null = admin, capture?: CountCaptureLifecycle) {
  const app = new Hono<{ Variables: { context: EventStoreContext; actor: ResolvedActor | null } }>();
  app.use("*", async (c, next) => {
    c.set("context", context);
    c.set("actor", actor);
    await next();
  });
  const confirm = vi.fn();
  const services = { preview, confirm } as unknown as ScopeSyncBatchServices;
  app.route("/scope-batches", scopeSyncBatchRoutes(services, capture));
  return { app, confirm };
}

async function post(
  app: ReturnType<typeof mount>["app"],
  body: unknown = { scopeRecordId },
  headers: Record<string, string> = {},
  url = path,
) {
  return app.request(url, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://localhost", ...headers },
    body: JSON.stringify(body),
  });
}

describe("Catalog scope batch no-provider-send diagnostic", () => {
  it("registers exactly one POST handler at the mounted diagnostic path", () => {
    const { app } = mount(vi.fn());
    expect(app.routes.filter((route) => route.method === "POST" && route.path === path)).toHaveLength(1);
  });

  it("plans only the named scope and returns a diagnostic that cannot confirm", async () => {
    const preview = vi.fn(async () => previewResult);
    const { app, confirm } = mount(preview);
    const response = await post(app);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(preview).toHaveBeenCalledWith({ selection: { mode: "ids", scopeRecordIds: [scopeRecordId] }, context });
    const receipt = await response.json();
    expect(receipt).toEqual({
      scopeRecordId,
      diagnostic: "planned-without-provider-send",
      confirmAllowed: false,
      planStatus: "ready",
      counts: previewResult.counts,
      blockerCodes: [],
    });
    // The isolated Hono mount uses its default error mapping, not the host response policy.
    expect((await post(app, receipt, {}, "/scope-batches/confirm")).ok).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
    confirm.mockResolvedValue({ batchId: "synthetic-batch" });
    const ordinary = await post(
      app,
      {
        selection: { mode: "ids", scopeRecordIds: [scopeRecordId] },
        planFingerprint: previewResult.planFingerprint,
      },
      {},
      "/scope-batches/confirm",
    );
    expect(ordinary.status).toBe(202);
    expect(confirm).toHaveBeenCalledOnce();
  });

  it("uses the real batch planner and refuses the real provider participation before transport", async () => {
    const reader = createCaptureReaderFixture();
    const fixture = createCapturePlannerFixture((kind) => reader.read(captureCountQuery(kind)));
    const cached = mount(
      async (input: Parameters<ScopeSyncBatchServices["preview"]>[0]) => (await fixture.planner.resolve(input)).preview,
    );
    const request = { scopeRecordId: captureScopeRecordId };
    const planned = await post(cached.app, request);
    expect(planned.status).toBe(200);
    expect(await planned.json()).toMatchObject({
      ...request,
      confirmAllowed: false,
      diagnostic: "planned-without-provider-send",
      planStatus: "ready",
      counts: { scopes: 1, readyScopes: 1, blockedScopes: 0, providerUnits: 3 },
    });
    expect(reader.countReader.read).toHaveBeenCalledTimes(2);
    expect(reader.cacheStore.write).not.toHaveBeenCalled();

    const fetch = vi.fn<typeof globalThis.fetch>(() => {
      throw new Error("Provider transport must not be called.");
    });
    const adapter = createScrydexOnePieceProviderAdapter({
      credentials: { apiKey: "synthetic-key", teamId: "synthetic-team" },
      fetch,
    });
    const providerAdapterRegistry = new ProviderAdapterRegistry([adapter]);
    const providerProfileVersions = catalogProviderIntegrationProfileVersions.filter(
      ({ providerKey, profileKey }) => providerKey === "scrydex" && profileKey.startsWith("one-piece-"),
    );
    const planner = createScopeSyncBatchPlanner({
      db: fixture.db,
      previewCatalogSyncScope: ({ scope, acceptedScopeMappings = [], includeOperationalGates }) =>
        previewCatalogSyncProviderParticipation({
          scope,
          acceptedScopeMappings,
          includeOperationalGates,
          providerProfileVersions,
          providerAdapterRegistry,
        }),
    });
    const liveRead = mount(
      async (input: Parameters<ScopeSyncBatchServices["preview"]>[0]) => (await planner.resolve(input)).preview,
    );
    const refused = await post(liveRead.app, request);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ ...request, confirmAllowed: false, diagnostic: "provider-send-required" });
    expect(fetch).not.toHaveBeenCalled();
    expect(liveRead.confirm).not.toHaveBeenCalled();
  });

  it("rejects capture, unauthorized access, foreign origin and broad or extra inputs before planning", async () => {
    const preview = vi.fn();
    const capturePreview = vi.fn();
    const capture = { preview: capturePreview } as unknown as CountCaptureLifecycle;
    const { app } = mount(preview, admin, capture);
    for (const [response, status] of [
      [post(mount(preview, null).app), 401],
      [post(mount(preview, { ...admin, roleKey: "seller" }).app), 403],
      [post(mount(preview, { ...admin, permissions: ["catalog.view"] }).app), 403],
      [post(app, undefined, { origin: "https://outside.invalid" }), 403],
      [post(app, undefined, { "sec-fetch-site": "cross-site" }), 403],
      [post(app, undefined, { "x-catalog-count-capture": "1" }), 409],
      [post(app, { scopeRecordIds: [scopeRecordId] }), 400],
      [post(app, { scopeRecordId, planFingerprint: "x" }), 400],
      [post(app, { scopeRecordId: " " }), 400],
    ] as const) {
      expect((await response).status).toBe(status);
    }
    expect(preview).not.toHaveBeenCalled();
    expect(capturePreview).not.toHaveBeenCalled();
  });

  it("does not send, bind, debit, stop, or return a plan when planning attempts a send and swallows the refusal", async () => {
    const network = vi.fn<typeof fetch>();
    const countLedger = { debit: vi.fn(), result: vi.fn(), stop: vi.fn() };
    const sendLedger: ProviderSendLedger = {
      bind: vi.fn(),
      debit: vi.fn(),
      settle: vi.fn(),
      stop: vi.fn(),
    };
    const admission = createProviderSendAdmission({ enabled: true, ledger: sendLedger });
    const preview = async () => {
      await runCatalogProviderWork(admission, async () => {
        try {
          await sendCatalogProviderRequest("scrydex", network, "https://synthetic.invalid/account/v1/usage");
        } catch {
          // An adapter may degrade rather than propagate a transport error.
        }
      });
      return previewResult;
    };
    const { app, confirm } = mount(preview);
    const response = await runCountCaptureRequest(
      { binding: { runId: "synthetic", requestId: "synthetic", phase: "preview" }, ledger: countLedger },
      () => post(app),
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      scopeRecordId,
      confirmAllowed: false,
      diagnostic: "provider-send-required",
    });
    for (const callback of [network, ...Object.values(countLedger), ...Object.values(sendLedger), confirm])
      expect(callback).not.toHaveBeenCalled();
  });

  it("refuses fixture dispatch inside the diagnostic while preserving ordinary and captured preview outside it", async () => {
    const preview = vi.fn(async () => {
      await sendCatalogProviderRequest(
        "mtgjson",
        catalogFixtureTransports.mtgjson,
        "https://mtgjson.com/api/v5/SetList.json",
      );
      return previewResult;
    });
    const captured = vi.fn(async () => ({ capture: "unchanged" }));
    const { app } = mount(preview, admin, { preview: captured } as unknown as CountCaptureLifecycle);
    expect((await post(app)).status).toBe(409);
    const body = { selection: { mode: "ids", scopeRecordIds: [scopeRecordId] } };
    const ordinary = await post(app, body, {}, "/scope-batches/preview");
    expect(await ordinary.json()).toEqual(previewResult);
    const marked = await post(app, body, { "x-catalog-count-capture": "1" }, "/scope-batches/preview");
    expect(await marked.json()).toEqual({ capture: "unchanged" });
    expect(preview).toHaveBeenCalledTimes(2);
  });

  it("refuses the real Scrydex import planner's account usage request before the supplied transport", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 503 }));
    const adapter = createScrydexOnePieceProviderAdapter({
      credentials: { apiKey: "synthetic-key", teamId: "synthetic-team" },
      fetch,
    });
    const { app } = mount(async () => {
      await adapter.planImport({
        unitKey: SCRYDEX_LORCANA_SINGLE_CARD_SOURCE_OBSERVATION_IMPORT_UNIT_KEY,
        scopeKey: "synthetic-scope",
        values: { expansionId: "synthetic-expansion", language: "en" },
      });
      return previewResult;
    });
    expect((await post(app)).status).toBe(409);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["diagnostic first", "ordinary first"] as const)(
    "keeps cold Scrydex readiness independent with %s",
    async (order) => {
      let resolveResponse!: (value: Response) => void;
      const response = new Promise<Response>((resolve) => {
        resolveResponse = resolve;
      });
      const fetch = vi.fn<typeof globalThis.fetch>().mockReturnValue(response);
      const adapter = createScrydexOnePieceProviderAdapter({
        credentials: { apiKey: "synthetic-key", teamId: "synthetic-team" },
        fetch,
        now: () => new Date("2026-01-01T00:00:00Z"),
      });
      const read = () => adapter.getCredentialReadiness();
      const diagnostic = () => runCatalogWithoutProviderSends(read);
      const [first, second] = order === "diagnostic first" ? [diagnostic(), read()] : [read(), diagnostic()];
      const [probe, ordinary] = order === "diagnostic first" ? [first, second] : [second, first];
      resolveResponse(Response.json({ data: {} }));
      await Promise.all([
        expect(probe).rejects.toBeInstanceOf(ProviderSendRequiredError),
        expect(ordinary).resolves.toHaveLength(5),
      ]);
      expect(fetch).toHaveBeenCalledOnce();
      await expect(diagnostic()).resolves.toEqual(await ordinary);
      expect(fetch).toHaveBeenCalledOnce();
    },
  );
});
