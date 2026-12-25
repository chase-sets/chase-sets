import { resolveActorFromSessionId } from "@chase-sets/auth/server";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PricingApiEnv } from "../../../api";
import { createAccountRecommendationRoutes } from "./route";
import type { PricingRecommendationJobStatus, PricingRecommendationServices } from "./runtime";

function pricingActor(
  overrides: Partial<NonNullable<PricingApiEnv["Variables"]["actor"]>> = {},
): NonNullable<PricingApiEnv["Variables"]["actor"]> {
  return {
    sessionId: "ses_1",
    tenantId: "ten_1",
    userId: "usr_1",
    accountId: "acc_1",
    membershipId: "mbr_1",
    roleKey: "owner",
    permissions: ["pricing.view", "pricing.manage"],
    ...overrides,
  };
}

function pricingContext(): EventStoreContext {
  return {
    tenantId: "ten_1" as never,
    audit: {
      performedByUserId: "usr_1" as never,
      forAccountId: "acc_1" as never,
    },
  };
}

function jobSnapshot(overrides: Partial<PricingRecommendationJobStatus> = {}): PricingRecommendationJobStatus {
  return {
    jobId: "job_1",
    jobKind: "apply",
    status: "queued",
    progress: {
      phase: "queued",
      completed: 0,
      total: 1,
      message: "Recommendation job queued.",
    },
    result: null,
    errorMessage: null,
    createdAt: "2026-05-09T00:00:00.000Z",
    startedAt: null,
    completedAt: null,
    updatedAt: "2026-05-09T00:00:00.000Z",
    ...overrides,
  };
}

function createServices(): PricingRecommendationServices {
  return {
    publishRecommendation: vi.fn(async () => ({
      recommendationId: "rec_1",
      accountId: "acc_1",
      status: "proposed",
      recommendedListAmount: 16.5,
      recommendationReason: "Command-owned guidance.",
      publishedAt: "2026-05-09T01:00:00.000Z",
      version: 2,
    })),
    enqueueRecommendationJob: vi.fn(async (params) => ({
      ...jobSnapshot({ jobId: `job_${params.action}` }),
      // The kind workers look for. Callers read the action.
      jobKind: params.action === "apply" ? "apply-approved" : params.action,
      payload: params,
    })),
    listAccountRecommendations: vi.fn(async () => ({ items: [], total: 0 })),
    getAccountRecommendation: vi.fn(async () => null),
    getRecommendationJob: vi.fn(async () => jobSnapshot()),
    listRecommendationJobEvents: vi.fn(async () => []),
    waitForRecommendationJobEvents: vi.fn(async () => undefined),
  } as unknown as PricingRecommendationServices;
}

function buildApp(services = createServices(), actor = pricingActor()) {
  const app = new Hono<PricingApiEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", actor);
    c.set("context", pricingContext());
    await next();
  });
  app.route("/account", createAccountRecommendationRoutes(services));
  return app;
}

describe("pricing recommendation API routes", () => {
  describe("applying at the prices the seller was shown", () => {
    const price = {
      recommendationId: "rec_1",
      priceAmount: "17.99",
      priceCurrencyCode: "USD",
      currentPriceAmount: "20.00",
    };
    const newListing = { ...price, recommendationId: "rec_2", currentPriceAmount: null };
    const apply = (services: PricingRecommendationServices, body: unknown) =>
      buildApp(services).request("/account/recommendations/apply", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    it("hands them to the job", async () => {
      const services = createServices();
      const recommendationIds = ["rec_1", "rec_2"];
      const approvedPrices = [price, newListing];
      expect((await apply(services, { recommendationIds, approvedPrices })).status).toBe(202);
      expect(services.enqueueRecommendationJob).toHaveBeenCalledExactlyOnceWith(
        { action: "apply", accountId: expect.any(String), recommendationIds, approvedPrices },
        expect.anything(),
      );
    });

    it.each([
      ["no prices", undefined],
      ["something else than a list", price],
      ["nothing that can be read", [null, "rec_1"]],
      ["no suggested price", [{ ...price, priceAmount: "" }]],
      ["a suggested price that is no amount", [{ ...price, priceAmount: "about 18" }]],
      ["no currency", [{ ...price, priceCurrencyCode: undefined }]],
      ["no listing price", [{ ...price, currentPriceAmount: undefined }]],
      ["an empty listing price", [{ ...price, currentPriceAmount: "" }]],
      ["a price for another recommendation only", [newListing]],
    ])("asks for them when the request has %s", async (_case, approvedPrices) => {
      const services = createServices();
      const response = await apply(services, { recommendationIds: ["rec_1"], approvedPrices });
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: {
          code: "validation_failed",
          message: "Reload the page, check the prices, then apply again.",
        },
      });
      expect(services.enqueueRecommendationJob).not.toHaveBeenCalled();
    });

    it("refuses the whole request when one of its recommendations has no price", async () => {
      const services = createServices();
      const body = { recommendationIds: ["rec_1", "rec_2"], approvedPrices: [price] };
      expect((await apply(services, body)).status).toBe(400);
      expect(services.enqueueRecommendationJob).not.toHaveBeenCalled();
    });
  });

  describe("asking for many recommendations at once", () => {
    const ids = (count: number) => Array.from({ length: count }, (_, index) => `rec_${index}`);
    const prices = (count: number) =>
      ids(count).map((recommendationId) => ({
        recommendationId,
        priceAmount: "17.99",
        priceCurrencyCode: "USD",
        currentPriceAmount: "20.00",
      }));
    const send = (services: PricingRecommendationServices, action: string, body: unknown) =>
      buildApp(services).request(`/account/recommendations/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    it.each([
      ["apply", { recommendationIds: ids(250), approvedPrices: prices(250) }],
      ["dismiss", { recommendationIds: ids(250) }],
    ])("takes as many to %s as one page of the list can hold", async (action, body) => {
      expect((await send(createServices(), action, body)).status).toBe(202);
    });

    it.each([
      ["ids to apply", "apply", { recommendationIds: ids(251), approvedPrices: prices(251) }],
      ["prices", "apply", { recommendationIds: ids(1), approvedPrices: prices(251) }],
      ["ids to dismiss", "dismiss", { recommendationIds: ids(251) }],
    ])("refuses more %s than that", async (_case, action, body) => {
      const services = createServices();
      const response = await send(services, action, body);
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: { code: "validation_failed", message: "Choose up to 250 recommendations at a time." },
      });
      expect(services.enqueueRecommendationJob).not.toHaveBeenCalled();
    });
  });

  it("denies every recommendation mutation for a resolved unverified owner without invoking its service", async () => {
    const actor = await resolvePricingActor("owner", false);
    const services = createServices();
    const app = buildApp(services, actor);
    expect((await app.request("/account/recommendations")).status).toBe(200);
    for (const path of ["rec_synthetic/publish", "refresh", "apply", "dismiss"]) {
      expect(
        (
          await app.request("/account/recommendations/" + path, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ recommendationIds: ["rec_synthetic"] }),
          })
        ).status,
      ).toBe(403);
    }
    expect(services.publishRecommendation).not.toHaveBeenCalled();
    expect(services.enqueueRecommendationJob).not.toHaveBeenCalled();
  });
  it("returns the command-owned publish snapshot with the write receipt fields", async () => {
    const services = createServices();
    const response = await buildApp(services).fetch(
      new Request("http://pricing.test/account/recommendations/rec_1/publish", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          recommendedListAmount: 16.5,
          reason: "Command-owned guidance.",
          publishedAt: "2026-05-09T01:00:00.000Z",
        }),
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      id: "rec_1",
      version: 2,
      recommendation: {
        recommendationId: "rec_1",
        accountId: "acc_1",
        status: "proposed",
        recommendedListAmount: 16.5,
        recommendationReason: "Command-owned guidance.",
        publishedAt: "2026-05-09T01:00:00.000Z",
        version: 2,
      },
    });
  });

  it.each([
    ["refresh", "/account/recommendations/refresh", {}],
    [
      "apply",
      "/account/recommendations/apply",
      {
        recommendationIds: ["rec_1"],
        approvedPrices: [
          { recommendationId: "rec_1", priceAmount: "17.99", priceCurrencyCode: "USD", currentPriceAmount: "20.00" },
        ],
      },
    ],
    ["dismiss", "/account/recommendations/dismiss", { recommendationIds: ["rec_1"] }],
  ])("returns the durable job snapshot for %s writes", async (action, path, body) => {
    const services = createServices();
    const response = await buildApp(services).fetch(
      new Request(`http://pricing.test${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    );

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toMatchObject({
      jobId: `job_${action}`,
      jobKind: action,
      status: "queued",
      progress: {
        phase: "queued",
        message: "Recommendation job queued.",
      },
    });
  });
});

async function resolvePricingActor(roleKey: string, verified = true, accountId = "acc_synthetic_pricing") {
  const services = {
    sessions: {
      readAuthenticatedSession: vi.fn(async () => ({
        state: {
          id: "ses_synthetic_pricing",
          userId: "usr_synthetic_pricing",
          accountId,
          availableAccountIds: [accountId],
          authenticationMethod: "password",
          status: "active",
          expiresAt: "2099-01-01T00:00:00.000Z",
        },
        authenticatedAt: "2026-09-01T00:00:00.000Z",
      })),
      getSession: vi.fn(async () => null),
    },
    identity: {
      getActiveMembershipForUserAccount: vi.fn(async () => ({
        membership_id: "mbr_synthetic_pricing",
        user_id: "usr_synthetic_pricing",
        account_id: accountId,
        role_key: roleKey,
        role_permissions: [],
        status: "active",
      })),
      getUser: vi.fn(async () => ({
        primary_email: "synthetic-pricing@example.test",
        contact_methods: [
          {
            type: "email",
            value: "synthetic-pricing@example.test",
            verifiedAt: verified ? "2026-09-01T00:00:00.000Z" : null,
          },
        ],
        social_login_links: [],
      })),
    },
  } as unknown as Parameters<typeof resolveActorFromSessionId>[0];
  const actor = await resolveActorFromSessionId(services, "ses_synthetic_pricing");
  expect(actor).not.toBeNull();
  return actor!;
}
