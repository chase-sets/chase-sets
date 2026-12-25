import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { CollectionsApiEnv } from "../../../api";
import { createSavedListRecoveryRoutes } from "./recovery-route";
import { SavedListRecoveryError } from "./recovery-runtime";
import { SavedListAuthorizationError } from "./runtime";
import { savedListCanonicalIdentifier } from "./anonymous-owner";
import { createCollectionsApiClient } from "./client";
import { createCollectionsRequestApiClient } from "./request-client";
import type { SavedListRecoveryServices } from "./recovery-runtime";
import type { EventStoreContext } from "@chase-sets/event-core/storage";

describe("recovery-route-authority-and-callers", () => {
  it("rejects missing, unauthorized, and switched-before-admission callers without reading or commanding", async () => {
    const services: SavedListRecoveryServices = {
      get: vi.fn(),
      list: vi.fn(),
      prepare: vi.fn(),
      confirm: vi.fn(),
      beginSend: vi.fn(),
      apply: vi.fn(),
      expire: vi.fn(),
      reserveAnonymous: vi.fn(),
    };
    const guest = createSavedListRecoveryRoutes(services);
    expect((await guest.request("/account/list-operations")).status).toBe(401);
    expect((await guest.request("/account/list-operations/slo_test")).status).toBe(401);
    const app = new Hono<CollectionsApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", { accountId: "acc_other", permissions: ["accounts.view"] });
      c.set("context", {
        tenantId: "tnt_test" as never,
        audit: { performedByUserId: "usr_test" as never, forAccountId: "acc_original" as never },
      });
      await next();
    });
    app.route("/", createSavedListRecoveryRoutes(services));
    expect((await app.request("/account/list-operations")).status).toBe(401);
    expect(services.get).not.toHaveBeenCalled();
    expect(services.list).not.toHaveBeenCalled();
    expect(services.apply).not.toHaveBeenCalled();
  });
  it("composes receipt-only GETs through the actual client interface and captures admission Account", async () => {
    let accountId = "acc_one";
    let admittedContext: {
      tenantId: EventStoreContext["tenantId"];
      audit: {
        performedByUserId: EventStoreContext["audit"]["performedByUserId"];
        forAccountId: EventStoreContext["audit"]["forAccountId"];
      };
    };
    const get = vi.fn<SavedListRecoveryServices["get"]>(async (_id, context) => {
      accountId = "acc_two";
      admittedContext.audit.forAccountId = "acc_two" as never;
      expect(context.audit.forAccountId).toBe("acc_one");
      expect(context).not.toBe(admittedContext);
      return null;
    });
    const list = vi.fn<SavedListRecoveryServices["list"]>(async (_page, context) => {
      expect(context.audit.forAccountId).toBe(accountId);
      return { items: [], nextCursor: null };
    });
    const service: SavedListRecoveryServices = {
      get,
      list,
      prepare: vi.fn(),
      confirm: vi.fn(),
      beginSend: vi.fn(),
      apply: vi.fn(),
      expire: vi.fn(),
      reserveAnonymous: vi.fn(),
    };
    const app = new Hono<CollectionsApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", { accountId, permissions: ["accounts.view"] });
      admittedContext = {
        tenantId: "tnt_test" as never,
        audit: { performedByUserId: "usr_test" as never, forAccountId: accountId as never },
      };
      c.set("context", admittedContext);
      await next();
    });
    app.route("/api/collections", createSavedListRecoveryRoutes(service));
    const client = createCollectionsApiClient({ fetch: async (input, init) => app.request(String(input), init) });
    expect(await client.getSavedListRecovery("slo_test")).toBeNull();
    expect(await client.listSavedListRecovery()).toEqual({ items: [], nextCursor: null });
    expect(get).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledTimes(1);
    expect(service.apply).not.toHaveBeenCalled();
    expect(service.prepare).not.toHaveBeenCalled();
    const { get: _get, ...missingCaller } = service;
    // @ts-expect-error A recovery caller cannot omit the actual receipt reader contract.
    const rejectedCaller: SavedListRecoveryServices = missingCaller;
    expect("get" in rejectedCaller).toBe(false);
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) =>
      app.request(new URL(String(input)).pathname, init),
    );
    try {
      accountId = "acc_one";
      const requestClient = createCollectionsRequestApiClient(new Request("http://synthetic.invalid/account"));
      expect(await requestClient.getSavedListRecovery("slo_test")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
    get.mockRejectedValueOnce(new Error("synthetic_cookie_secret_snapshot_error_marker"));
    const response = await app.request("/api/collections/account/list-operations/slo_test");
    expect(await response.text()).not.toContain("synthetic_cookie_secret_snapshot_error_marker");
  });
});

describe("recovery-route error answers", () => {
  const failing = (error: unknown) => async (): Promise<never> => {
    throw error;
  };
  function recoveryApp(service: () => Promise<never>) {
    const app = new Hono<CollectionsApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", { accountId: "acc_one", permissions: ["accounts.view"] });
      c.set("context", {
        tenantId: "tnt_test" as never,
        audit: { performedByUserId: "usr_test" as never, forAccountId: "acc_one" as never },
      });
      await next();
    });
    app.route(
      "/",
      createSavedListRecoveryRoutes({
        get: service,
        list: service,
        prepare: service,
        confirm: service,
        beginSend: service,
        apply: service,
        expire: service,
        reserveAnonymous: service,
      }),
    );
    return app;
  }
  const base = "/account/list-operations";
  const writes = [
    base,
    `${base}/slo_1/confirm`,
    `${base}/slo_1/begin-send`,
    `${base}/slo_1/apply`,
    `${base}/anonymous`,
  ];
  const post = (body: string) => ({ method: "POST", headers: { "content-type": "application/json" }, body });

  it.each(writes)("answers 400 for a body %s cannot read", async (path) => {
    const service = vi.fn(failing(new Error("synthetic_unexpected_call")));
    const app = recoveryApp(service);
    for (const body of ["", "{", "null", "[]", "7"]) {
      const response = await app.request(path, post(body));
      expect(response.status, body).toBe(400);
      expect(await response.json()).toEqual({ error: { code: "saved-list-recovery-invalid-request" } });
    }
    expect(service).not.toHaveBeenCalled();
  });

  it("answers 500 without details when a service fails for a reason other than the request", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const app = recoveryApp(failing(new Error("synthetic_database_failure")));
    for (const response of [
      await app.request(base),
      await app.request(`${base}/slo_1`),
      ...(await Promise.all(writes.map((path) => app.request(path, post("{}"))))),
    ]) {
      expect(response.status).toBe(500);
      expect(await response.text()).not.toContain("synthetic_database_failure");
    }
    log.mockRestore();
  });

  it("keeps the answers for refused requests", async () => {
    let canonical: unknown;
    try {
      savedListCanonicalIdentifier(" padded ");
    } catch (error) {
      canonical = error;
    }
    for (const [error, status, code] of [
      [new SavedListAuthorizationError(), 400, "invalid-request"],
      [canonical, 400, "invalid-request"],
      [new SavedListRecoveryError("not-found"), 404, "not-found"],
      [new SavedListRecoveryError("expired"), 410, "expired"],
      [new SavedListRecoveryError("conflict"), 409, "conflict"],
      [new SavedListRecoveryError("disabled"), 503, "disabled"],
    ] as const) {
      const response = await recoveryApp(failing(error)).request(`${base}/slo_1`);
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ error: { code: `saved-list-recovery-${code}` } });
    }
  });
});
