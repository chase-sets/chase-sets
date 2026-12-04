import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { ResolvedActor } from "@chase-sets/auth-context";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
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
import { scopeSyncBatchRoutes } from "./route";
import type { ScopeSyncBatchServices } from "./runtime";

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

function post(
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
  it("plans only the named scope and returns a diagnostic that cannot confirm", async () => {
    const preview = vi.fn(async () => previewResult);
    const { app, confirm } = mount(preview);
    const response = await post(app);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(preview).toHaveBeenCalledWith({ selection: { mode: "ids", scopeRecordIds: [scopeRecordId] }, context });
    expect(await response.json()).toEqual({
      scopeRecordId,
      diagnostic: "planned-without-provider-send",
      confirmAllowed: false,
      planStatus: "ready",
      counts: previewResult.counts,
      blockerCodes: [],
    });
    expect(confirm).not.toHaveBeenCalled();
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
      const response = Promise.withResolvers<Response>();
      const fetch = vi.fn<typeof globalThis.fetch>().mockReturnValue(response.promise);
      const adapter = createScrydexOnePieceProviderAdapter({
        credentials: { apiKey: "synthetic-key", teamId: "synthetic-team" },
        fetch,
        now: () => new Date("2026-01-01T00:00:00Z"),
      });
      const read = () => adapter.getCredentialReadiness();
      const diagnostic = () => runCatalogWithoutProviderSends(read);
      const [first, second] = order === "diagnostic first" ? [diagnostic(), read()] : [read(), diagnostic()];
      const [probe, ordinary] = order === "diagnostic first" ? [first, second] : [second, first];
      response.resolve(Response.json({ data: {} }));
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
