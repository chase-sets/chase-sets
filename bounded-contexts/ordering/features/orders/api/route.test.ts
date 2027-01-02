import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { createEventStoreError } from "@chase-sets/event-core/event-store";
import { errorHandler } from "@chase-sets/platform-runtime/error-handler";
import { lostCommitAnswer } from "@chase-sets/platform-runtime/commit-outcome-test-support";
import type { OrderingApiEnv } from "../../../api";
import { OrderingDomainError } from "../domain/common";
import { createAccountPurchaseOrderRoutes, createAccountSaleOrderRoutes } from "./route";
import type { OrderingOrderServices } from "./runtime";

function buildApp(
  options: Readonly<{
    actor: OrderingApiEnv["Variables"]["actor"];
    services: OrderingOrderServices;
  }>,
) {
  const app = new Hono<OrderingApiEnv>();

  app.use("*", async (c, next) => {
    c.set("actor", options.actor);
    c.set(
      "context",
      options.actor
        ? {
            tenantId: "tnt_identity" as never,
            audit: {
              performedByUserId: options.actor.userId as never,
              forAccountId: options.actor.accountId as never,
            },
          }
        : null,
    );
    await next();
  });

  app.route("/account", createAccountPurchaseOrderRoutes(options.services));
  app.route("/account", createAccountSaleOrderRoutes(options.services));
  app.onError(errorHandler);

  return app;
}

function createServices(): OrderingOrderServices {
  return {
    cancelPurchase: vi.fn(async () => ({ orderId: "ord_1", version: 3 })),
    createOrdersFromCheckout: vi.fn(async () => ({ orderIds: ["ord_checkout" as never] })),
    findCheckoutOrders: vi.fn(async () => ({ orderIds: [] })),
    previewCheckoutFulfillment: vi.fn(async () => ({
      revision: "preview_1",
      optimizationGoal: "lowest-total",
      readyLineKeys: ["cart_line_1"],
      unavailableLineKeys: [],
      sellerGroups: [],
      totals: {
        itemSubtotalAmount: "0.00",
        shippingAmount: "0.00",
        salesTaxAmount: "0.00",
        totalAmount: "0.00",
        packageCount: 0,
      },
      unavailableLines: [],
      materialChangeReasons: [],
    })),
    listPurchases: vi.fn(async () => ({ items: [], total: 0 })),
    getPurchase: vi.fn(async () => null),
    listAcceptedOfferOrders: vi.fn(async () => []),
    listSales: vi.fn(async () => ({ items: [], total: 0 })),
    getSale: vi.fn(async () => null),
    getOrderReviewOpportunity: vi.fn(async () => ({ status: "unavailable" as const, opportunity: null })),
    cleanupAuthority: { kind: "not-mounted" },
    projectors: [],
  } as unknown as OrderingOrderServices;
}

describe("ordering purchase routes", () => {
  const order = {
    order_id: "ord_1",
    source_type: "cart-checkout",
    source_reference_id: null,
    buyer_account_id: "acc_buyer",
    buyer_display_name: "Buyer",
    seller_account_id: "acc_seller",
    seller_display_name: "Seller",
    shipping_option: "standard",
    item_subtotal_amount: "20.00",
    shipping_base_amount: "4.99",
    shipping_discount_amount: "0.00",
    shipping_allowance_amount: "4.99",
    shipping_overage_amount: "0.00",
    shipping_charge_amount: "4.99",
    sales_tax_amount: "0.00",
    marketplace_sales_fee_amount: "1.00",
    seller_net_amount: "19.00",
    seller_item_net_amount: "19.00",
    seller_payout_amount: "23.99",
    shipping_allowance_percentage_bps: 500,
    taxable_amount: "24.99",
    tax_jurisdiction_country: "US",
    tax_jurisdiction_state: "IL",
    tax_rate_bps: 0,
    tax_provider_name: "local-tax-stub",
    tax_provider_quote_reference: null,
    tax_quoted_at: "2026-04-02T00:00:00.000Z",
    total_amount: "24.99",
    terms_schedule_id: "cts_default",
    terms_agreement_id: null,
    terms_resolved_at: "2026-04-02T00:00:00.000Z",
    shipping_destination_snapshot: {},
    shipping_origin_snapshot: {},
    status: "ready-for-fulfillment",
    created_at: "2026-04-02T00:00:00.000Z",
    updated_at: "2026-04-02T00:00:00.000Z",
    payment_dispute_state: null,
    payment_dispute_opened_at: null,
    payment_dispute_ended_at: null,
    cancelled_at: null,
    cancellation_reason: null,
    ready_for_fulfillment_at: "2026-04-02T00:15:00.000Z",
    self_service_cancellation_available: false,
    cancellation_unavailable_reason: null,
    line_count: 1,
    total_quantity: 1,
    lines: [],
    inventory_holds: [],
  };

  it("returns delivery only for the authorized purchase and preserves foreign, missing, and sale responses", async () => {
    const delivery_summary = {
      shipment_count: 2,
      delivered_count: 2,
      latest_delivered_at: "2026-04-09T17:42:00.000Z",
    };
    const address = {
      name: "Test",
      company: null,
      line1: "1 Main St",
      line2: null,
      city: "Chicago",
      state: "IL",
      postalCode: "60601",
      country: "US",
      phone: null,
      email: null,
    };
    const sale: NonNullable<Awaited<ReturnType<OrderingOrderServices["getSale"]>>> = {
      ...order,
      display_reference: "ORD-TESTREF1",
      protection_amount: "0.20",
      protection_allowance_amount: "0.20",
      protection_overage_amount: "0.00",
      pending_payment_at: null,
      payment_deadline_at: null,
      payment_deadline_policy: null,
      shipping_destination_snapshot: address,
      shipping_origin_snapshot: address,
      item_titles: [],
      money_timeline: { refunds: [], support_cases: [], refunded_amount: "0.00", currency_code: "USD" },
    };
    const getPurchase = vi.fn<OrderingOrderServices["getPurchase"]>(async (orderId, buyerAccountId) =>
      orderId === sale.order_id && buyerAccountId === sale.buyer_account_id
        ? { ...sale, payment_id: "pay_1", delivery_summary }
        : null,
    );
    const services: OrderingOrderServices = {
      ...createServices(),
      getPurchase,
      getSale: vi.fn(async (orderId, sellerAccountId) =>
        orderId === sale.order_id && sellerAccountId === sale.seller_account_id ? sale : null,
      ),
    };
    const actor = {
      sessionId: "ses_1",
      tenantId: "tnt_identity",
      userId: "usr_buyer",
      accountId: "acc_buyer",
      membershipId: "mbr_1",
      roleKey: "owner",
      permissions: ["orders.view"],
    };
    const buyerApp = buildApp({ actor, services });
    const response = await buyerApp.request("/account/purchases/ord_1");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      delivery_summary,
      payment_id: "pay_1",
      status: "ready-for-fulfillment",
    });
    expect(getPurchase).toHaveBeenLastCalledWith("ord_1", "acc_buyer");

    const foreignApp = buildApp({ actor: { ...actor, accountId: "acc_foreign" }, services });
    expect((await foreignApp.request("/account/purchases/ord_1")).status).toBe(404);
    expect(getPurchase).toHaveBeenLastCalledWith("ord_1", "acc_foreign");
    expect((await buyerApp.request("/account/purchases/ord_missing")).status).toBe(404);
    expect(getPurchase).toHaveBeenLastCalledWith("ord_missing", "acc_buyer");

    const sellerApp = buildApp({ actor: { ...actor, accountId: "acc_seller" }, services });
    sellerApp.route("/account", createAccountSaleOrderRoutes(services));
    const saleResponse = await sellerApp.request("/account/sales/ord_1");
    expect(saleResponse.status).toBe(200);
    const saleBody = await saleResponse.json();
    expect(saleBody.status).toBe("ready-for-fulfillment");
    expect(saleBody).not.toHaveProperty("delivery_summary");
    expect(saleBody).not.toHaveProperty("payment_id");
    expect((await sellerApp.request("/account/purchases/ord_1")).status).toBe(404);
  });

  it("answers which purchase each accepted offer became, for the buyer's own account only", async () => {
    const services = {
      ...createServices(),
      listAcceptedOfferOrders: vi.fn(async () => [{ offer_id: "off_1", order_id: "ord_1" }]),
    } satisfies OrderingOrderServices;
    const actor = {
      sessionId: "ses_1",
      tenantId: "tnt_identity",
      userId: "usr_buyer",
      accountId: "acc_buyer",
      membershipId: "mbr_1",
      roleKey: "owner",
      permissions: ["orders.view"],
    };
    const path = "/account/purchases/accepted-offers";
    const app = buildApp({ actor, services });

    const response = await app.request(`${path}?offerIds=off_1,%20off_2%20,,off_1`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ items: [{ offer_id: "off_1", order_id: "ord_1" }], count: 1 });
    expect(services.listAcceptedOfferOrders).toHaveBeenCalledExactlyOnceWith({
      buyerAccountId: "acc_buyer",
      offerIds: ["off_1", "off_2"],
    });
    expect(services.getPurchase).not.toHaveBeenCalled();

    const tooMany = Array.from({ length: 101 }, (_, index) => `off_${index}`).join(",");
    for (const query of ["", "?offerIds=", "?offerIds=%20,", `?offerIds=${tooMany}`]) {
      const refused = await app.request(`${path}${query}`);
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ error: { code: "validation_failed" } });
    }
    const guest = buildApp({ actor: { ...actor, permissions: ["guest-checkout.manage"] }, services });
    expect((await guest.request(`${path}?offerIds=off_1`)).status).toBe(403);
    expect((await buildApp({ actor: null, services }).request(`${path}?offerIds=off_1`)).status).toBe(401);
    expect(services.listAcceptedOfferOrders).toHaveBeenCalledOnce();
  });

  it("answers which orders a checkout became, for the asking buyer or guest only", async () => {
    const services = {
      ...createServices(),
      findCheckoutOrders: vi.fn(async () => ({
        orderIds: ["ord_1" as never],
        orderedLines: [{ lineKey: "cli_1", quantity: 1 }],
      })),
    } satisfies OrderingOrderServices;
    const actor = {
      sessionId: "ses_1",
      tenantId: "tnt_identity",
      userId: "usr_buyer",
      accountId: "acc_buyer",
      membershipId: "mbr_1",
      roleKey: "owner",
      permissions: ["orders.manage"],
    };
    const guest = { ...actor, accountId: "acc_guest", permissions: ["guest-checkout.manage"] };
    const path = "/account/purchases/checkout/orders?checkoutSessionId=chk_1&buyerAccountId=acc_other";

    for (const asking of [actor, guest]) {
      const response = await buildApp({ actor: asking, services }).request(`${path}&sourceType=buy-now`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ orderIds: ["ord_1"], orderedLines: [{ lineKey: "cli_1", quantity: 1 }] });
      expect(services.findCheckoutOrders).toHaveBeenLastCalledWith({
        buyerAccountId: asking.accountId,
        checkoutSessionId: "chk_1",
        sourceType: "buy-now",
      });
    }

    for (const sourceType of ["", "&sourceType=accepted-offer"]) {
      expect((await buildApp({ actor, services }).request(`${path}${sourceType}`)).status).toBe(400);
    }
    expect((await buildApp({ actor: null, services }).request(`${path}&sourceType=buy-now`)).status).toBe(401);
    expect(services.findCheckoutOrders).toHaveBeenCalledTimes(2);
    expect(services.getPurchase).not.toHaveBeenCalled();
  });

  it.each(["purchases", "sales"])(
    "isolates local review failure and proven absence on %s without retry or foreign requests",
    async (route) => {
      const accountId = route === "purchases" ? "acc_buyer" : "acc_seller";
      const review: OrderingOrderServices["getOrderReviewOpportunity"] = vi.fn(async () => {
        throw new Error("local read failure");
      });
      const services = {
        ...createServices(),
        getPurchase: vi.fn(async () => order),
        getSale: vi.fn(async () => order),
        getOrderReviewOpportunity: review,
      } as unknown as OrderingOrderServices;
      const app = buildApp({
        services,
        actor: {
          sessionId: "ses_1",
          tenantId: "tnt_identity",
          userId: "usr_1",
          accountId,
          membershipId: "mbr_1",
          roleKey: "owner",
          permissions: ["orders.view", "reputation.view", "reputation.manage"],
        },
      });
      const foreign = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("foreign request forbidden"));
      try {
        const response = await app.request(`/account/${route}/ord_1`);
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          order_id: "ord_1",
          reviewOutcome: { status: "unavailable", opportunity: null },
        });
        expect(review).toHaveBeenCalledTimes(1);
        vi.mocked(review).mockResolvedValue({ status: "ready", opportunity: null });
        expect(await (await app.request(`/account/${route}/ord_1`)).json()).toMatchObject({
          reviewOutcome: { status: "ready", opportunity: null },
        });
        vi.mocked(services.getPurchase).mockResolvedValue(null);
        vi.mocked(services.getSale).mockResolvedValue(null);
        expect((await app.request(`/account/${route}/missing`)).status).toBe(404);
        expect(review).toHaveBeenCalledTimes(2);
        expect(foreign).not.toHaveBeenCalled();
      } finally {
        foreign.mockRestore();
      }
    },
  );

  it("adds a local Ordering review opportunity to purchase details when the actor can manage reviews", async () => {
    const services = {
      ...createServices(),
      getPurchase: vi.fn(async () => order),
      getOrderReviewOpportunity: vi.fn(async () => ({
        status: "ready" as const,
        opportunity: {
          order_id: "ord_1",
          subject_account_id: "acc_seller",
          subject_display_name: "Seller",
          author_role: "buyer",
          eligible_at: "2026-04-02T00:00:00.000Z",
          active_review_id: null,
          active_review_revealed_at: null,
          window_expires_at: "2026-06-01T00:00:00.000Z",
          submission_state: "allowed" as const,
          hold_reason: null,
          window_expired: false,
          revealed: false,
        },
      })),
    } as unknown as OrderingOrderServices;
    const app = buildApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_buyer",
        accountId: "acc_buyer",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["orders.view", "reputation.view", "reputation.manage"],
      },
      services,
    });

    const response = await app.fetch(new Request("http://ordering.test/account/purchases/ord_1"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      order_id: "ord_1",
      reviewOutcome: {
        status: "ready",
        opportunity: {
          subject_account_id: "acc_seller",
          author_role: "buyer",
        },
      },
    });
    expect(services.getOrderReviewOpportunity).toHaveBeenCalledWith("ord_1", "acc_buyer");
  });

  it("omits purchase review opportunities without reputation permissions", async () => {
    const services = {
      ...createServices(),
      getPurchase: vi.fn(async () => order),
      getOrderReviewOpportunity: vi.fn(async () => {
        throw new Error("should not read reputation overlay");
      }),
    } as unknown as OrderingOrderServices;
    const app = buildApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_buyer",
        accountId: "acc_buyer",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["orders.view"],
      },
      services,
    });

    const response = await app.fetch(new Request("http://ordering.test/account/purchases/ord_1"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      order_id: "ord_1",
      reviewOutcome: { status: "unavailable", opportunity: null },
    });
    expect(services.getOrderReviewOpportunity).not.toHaveBeenCalled();
  });

  it("never reads or exposes review outcomes to a guest checkout actor", async () => {
    const services = { ...createServices(), getPurchase: vi.fn(async () => order) } as unknown as OrderingOrderServices;
    const app = buildApp({
      services,
      actor: {
        sessionId: "guest:tok_1",
        tenantId: "tnt_identity",
        userId: "usr_guest_checkout",
        accountId: "acc_guest",
        membershipId: "guest:tok_1",
        roleKey: "guest-buyer",
        permissions: ["guest-checkout.manage"],
      },
    });
    const response = await app.request("/account/purchases/ord_1");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ reviewOutcome: { status: "unavailable", opportunity: null } });
    expect(services.getOrderReviewOpportunity).not.toHaveBeenCalled();
    expect((await app.request("/account/sales/ord_1")).status).toBe(403);
  });

  it("cancels a buyer purchase through the documented API action", async () => {
    const services = createServices();
    const app = buildApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_buyer",
        accountId: "acc_buyer",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["orders.view", "orders.manage"],
      },
      services,
    });

    const response = await app.fetch(
      new Request("http://ordering.test/account/purchases/ord_1/cancel", {
        method: "POST",
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      id: "ord_1",
      version: 3,
      status: "cancelled",
    });
    expect(services.cancelPurchase).toHaveBeenCalledWith(
      {
        orderId: "ord_1",
        buyerAccountId: "acc_buyer",
      },
      expect.objectContaining({
        audit: expect.objectContaining({
          forAccountId: "acc_buyer",
          performedByUserId: "usr_buyer",
        }),
      }),
    );
  });

  it.each([
    ["an unverified member, whose orders.manage Auth withholds", ["orders.view"], 403, false],
    ["another account's purchase", ["orders.view", "orders.manage"], 400, true],
    ["a purchase whose payment is unresolved", ["orders.view", "orders.manage"], 400, true],
  ] as const)("refuses buyer cancellation for %s", async (label, permissions, status, reachesRuntime) => {
    const services = createServices();
    vi.mocked(services.cancelPurchase).mockRejectedValueOnce(
      new OrderingDomainError(
        label.startsWith("another")
          ? "Purchase not found."
          : "This purchase's payment is still being confirmed, so it cannot be cancelled until the payment completes or fails.",
      ),
    );
    const app = buildApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_buyer",
        accountId: "acc_buyer",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions,
      },
      services,
    });

    const response = await app.fetch(
      new Request("http://ordering.test/account/purchases/ord_1/cancel", { method: "POST" }),
    );

    expect(response.status).toBe(status);
    expect(await response.json()).not.toMatchObject({ status: "cancelled" });
    expect(vi.mocked(services.cancelPurchase).mock.calls.length > 0).toBe(reachesRuntime);
  });

  it("cancels a seller sale through the documented API action", async () => {
    const services = {
      ...createServices(),
      cancelSale: vi.fn(async () => ({ orderId: "ord_1", version: 4 })),
    } as unknown as OrderingOrderServices;
    const app = new Hono<OrderingApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_seller",
        accountId: "acc_seller",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["orders.view", "orders.manage"],
      });
      c.set("context", {
        tenantId: "tnt_identity" as never,
        audit: {
          performedByUserId: "usr_seller" as never,
          forAccountId: "acc_seller" as never,
        },
      });
      await next();
    });
    app.route("/account", createAccountSaleOrderRoutes(services));

    const response = await app.fetch(
      new Request("http://ordering.test/account/sales/ord_1/cancel", {
        method: "POST",
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      id: "ord_1",
      version: 4,
      status: "cancelled",
    });
    expect(services.cancelSale).toHaveBeenCalledWith(
      {
        orderId: "ord_1",
        sellerAccountId: "acc_seller",
      },
      expect.objectContaining({
        audit: expect.objectContaining({
          forAccountId: "acc_seller",
          performedByUserId: "usr_seller",
        }),
      }),
    );
  });

  it("adds a local Ordering review opportunity to sale details when the actor can manage reviews", async () => {
    const services = {
      ...createServices(),
      getSale: vi.fn(async () => order),
      getOrderReviewOpportunity: vi.fn(async () => ({
        status: "ready" as const,
        opportunity: {
          order_id: "ord_1",
          subject_account_id: "acc_buyer",
          subject_display_name: "Buyer",
          author_role: "seller",
          eligible_at: "2026-04-02T00:00:00.000Z",
          active_review_id: "rev_1",
          active_review_revealed_at: null,
          window_expires_at: "2026-06-01T00:00:00.000Z",
          submission_state: "allowed" as const,
          hold_reason: null,
          window_expired: false,
          revealed: false,
        },
      })),
    } as unknown as OrderingOrderServices;
    const app = new Hono<OrderingApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_seller",
        accountId: "acc_seller",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["orders.view", "reputation.view", "reputation.manage"],
      });
      await next();
    });
    app.route("/account", createAccountSaleOrderRoutes(services));

    const response = await app.fetch(new Request("http://ordering.test/account/sales/ord_1"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      order_id: "ord_1",
      reviewOutcome: {
        status: "ready",
        opportunity: {
          subject_account_id: "acc_buyer",
          author_role: "seller",
          active_review_id: "rev_1",
        },
      },
    });
    expect(services.getOrderReviewOpportunity).toHaveBeenCalledWith("ord_1", "acc_seller");
  });

  it.each(["orders-only", "view-only", "manage-only", "query-failure", "foreign", "buyer", "guest", "denied"] as const)(
    "retains only authorized sale data under isolated Review/access control: %s",
    async (control) => {
      const services = {
        ...createServices(),
        getSale: vi.fn(async (_id: string, account: string) => (account === "acc_seller" ? order : null)),
        getOrderReviewOpportunity: vi.fn(async () => {
          if (control === "query-failure") throw new Error("Synthetic query failure/private sentinel");
          return { status: "ready" as const, opportunity: null };
        }),
      } as unknown as OrderingOrderServices;
      const accountId =
        control === "foreign"
          ? "acc_foreign"
          : control === "buyer"
            ? "acc_buyer"
            : control === "guest"
              ? "acc_guest"
              : "acc_seller";
      const permissions =
        control === "guest"
          ? ["guest-checkout.manage"]
          : control === "denied"
            ? ["reputation.view", "reputation.manage"]
            : control === "view-only"
              ? ["orders.view", "reputation.view"]
              : control === "manage-only"
                ? ["orders.view", "reputation.manage"]
                : control === "query-failure"
                  ? ["orders.view", "reputation.view", "reputation.manage"]
                  : ["orders.view"];
      const app = buildApp({
        services,
        actor: {
          sessionId: "ses_1",
          tenantId: "tnt_identity",
          userId: "usr_test",
          accountId,
          membershipId: "mbr_1",
          roleKey: control === "guest" ? "guest-buyer" : "owner",
          permissions,
        },
      });
      const response = await app.request("/account/sales/ord_1");
      expect(response.status).toBe(
        control === "denied" || control === "guest" ? 403 : control === "foreign" || control === "buyer" ? 404 : 200,
      );
      const dto = await response.json();
      if (response.status === 200)
        expect(dto).toMatchObject({
          order_id: "ord_1",
          reviewOutcome: { status: "unavailable", opportunity: null },
        });
      expect(JSON.stringify(dto)).not.toContain("private sentinel");
      expect(services.getSale).toHaveBeenCalledTimes(control === "denied" || control === "guest" ? 0 : 1);
      expect(services.getOrderReviewOpportunity).toHaveBeenCalledTimes(control === "query-failure" ? 1 : 0);
    },
  );

  it("lets signed-in buyers without order-management permissions preview checkout fulfillment", async () => {
    const services = createServices();
    const app = buildApp({
      actor: {
        sessionId: "ses_buyer",
        tenantId: "tnt_identity",
        userId: "usr_buyer",
        accountId: "acc_buyer",
        membershipId: "mbr_buyer",
        roleKey: "member",
        permissions: ["accounts.view"],
      },
      services,
    });

    const response = await app.fetch(
      new Request("http://ordering.test/account/purchases/checkout/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          checkoutSessionId: "chk_1",
          sourceType: "buy-now",
          shippingOption: "standard",
          optimizationGoal: "lowest-total",
          lines: [
            {
              cartLineId: "cart_line_1",
              listingId: null,
              catalogItemId: "cat_1",
              productId: "prd_1",
              itemTitle: "Test card",
              itemSubtitle: null,
              selectedOptions: [],
              productSummary: null,
              quantity: 1,
            },
          ],
        }),
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      revision: "preview_1",
      optimizationGoal: "lowest-total",
    });
    expect(services.previewCheckoutFulfillment).toHaveBeenCalledWith(
      expect.objectContaining({
        buyerAccountId: "acc_buyer",
        checkoutSessionId: "chk_1",
        sourceType: "buy-now",
      }),
    );
  });

  it("rejects pre-commitment Checkout sources at the Ordering preview boundary", async () => {
    const services = createServices();
    const app = buildApp({
      actor: {
        sessionId: "ses_buyer",
        tenantId: "tnt_identity",
        userId: "usr_buyer",
        accountId: "acc_buyer",
        membershipId: "mbr_buyer",
        roleKey: "member",
        permissions: ["accounts.view"],
      },
      services,
    });

    const response = await app.fetch(
      new Request("http://ordering.test/account/purchases/checkout/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          checkoutSessionId: "chk_1",
          sourceType: "offer-intent",
          shippingOption: "standard",
          lines: [],
        }),
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "validation_failed",
        message: "Ordering checkout source must be cart-checkout or buy-now.",
      },
    });
    expect(services.previewCheckoutFulfillment).not.toHaveBeenCalled();
  });

  it.each(["purchases/checkout/preview", "purchases/checkout"])(
    "refuses a body that is not a JSON object before anything is read: %s",
    async (path) => {
      const services = createServices();
      const app = buildApp({
        actor: {
          sessionId: "ses_buyer",
          tenantId: "tnt_identity",
          userId: "usr_buyer",
          accountId: "acc_buyer",
          membershipId: "mbr_buyer",
          roleKey: "owner",
          permissions: ["orders.manage"],
        },
        services,
      });

      for (const body of ["", "not json", "null", "7", "[]"]) {
        const response = await app.request(`/account/${path}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body,
        });
        expect(response.status, body).toBe(400);
        await expect(response.json()).resolves.toEqual({
          error: { code: "validation_failed", message: "Send the checkout as a JSON object." },
        });
      }
      expect(services.previewCheckoutFulfillment).not.toHaveBeenCalled();
      expect(services.createOrdersFromCheckout).not.toHaveBeenCalled();
    },
  );

  it("rejects unknown checkout sources at the Ordering creation boundary", async () => {
    const services = createServices();
    const app = buildApp({
      actor: {
        sessionId: "ses_buyer",
        tenantId: "tnt_identity",
        userId: "usr_buyer",
        accountId: "acc_buyer",
        membershipId: "mbr_buyer",
        roleKey: "member",
        permissions: ["accounts.view"],
      },
      services,
    });

    const response = await app.fetch(
      new Request("http://ordering.test/account/purchases/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          checkoutSessionId: "chk_1",
          sourceType: "cart",
          shippingOption: "standard",
          shippingAddress: {
            name: "Jane Smith",
            line1: "100 Market Street",
            city: "Chicago",
            state: "IL",
            postalCode: "60601",
            country: "US",
          },
          lines: [],
        }),
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "validation_failed",
        message: "Ordering checkout source must be cart-checkout or buy-now.",
      },
    });
    expect(services.createOrdersFromCheckout).not.toHaveBeenCalled();
  });

  it("lets signed-in buyers without order-management permissions confirm checkout as account buyers", async () => {
    const services = createServices();
    const app = buildApp({
      actor: {
        sessionId: "ses_buyer",
        tenantId: "tnt_identity",
        userId: "usr_buyer",
        accountId: "acc_buyer",
        membershipId: "mbr_buyer",
        roleKey: "member",
        permissions: ["accounts.view"],
      },
      services,
    });

    const response = await app.fetch(
      new Request("http://ordering.test/account/purchases/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          // Named by the caller, so it must not decide who buys.
          buyerAccountId: "acc_other",
          checkoutSessionId: "chk_1",
          sourceType: "cart-checkout",
          shippingOption: "standard",
          shippingAddress: {
            name: "Jane Smith",
            line1: "100 Market Street",
            city: "Chicago",
            state: "IL",
            postalCode: "60601",
            country: "US",
          },
          lines: [],
          checkoutReservations: [
            { holdId: "hld_1", sellerAccountId: "acc_seller", inventoryItemId: "inv_1", quantity: 1 },
          ],
        }),
      }),
    );

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({
      orderIds: ["ord_checkout"],
      status: "created",
    });
    expect(services.createOrdersFromCheckout).toHaveBeenCalledWith(
      expect.objectContaining({
        buyerAccountId: "acc_buyer",
        customerAccountIsGuest: false,
      }),
      expect.objectContaining({
        audit: expect.objectContaining({
          forAccountId: "acc_buyer",
          performedByUserId: "usr_buyer",
        }),
      }),
    );
  });

  it("returns checkout order commit metadata for downstream payment freshness", async () => {
    const services = {
      ...createServices(),
      createOrdersFromCheckout: vi.fn(async () => ({
        orderIds: ["ord_checkout" as never],
        commitPosition: "42",
        commitEventIds: ["evt_order_created"],
        commitPositions: [
          {
            sourceContextName: "ordering",
            maxGlobalPosition: "42",
            eventIds: ["evt_order_created"],
          },
        ],
      })),
    } as unknown as OrderingOrderServices;
    const app = buildApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_buyer",
        accountId: "acc_buyer",
        membershipId: "mbr_buyer",
        roleKey: "member",
        permissions: ["accounts.view"],
      },
      services,
    });

    const response = await app.fetch(
      new Request("http://ordering.test/account/purchases/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          checkoutSessionId: "chk_1",
          sourceType: "cart-checkout",
          shippingOption: "standard",
          shippingAddress: {
            name: "Jane Smith",
            line1: "100 Market Street",
            city: "Chicago",
            state: "IL",
            postalCode: "60601",
            country: "US",
          },
          lines: [],
        }),
      }),
    );

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({
      orderIds: ["ord_checkout"],
      status: "created",
      commitPosition: "42",
      commitEventIds: ["evt_order_created"],
      commitPositions: [
        {
          sourceContextName: "ordering",
          maxGlobalPosition: "42",
          eventIds: ["evt_order_created"],
        },
      ],
    });
  });

  it("says what to do about a cart whose order is too large, without the size of its event", async () => {
    const services = {
      ...createServices(),
      createOrdersFromCheckout: vi.fn(async () => {
        throw createEventStoreError("payload_too_large", "Event payload is 1048577 bytes.");
      }),
    } as unknown as OrderingOrderServices;
    const app = buildApp({
      actor: {
        sessionId: "ses_buyer",
        tenantId: "tnt_identity",
        userId: "usr_buyer",
        accountId: "acc_buyer",
        membershipId: "mbr_buyer",
        roleKey: "owner",
        permissions: ["orders.manage"],
      },
      services,
    });

    const response = await app.request("/account/purchases/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ checkoutSessionId: "chk_1", sourceType: "cart-checkout", lines: [] }),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "cart_too_large",
        message: "This cart is too large to check out at once. Remove some items, check out, and then buy the rest.",
      },
    });
  });

  it("returns sign-in-required when guest confirmation hits account-scoped limits", async () => {
    const services = {
      ...createServices(),
      createOrdersFromCheckout: vi.fn(async () => {
        throw new OrderingDomainError(
          "Sign in is required to confirm checkout for listings with daily or customer purchase limits.",
          "account_sign_in_required",
        );
      }),
    } as unknown as OrderingOrderServices;
    const app = buildApp({
      actor: {
        sessionId: "guest:tok_1",
        tenantId: "tnt_identity",
        userId: "usr_guest_checkout",
        accountId: "acc_guest",
        membershipId: "guest:tok_1",
        roleKey: "guest-buyer",
        permissions: ["guest-checkout.manage"],
      },
      services,
    });

    const response = await app.fetch(
      new Request("http://ordering.test/account/purchases/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          checkoutSessionId: "chk_1",
          sourceType: "cart-checkout",
          shippingOption: "standard",
          shippingAddress: {
            name: "Jane Smith",
            line1: "100 Market Street",
            city: "Chicago",
            state: "IL",
            postalCode: "60601",
            country: "US",
          },
          lines: [],
        }),
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "account_sign_in_required",
        message: "Sign in is required to confirm checkout for listings with daily or customer purchase limits.",
      },
    });
    expect(services.createOrdersFromCheckout).toHaveBeenCalledWith(
      expect.objectContaining({
        customerAccountIsGuest: true,
      }),
      expect.anything(),
    );
  });
});

describe("checkout that names an evidence window", () => {
  const windowId = "abcdef0123456789abcdef0123456789";

  function checkoutApp(signedIn = true) {
    const services = createServices();
    const app = new Hono<OrderingApiEnv>();
    app.use("*", async (c, next) => {
      c.set(
        "actor",
        signedIn
          ? {
              sessionId: "ses_1",
              tenantId: "tnt_identity",
              userId: "usr_buyer",
              accountId: "acc_buyer",
              membershipId: "mbr_1",
              roleKey: "owner",
              permissions: ["orders.manage"],
            }
          : null,
      );
      c.set(
        "context",
        signedIn
          ? {
              tenantId: "tnt_identity" as never,
              audit: { performedByUserId: "usr_buyer" as never, forAccountId: "acc_buyer" as never },
            }
          : null,
      );
      await next();
    });
    app.route("/account", createAccountPurchaseOrderRoutes(services));
    const checkout = (headers: Record<string, string> = {}) =>
      app.fetch(
        new Request("http://ordering.test/account/purchases/checkout", {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify({ checkoutSessionId: "chk_http", sourceType: "cart-checkout", lines: [] }),
        }),
      );
    return { checkout, createOrders: vi.mocked(services.createOrdersFromCheckout) };
  }

  it.each([
    [{ "x-evidence-window-id": windowId, "x-evidence-window-sub-invocation": "2a" }],
    [{ "x-evidence-window-id": windowId }],
    [{ "x-evidence-window-sub-invocation": "2a" }],
    [{ "x-evidence-window-id": "", "x-evidence-window-sub-invocation": "" }],
  ])("is refused before any runtime call: %j", async (headers) => {
    const { checkout, createOrders } = checkoutApp();
    const refused = await checkout(headers);
    expect(refused.status).toBe(409);
    await expect(refused.json()).resolves.toEqual({ error: { code: "evidence-window-source-failed" } });
    expect(createOrders).not.toHaveBeenCalled();

    expect((await checkout()).status).toBe(201);
    expect(createOrders).toHaveBeenCalledOnce();
  });

  it("still asks who is buying first", async () => {
    const { checkout, createOrders } = checkoutApp(false);
    expect((await checkout({ "x-evidence-window-id": windowId })).status).toBe(401);
    expect(createOrders).not.toHaveBeenCalled();
  });
});

describe("what a failed order request answers", () => {
  const json = (body: unknown) => ({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const checkout = { checkoutSessionId: "chk_1", sourceType: "cart-checkout", lines: [{ quantity: 1 }] };
  type Call = readonly [service: keyof OrderingOrderServices, path: string, init: RequestInit];
  const calls: readonly Call[] = [
    ["previewCheckoutFulfillment", "purchases/checkout/preview", json(checkout)],
    ["createOrdersFromCheckout", "purchases/checkout", json(checkout)],
    ["findCheckoutOrders", "purchases/checkout/orders?checkoutSessionId=chk_1&sourceType=buy-now", {}],
    ["cancelPurchase", "purchases/ord_1/cancel", { method: "POST" }],
    ["cancelSale", "sales/ord_1/cancel", { method: "POST" }],
  ];

  async function ask([service, path, init]: Call, error: unknown) {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const failing = vi.fn(async () => {
        throw error;
      });
      const app = buildApp({
        actor: {
          sessionId: "ses_1",
          tenantId: "tnt_identity",
          userId: "usr_1",
          accountId: "acc_1",
          membershipId: "mbr_1",
          roleKey: "owner",
          permissions: ["orders.view", "orders.manage"],
        },
        services: { ...createServices(), [service]: failing } as unknown as OrderingOrderServices,
      });
      const response = await app.request(`/account/${path}`, init);
      expect(failing).toHaveBeenCalledOnce();
      return { status: response.status, body: await response.json(), logged: logged.mock.calls.flat() };
    } finally {
      logged.mockRestore();
    }
  }

  const answered = (status: number, code: string, message: string) =>
    Object.assign(new Error(message), { status, body: { error: { code, message } } });
  const failure = { error: { code: "internal_error", message: "Internal server error." } };

  describe.each(calls)("%s", (...call: Call) => {
    it.each([
      ["a plain error", new Error("connect ECONNREFUSED 10.0.0.7:5432")],
      ["one that begins like a refusal", new Error("Sign in is required by db-7")],
      ["the database's", Object.assign(new Error('relation "ordering_orders" does not exist'), { code: "42P01" })],
      ["another context's failure", answered(503, "unavailable", "pool exhausted")],
      ["an answer nobody waited for", answered(408, "timeout", "upstream 10.0.0.7 timed out")],
    ])("logs %s and answers without its text or a claim that nothing happened", async (_, error) => {
      const { status, body, logged } = await ask(call, error);
      expect(status).toBe(500);
      expect(body).toEqual(failure);
      expect(logged).toContain(error);
    });

    it("keeps the words of its own refusal and of another context's", async () => {
      expect(await ask(call, new OrderingDomainError("Not now."))).toEqual({
        status: 400,
        body: { error: { code: "validation_failed", message: "Not now." } },
        logged: [],
      });
      expect(await ask(call, answered(409, "hold_ended", "This hold has ended."))).toEqual({
        status: 400,
        body: { error: { code: "hold_ended", message: "This hold has ended." } },
        logged: [],
      });
    });

    it("does not call it a refusal when another context can't read what it keeps", async () => {
      const unread = Object.assign(new Error("A threshold must be a valid decimal."), {
        name: "CommercialTermsDomainError",
      });
      const { status, body, logged } = await ask(call, unread);
      expect(status).toBe(500);
      expect(body).toEqual(failure);
      expect(logged).toContainEqual(expect.objectContaining({ cause: unread }));
    });

    it("never answers with the event store's words when its events changed meanwhile", async () => {
      const conflict = createEventStoreError("concurrency_conflict", "Expected version 3 of ordering.order-ord_1.");
      const { status, body, logged } = await ask(call, conflict);
      if (call[0] === "cancelPurchase" || call[0] === "cancelSale") {
        expect(status).toBe(409);
        expect(body).toEqual({
          error: { code: "conflict", message: "This order changed at the same moment. Check it, then try again." },
        });
        expect(logged).toEqual([]);
      } else {
        expect(status).toBe(500);
        expect(body).toEqual(failure);
        expect(logged).toContainEqual(expect.objectContaining({ cause: conflict }));
      }
    });

    it("does not call it a conflict when nobody knows if the change was stored", async () => {
      const lost = await lostCommitAnswer();
      const { status, body, logged } = await ask(call, lost);
      expect(status).toBe(500);
      expect(body).toEqual(failure);
      expect(logged).toContainEqual(expect.objectContaining({ cause: lost }));
    });
  });

  it.each(["purchases/checkout/preview", "purchases/checkout"])(
    "refuses a checkout with a part that cannot be read: %s",
    async (path) => {
      const services = createServices();
      const app = buildApp({
        actor: {
          sessionId: "ses_1",
          tenantId: "tnt_identity",
          userId: "usr_1",
          accountId: "acc_1",
          membershipId: "mbr_1",
          roleKey: "owner",
          permissions: ["orders.manage"],
        },
        services,
      });
      for (const part of [{ lines: [null] }, { checkoutSessionId: { toString: null } }]) {
        const response = await app.request(`/account/${path}`, json({ ...checkout, ...part }));
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({
          error: {
            code: "validation_failed",
            message: "Part of this checkout can't be read. Go back to your cart and start again.",
          },
        });
      }
      expect(services.previewCheckoutFulfillment).not.toHaveBeenCalled();
      expect(services.createOrdersFromCheckout).not.toHaveBeenCalled();
    },
  );
});
