import { resolveActorFromSessionId } from "@chase-sets/auth/server";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { PricingApiEnv } from "../../../api";
import { createRepricingActivityRoutes } from "./activity-route";
import { repricingActivityFilters } from "./activity";
import type { RepricingPolicyRecord } from "../../repricing-policies/read-model/queries";

function buildApp(
  accountId = "account-a",
  permissions = ["pricing.view"],
  authenticated = true,
  resolvedActor?: NonNullable<Awaited<ReturnType<typeof resolveActorFromSessionId>>>,
) {
  const services: Parameters<typeof createRepricingActivityRoutes>[0] = {
    getAccountRepricingPolicy: vi.fn(
      async (account: string, policyId: string): Promise<RepricingPolicyRecord | null> =>
        policyId === `policy-${account.at(-1)}`
          ? {
              policyId,
              sellerAccountId: account,
              name: "Policy",
              status: "active",
              scope: { kind: "all-listings" },
              excludedListingIds: [],
              rules: [],
              maxChangesPerDay: 10,
              createdAt: "2026-09-16T00:00:00.000Z",
              updatedAt: "2026-09-16T00:00:00.000Z",
            }
          : null,
    ),
    activity: vi.fn(async ({ accountId: account, policyId }) => ({
      rows: [
        {
          listingId: `listing-${account}`,
          listing: { status: "found" as const, title: "Air Balloon", subtitle: null, productSummary: "Form: Raw" },
          evaluationId: "evaluation-a",
          policyId,
          productKey: { catalogItemId: "catalog-a", productId: "product-a" },
          evaluatedAt: "2026-09-16T00:00:00.000Z",
          trace: {
            listingId: `listing-${account}`,
            currentPriceAmount: "10.00",
            targetPriceAmount: "5.00",
            ruleIndex: 0,
            anchor: null,
            exhaustedAnchors: [],
            clamps: { floor: true, ceiling: false, maxMove: false },
            flags: [],
            outcome: "changed" as const,
            skipReason: null,
          },
          floorBindingSince: null,
          frozenUntil: null,
          affectedListingCount: 0,
        },
      ],
      next: null,
      filterCounts: Object.fromEntries(
        repricingActivityFilters.map((key) => [key, key === "changed" ? 1 : 0]),
      ) as Record<(typeof repricingActivityFilters)[number], number>,
    })),
    attention: vi.fn(async (account) => ({
      floorBinding: account === "account-a" ? 1 : 2,
      pausedForMissingInput: 0,
      notifyRequested: 0,
      budgetExhaustedToday: [],
      haltEngaged: false,
      frozenProducts: [],
    })),
  };
  const app = new Hono<PricingApiEnv>();
  app.use("*", async (c, next) => {
    if (authenticated)
      c.set(
        "actor",
        resolvedActor ?? {
          sessionId: "ses_1",
          tenantId: "tnt_identity",
          userId: "usr_7912",
          accountId,
          membershipId: "mbr_1",
          roleKey: "owner",
          permissions,
        },
      );
    return next();
  });
  app.route("/account/repricing-policies", createRepricingActivityRoutes(services));
  return { app, services };
}
const base = "/account/repricing-policies";

describe("repricing activity routes", () => {
  it.each(["owner", "manager", "fulfillment", "viewer", "platform-admin"])(
    "uses resolved pricing presets: %s",
    async (roleKey) => {
      for (const verified of [true, false]) {
        const actor = await resolvePricingActor(roleKey, verified, "acc_synthetic_a");
        const { app } = buildApp(actor.accountId, [], true, actor);
        expect((await app.request(`${base}/policy-a/activity`)).status).toBe(roleKey === "platform-admin" ? 403 : 200);
        expect((await app.request(`${base}/attention-summary`)).status).toBe(roleKey === "platform-admin" ? 403 : 200);
        if (roleKey !== "platform-admin") {
          expect((await app.request(`${base}/policy-b/activity`)).status).toBe(404);
        }
      }
    },
  );
  it("does not impose read authorization on neighboring policy commands", async () => {
    const { app } = buildApp("account-a", ["pricing.manage"]);
    app.post(`${base}/policy-a/revise`, (c) => c.body(null, 204));
    expect((await app.request(`${base}/policy-a/revise`, { method: "POST" })).status).toBe(204);
    expect((await app.request(`${base}/policy-a/activity`)).status).toBe(403);
  });
  it.each(["account-a", "account-b"])("fences policy ownership for %s before rows or counts", async (account) => {
    const { app, services } = buildApp(account);
    const owned = `policy-${account.at(-1)}`;
    const foreign = account === "account-a" ? "policy-b" : "policy-a";
    expect((await app.request(`${base}/${owned}/activity`)).status).toBe(200);
    const before = vi.mocked(services.activity).mock.calls.length;
    const denied = await app.request(`${base}/${foreign}/activity`);
    const absent = await app.request(`${base}/missing/activity`);
    expect(denied.status).toBe(404);
    expect(absent.status).toBe(404);
    expect(await denied.json()).toEqual(await absent.json());
    expect(services.activity).toHaveBeenCalledTimes(before);
    expect((await app.request(`${base}/${foreign}/attention-summary`)).status).toBe(404);
    const attention = await app.request(`${base}/attention-summary`);
    expect(await attention.json()).toMatchObject({ floorBinding: account === "account-a" ? 1 : 2 });
    expect(services.attention).toHaveBeenCalledWith(account, expect.any(String));
  });
  it("keeps the declared page bound and filter registry", async () => {
    const { app, services } = buildApp();
    for (const filter of repricingActivityFilters) {
      expect((await app.request(`${base}/policy-a/activity?filter=${filter}&limit=50&after=listing-a`)).status).toBe(
        200,
      );
      expect(services.activity).toHaveBeenLastCalledWith(
        expect.objectContaining({ filter, limit: 50, after: "listing-a" }),
      );
    }
    for (const query of [
      "limit=51",
      "limit=0",
      "limit=-1",
      "limit=1.5",
      "limit=NaN",
      "filter=unknown",
      "after=",
      "accountId=account-b",
    ]) {
      expect((await app.request(`${base}/policy-a/activity?${query}`)).status).toBe(400);
    }
    expect((await app.request(`${base}/attention-summary?accountId=account-b`)).status).toBe(400);
  });
  it("sends what each row's listing sells", async () => {
    const response = await buildApp().app.request(`${base}/policy-a/activity`);
    expect(await response.json()).toMatchObject({
      rows: [{ listing: { status: "found", title: "Air Balloon", subtitle: null, productSummary: "Form: Raw" } }],
    });
  });
  it("names the threshold under a snapped price, and none for a kept or floor decision", async () => {
    const { app, services } = buildApp();
    const page = await services.activity({ accountId: "account-a", policyId: "policy-a", limit: 25, now: "now" });
    const [row] = page.rows;
    vi.mocked(services.activity).mockResolvedValueOnce({
      ...page,
      rows: [
        { ...row!, listingId: "snapped", shippingThresholdSales: thresholdSales("snapped", "4.99") },
        { ...row!, listingId: "kept", shippingThresholdSales: thresholdSales("kept", "5.25") },
        { ...row!, listingId: "floor", shippingThresholdSales: thresholdSales("floor", "5.10") },
        { ...row!, listingId: "none" },
      ],
    });

    const response = await app.request(`${base}/policy-a/activity`);

    expect(response.status).toBe(200);
    expect(await salesByListing(response)).toEqual({
      snapped: { ...thresholdSales("snapped", "4.99"), thresholdAmount: "5.00" },
      kept: { ...thresholdSales("kept", "5.25"), thresholdAmount: null },
      floor: { ...thresholdSales("floor", "5.10"), thresholdAmount: null },
      none: undefined,
    });
  });
  it("keeps the applied price's currency after the policy's rule changes currency or is removed", async () => {
    const { app, services } = buildApp();
    // The policy now prices in EUR with one rule; the applied changes were USD and GBP, one by a rule that is gone.
    const policy = (await services.getAccountRepricingPolicy("account-a", "policy-a"))!;
    vi.mocked(services.getAccountRepricingPolicy).mockResolvedValueOnce({
      ...policy,
      rules: [{ conditions: [], directive: { currencyCode: "EUR" } }] as unknown as typeof policy.rules,
    });
    const page = await services.activity({ accountId: "account-a", policyId: "policy-a", limit: 25, now: "now" });
    const [row] = page.rows;
    vi.mocked(services.activity).mockResolvedValueOnce({
      ...page,
      rows: [
        { ...row!, listingId: "revised", shippingThresholdSales: thresholdSales("snapped", "4.99", "USD") },
        {
          ...row!,
          listingId: "removed-rule",
          trace: { ...row!.trace, ruleIndex: 3 },
          shippingThresholdSales: thresholdSales("snapped", "9.99", "GBP"),
        },
      ],
    });

    const response = await app.request(`${base}/policy-a/activity`);

    expect(response.status).toBe(200);
    expect(await salesByListing(response)).toEqual({
      revised: { ...thresholdSales("snapped", "4.99", "USD"), thresholdAmount: "5.00" },
      "removed-rule": { ...thresholdSales("snapped", "9.99", "GBP"), thresholdAmount: "10.00" },
    });
  });
  it("passes a change recorded before its currency was traced through without a currency or a sales count", async () => {
    const { app, services } = buildApp();
    const page = await services.activity({ accountId: "account-a", policyId: "policy-a", limit: 25, now: "now" });
    const [row] = page.rows;
    vi.mocked(services.activity).mockResolvedValueOnce({
      ...page,
      rows: [{ ...row!, listingId: "legacy", shippingThresholdSales: thresholdSales("snapped", "4.99", null) }],
    });

    const response = await app.request(`${base}/policy-a/activity`);

    expect(response.status).toBe(200);
    expect(await salesByListing(response)).toEqual({
      legacy: { ...thresholdSales("snapped", "4.99", null), units: null, currencyCode: null, thresholdAmount: "5.00" },
    });
  });
  it.each(["/policy-a/activity", "/attention-summary"])("requires authentication and permission: %s", async (path) => {
    expect((await buildApp("account-a", [], false).app.request(base + path)).status).toBe(401);
    expect((await buildApp("account-a", []).app.request(base + path)).status).toBe(403);
  });
});

function thresholdSales(
  decision: "snapped" | "kept" | "floor",
  priceAmount: string,
  currencyCode: string | null = "USD",
) {
  return {
    evaluationId: `evaluation-${decision}`,
    appliedAt: "2026-09-15T00:00:00.000Z",
    priceAmount,
    decision,
    units: currencyCode === null ? null : decision === "snapped" ? 3 : 0,
    firstSoldAt: decision === "snapped" ? "2026-09-15T06:00:00.000Z" : null,
    currencyCode,
  };
}

async function salesByListing(response: Response) {
  const body = (await response.json()) as { rows: { listingId: string; shippingThresholdSales?: unknown }[] };
  return Object.fromEntries(body.rows.map((entry) => [entry.listingId, entry.shippingThresholdSales]));
}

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
