import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { ProjectionCheckpointStore } from "@chase-sets/event-core/projector";
import { ZERO_GLOBAL_POSITION, type GlobalPosition } from "@chase-sets/event-core/storage";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { FulfillmentApiEnv } from "../../../api";
import {
  decideFulfillmentShipment,
  evolveFulfillmentShipment,
  initialFulfillmentShipmentState,
} from "../domain/domain";
import {
  createAccountShipmentRoutes,
  createAccountSaleShipmentRoutes,
  createPostageProviderWebhookRoutes,
} from "./route";
import {
  FulfillmentDomainError,
  PaymentDisputedError,
  ShipmentAdmissionBusyError,
  assertNever,
} from "../domain/common";
import { FulfillmentMutationConflictError, ShipmentHistoryPoisonedError } from "../domain/mutation-attempt";
import { createFulfillmentShipmentRuntime, type FulfillmentShipmentServices } from "./runtime";

const MUTATION_HEADERS = {
  "Content-Type": "application/json",
  "Idempotency-Key": "018f47d2-9d2a-4d68-8f33-6fb718c3f001",
};

function buildSellerApp(
  options: Readonly<{
    actor: FulfillmentApiEnv["Variables"]["actor"];
    services: FulfillmentShipmentServices;
  }>,
) {
  const app = new Hono<FulfillmentApiEnv>();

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

  app.route("/account", createAccountShipmentRoutes(options.services));
  app.route("/account", createAccountSaleShipmentRoutes(options.services));

  return app;
}

function createServices(): FulfillmentShipmentServices {
  return {
    commandHandler: vi.fn(async () => ({
      state: {} as never,
      version: 1,
      newEvents: [],
      storedEvents: [],
    })),
    createShipmentForReadyOrder: vi.fn(async () => ({ shipmentId: "shp_1" as never })),
    retryUnmatchedCarrierEvents: vi.fn(async () => ({
      checked: 0,
      settled: 0,
      waiting: 0,
      givenUp: 0,
      failed: 0,
      problems: [],
    })),
    settleUndecidedLabelRefunds: vi.fn(async () => ({ checked: 0, settled: 0, waiting: 0, failed: 0, problems: [] })),
    cancelShipmentForCancelledOrder: vi.fn(async () => ({ shipmentIds: ["shp_1" as never] })),
    startPackingShipment: vi.fn(async () => ({ shipmentId: "shp_1", version: 2 })),
    confirmPackingLine: vi.fn(async () => ({ shipmentId: "shp_1", version: 3 })),
    unconfirmPackingLine: vi.fn(async () => ({ shipmentId: "shp_1", version: 4 })),
    setPackingLineQuantity: vi.fn(async () => ({ shipmentId: "shp_1", version: 3 })),
    packShipment: vi.fn(async () => ({ shipmentId: "shp_1", version: 2 })),
    purchaseUspsLabel: vi.fn(async () => ({
      shipmentId: "shp_1",
      version: 3,
      trackingIdentifier: "940000000000000000",
    })),
    listStalePostageOperationLocators: vi.fn(async () => []),
    reconcilePostageOperationLocator: vi.fn(async () => ({ outcome: "missing" as const })),
    voidLabel: vi.fn(async () => ({ shipmentId: "shp_1", version: 4 })),
    cancelShipment: vi.fn(async () => ({ shipmentId: "shp_1", version: 5 })),
    dispatchShipment: vi.fn(async () => ({ shipmentId: "shp_1", version: 4 })),
    deliverShipment: vi.fn(async () => ({ shipmentId: "shp_1", version: 5 })),
    returnShipment: vi.fn(async () => ({ shipmentId: "shp_1", version: 6 })),
    raiseShipmentException: vi.fn(async () => ({ shipmentId: "shp_1", version: 7 })),
    chooseNextStep: vi.fn(async ({ choose }) => choose()),
    readChosenStep: vi.fn(async () => null),
    recoverShipmentMutation: vi.fn(async () => ({
      schemaVersion: 1 as const,
      shipmentId: "shp_1",
      shipmentVersion: 1,
      shipmentStatus: "packing",
      status: "confirming",
      receiptKind: "absent" as const,
      commandKind: null,
      result: null,
      actions: ["refresh-status"],
      commitReceipt: { eventId: "evt_latest", globalPosition: "7" },
    })),
    processPostageProviderWebhook: vi.fn(async () => ({
      status: "recorded" as const,
      providerEventId: "evt_1",
      eventKind: "tracking-status",
      shipmentId: "shp_1",
      processingResult: "delivered",
    })),
    listBuyerShipments: vi.fn(async () => ({ items: [], total: 0 })),
    getBuyerShipment: vi.fn(async () => null),
    listSellerShipments: vi.fn(async () => ({ items: [], total: 0 })),
    getSellerShipment: vi.fn(async () => null),
    getSellerCommandCenter: vi.fn(async () => ({
      source: "fulfillment-ship-by" as const,
      buckets: [],
      queue: [],
      totalNeedingAttention: 0,
    })),
    listSellerPackingSlips: vi.fn(
      async ({ shipmentIds }: { shipmentIds: readonly string[] }) =>
        shipmentIds.map((shipmentId) => ({
          shipment_id: shipmentId,
          order_id: "ord_1",
          display_reference: shipmentId,
          buyer_account_id: "acc_buyer",
          buyer_display_name: "Buyer",
          seller_account_id: "acc_seller",
          seller_display_name: "Seller",
          shipping_option: "standard",
          shipping_plan_snapshot: null,
          shipping_destination_snapshot: {
            name: "Buyer",
            company: null,
            line1: "2 Market St",
            line2: null,
            city: "Chicago",
            state: "IL",
            postalCode: "60601",
            country: "US",
            phone: null,
            email: null,
          },
          shipping_origin_snapshot: {
            name: "Seller",
            company: null,
            line1: "1 Main St",
            line2: null,
            city: "Austin",
            state: "TX",
            postalCode: "78701",
            country: "US",
            phone: null,
            email: null,
          },
          shipping_method: null,
          carrier_name: null,
          label_reference: null,
          label_document_url: null,
          tracking_identifier: null,
          postage_provider_name: null,
          postage_provider_mode: null,
          postage_provider_shipment_id: null,
          postage_provider_label_id: null,
          postage_rate_id: null,
          postage_service_level: null,
          postage_amount_cents: null,
          postage_currency: null,
          label_status: "not-purchased",
          label_error_code: null,
          label_error_message: null,
          label_refund_status: null,
          label_refund_reference: null,
          status: "awaiting-package",
          package_status: "awaiting-package",
          package_count: null,
          current_exception_type: null,
          current_exception_notes: null,
          created_at: "2026-04-02T00:00:00.000Z",
          updated_at: "2026-04-02T00:00:00.000Z",
          packing_started_at: null,
          package_prepared_at: null,
          label_attached_at: null,
          label_voided_at: null,
          dispatched_at: null,
          delivered_at: null,
          returned_at: null,
          cancelled_at: null,
          exception_raised_at: null,
          line_count: 1,
          total_quantity: 1,
          lines: [
            {
              line_id: "spl_1",
              order_line_id: "oli_1",
              catalog_catalog_item_id: "cat_1",
              product_id: "cat_1::",
              item_title: "Charizard",
              item_subtitle: null,
              product_summary: "Condition: Near Mint",
              quantity: 1,
              packing_confirmed_quantity: 0,
              packing_confirmed_at: null,
            },
          ],
          exceptions: [],
          address_override_audits: [],
          postage_label_operations: [],
          postage_provider_events: [],
        })) as never,
    ),
    projectors: [],
  };
}

describe("fulfillment shipment routes", () => {
  it("issue-7171-read-only-recovery-route performs one authorized GET and never reissues the mutation", async () => {
    const services = createServices();
    const app = buildSellerApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_seller",
        accountId: "acc_seller",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["fulfillment.view", "fulfillment.manage"],
      },
      services,
    });
    const response = await app.request("/account/sales/shipments/shp_1/mutation-recovery", {
      method: "GET",
      headers: { "Idempotency-Key": MUTATION_HEADERS["Idempotency-Key"] },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      commitReceipt: { eventId: "evt_latest", globalPosition: "7" },
    });
    expect(services.recoverShipmentMutation).toHaveBeenCalledWith(
      {
        shipmentId: "shp_1",
        sellerAccountId: "acc_seller",
        mutationAttemptId: MUTATION_HEADERS["Idempotency-Key"],
      },
      expect.objectContaining({ tenantId: "tnt_identity" }),
    );
    for (const mutation of [services.startPackingShipment, services.packShipment, services.purchaseUspsLabel]) {
      expect(mutation).not.toHaveBeenCalled();
    }
  });

  describe("what a refused or failed request says", () => {
    const seller = {
      sessionId: "ses_1",
      tenantId: "tnt_identity",
      userId: "usr_seller",
      accountId: "acc_seller",
      membershipId: "mbr_1",
      roleKey: "owner",
      permissions: ["fulfillment.view", "fulfillment.manage"],
    };
    const failed = "Something went wrong on our side. Try again, and contact support if it keeps happening.";
    const answers = async (error: unknown) => {
      const fail = vi.fn(async () => Promise.reject(error));
      const app = buildSellerApp({
        actor: seller,
        services: { ...createServices(), recoverShipmentMutation: fail, startPackingShipment: fail },
      });
      const shipment = "/account/sales/shipments/shp_1";
      return [
        await app.request(`${shipment}/mutation-recovery`, { headers: MUTATION_HEADERS }),
        await app.request(`${shipment}/packing/start`, { method: "POST", headers: MUTATION_HEADERS, body: "{}" }),
      ];
    };

    it.each([
      new FulfillmentDomainError("Shipment not found."),
      new ShipmentAdmissionBusyError(),
      new ShipmentHistoryPoisonedError(),
      new FulfillmentMutationConflictError(),
    ])("tells a refusal in its own words: $message", async (error) => {
      const [recovery, start] = await answers(error);
      expect([recovery!.status, start!.status]).toEqual([409, 400]);
      for (const response of [recovery!, start!]) {
        await expect(response.json()).resolves.toMatchObject({ error: { message: error.message } });
      }
    });

    it.each([
      ["a failed read", () => new Error('canceling statement on "fulfillment_shipments"')],
      ["a mistake in our code", () => new TypeError("Cannot read properties of undefined")],
      [
        "a stored event this release does not know",
        () => {
          try {
            return assertNever({ type: "fulfillment.shipment.repainted", data: { name: "Ada" } } as never);
          } catch (error) {
            return error;
          }
        },
      ],
    ])("answers %s in general words and logs it", async (_name, make) => {
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const error = make();
        const [recovery, start] = await answers(error);
        expect([recovery!.status, start!.status]).toEqual([409, 400]);
        for (const response of [recovery!, start!]) {
          await expect(response.json()).resolves.toMatchObject({ error: { message: failed } });
        }
        expect(consoleError).toHaveBeenCalledTimes(2);
        expect(consoleError).toHaveBeenCalledWith("A shipment request failed on our side.", error);
      } finally {
        consoleError.mockRestore();
      }
    });
  });

  it("answers the seller's command center for the current account and needs fulfillment.view", async () => {
    const services = createServices();
    const seller = {
      sessionId: "ses_1",
      tenantId: "tnt_identity",
      userId: "usr_1",
      accountId: "acc_seller",
      membershipId: "mbr_1",
      roleKey: "owner",
    };
    const app = buildSellerApp({ actor: { ...seller, permissions: ["fulfillment.view"] }, services });

    const response = await app.fetch(new Request("http://fulfillment.test/account/sales/shipments/command-center"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      source: "fulfillment-ship-by",
      buckets: [],
      queue: [],
      totalNeedingAttention: 0,
    });
    expect(services.getSellerCommandCenter).toHaveBeenCalledWith({ sellerAccountId: "acc_seller" });
    expect(services.getSellerShipment).not.toHaveBeenCalled();

    const denied = buildSellerApp({ actor: { ...seller, permissions: [] }, services: createServices() });
    const refused = await denied.fetch(new Request("http://fulfillment.test/account/sales/shipments/command-center"));
    expect(refused.status).toBe(403);
  });

  it("lists seller shipments for the current account", async () => {
    const services = createServices();
    const app = buildSellerApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_1",
        accountId: "acc_seller",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["fulfillment.view", "fulfillment.manage"],
      },
      services,
    });

    const response = await app.fetch(new Request("http://fulfillment.test/account/sales/shipments"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      items: [],
      total: 0,
      count: 0,
    });
    expect(services.listSellerShipments).toHaveBeenCalledWith({
      sellerAccountId: "acc_seller",
      limit: 50,
      offset: 0,
    });
  });

  it("returns the seller's shipment detail with its action plan", async () => {
    const services = createServices();
    const [slip] = await services.listSellerPackingSlips({ sellerAccountId: "acc_seller", shipmentIds: ["shp_1"] });
    vi.mocked(services.getSellerShipment).mockResolvedValueOnce({
      ...slip!,
      status: "label-attached",
      label_status: "purchased",
      conflicts: [
        {
          order_id: "ord_1",
          conflict_kind: "cancellation",
          origin: "order-cancelled",
          reason: "buyer-cancelled",
          shipment_status: "label-attached",
          detected_at: "2026-04-02T00:16:00.000Z",
        },
      ],
    } as never);
    const app = buildSellerApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_seller",
        accountId: "acc_seller",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["fulfillment.view"],
      },
      services,
    });

    const response = await app.fetch(new Request("http://fulfillment.test/account/sales/shipments/shp_1"));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.shipment_id).toBe("shp_1");
    expect(body.action_plan).toEqual({
      status: "label-attached",
      primary: "void-label",
      disclosed: ["raise-exception"],
      terminal: false,
    });
    expect(services.getSellerShipment).toHaveBeenCalledWith("shp_1", "acc_seller");
  });

  it("rejects seller package updates without fulfillment manage permission", async () => {
    const app = buildSellerApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_1",
        accountId: "acc_seller",
        membershipId: "mbr_1",
        roleKey: "viewer",
        permissions: ["fulfillment.view"],
      },
      services: createServices(),
    });

    const response = await app.fetch(
      new Request("http://fulfillment.test/account/sales/shipments/shp_1/pack", {
        method: "POST",
        headers: MUTATION_HEADERS,
        body: JSON.stringify({ packageCount: 1 }),
      }),
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "authorization_forbidden",
        message: "Forbidden.",
      },
    });
  });

  it("returns packing slips for selected seller shipments", async () => {
    const services = createServices();
    const app = buildSellerApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_seller",
        accountId: "acc_seller",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["fulfillment.view"],
      },
      services,
    });

    const response = await app.fetch(
      new Request("http://fulfillment.test/account/sales/shipments/packing-slips?shipmentIds=shp_1,shp_2"),
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.count).toBe(2);
    expect(body.items[0]).toMatchObject({
      shipment_id: "shp_1",
      order_id: "ord_1",
      lines: [
        expect.objectContaining({
          item_title: "Charizard",
          quantity: 1,
        }),
      ],
    });
    expect(JSON.stringify(body)).not.toContain("price");
    expect(JSON.stringify(body)).not.toContain("payment");
    expect(services.listSellerPackingSlips).toHaveBeenCalledWith({
      sellerAccountId: "acc_seller",
      shipmentIds: ["shp_1", "shp_2"],
    });
  });

  it("rejects packing slip batches without selected shipments", async () => {
    const services = createServices();
    const app = buildSellerApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_seller",
        accountId: "acc_seller",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["fulfillment.view"],
      },
      services,
    });

    const response = await app.fetch(new Request("http://fulfillment.test/account/sales/shipments/packing-slips"));

    expect(response.status).toBe(400);
    expect(services.listSellerPackingSlips).not.toHaveBeenCalled();
  });

  it("rejects packing slip batches without an authenticated seller", async () => {
    const services = createServices();
    const app = buildSellerApp({
      actor: null,
      services,
    });

    const response = await app.fetch(
      new Request("http://fulfillment.test/account/sales/shipments/packing-slips?shipmentIds=shp_1"),
    );

    expect(response.status).toBe(401);
    expect(services.listSellerPackingSlips).not.toHaveBeenCalled();
  });

  it("rejects packing slip batches without fulfillment view permission", async () => {
    const services = createServices();
    const app = buildSellerApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_seller",
        accountId: "acc_seller",
        membershipId: "mbr_1",
        roleKey: "viewer",
        permissions: [],
      },
      services,
    });

    const response = await app.fetch(
      new Request("http://fulfillment.test/account/sales/shipments/packing-slips?shipmentIds=shp_1"),
    );

    expect(response.status).toBe(403);
    expect(services.listSellerPackingSlips).not.toHaveBeenCalled();
  });

  it("rejects packing slip batches over one hundred shipments", async () => {
    const services = createServices();
    const app = buildSellerApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_seller",
        accountId: "acc_seller",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["fulfillment.view"],
      },
      services,
    });
    const shipmentIds = Array.from({ length: 101 }, (_, index) => `shp_${index}`).join(",");

    const response = await app.fetch(
      new Request(`http://fulfillment.test/account/sales/shipments/packing-slips?shipmentIds=${shipmentIds}`),
    );

    expect(response.status).toBe(400);
    expect(services.listSellerPackingSlips).not.toHaveBeenCalled();
  });

  it("drives the seller shipment lifecycle through documented API actions", async () => {
    const services = createServices();
    const app = buildSellerApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_seller",
        accountId: "acc_seller",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["fulfillment.view", "fulfillment.manage"],
      },
      services,
    });

    const startPackingResponse = await app.fetch(
      new Request("http://fulfillment.test/account/sales/shipments/shp_1/packing/start", {
        method: "POST",
        headers: MUTATION_HEADERS,
        body: JSON.stringify({}),
      }),
    );
    const packResponse = await app.fetch(
      new Request("http://fulfillment.test/account/sales/shipments/shp_1/packing/lines/spl_1", {
        method: "POST",
        headers: MUTATION_HEADERS,
        body: JSON.stringify({ confirmedQuantity: 1 }),
      }),
    );
    const completePackingResponse = await app.fetch(
      new Request("http://fulfillment.test/account/sales/shipments/shp_1/pack", {
        method: "POST",
        headers: MUTATION_HEADERS,
        body: JSON.stringify({ packageCount: 1 }),
      }),
    );
    const dispatchResponse = await app.fetch(
      new Request("http://fulfillment.test/account/sales/shipments/shp_1/dispatch", {
        method: "POST",
        headers: MUTATION_HEADERS,
      }),
    );
    const deliverResponse = await app.fetch(
      new Request("http://fulfillment.test/account/sales/shipments/shp_1/deliver", {
        method: "POST",
        headers: MUTATION_HEADERS,
      }),
    );

    expect(startPackingResponse.status).toBe(200);
    await expect(startPackingResponse.json()).resolves.toEqual({
      id: "shp_1",
      version: 2,
      status: "packing",
    });
    expect(packResponse.status).toBe(200);
    await expect(packResponse.json()).resolves.toEqual({
      id: "shp_1",
      lineId: "spl_1",
      version: 3,
      confirmedQuantity: 1,
    });
    expect(completePackingResponse.status).toBe(200);
    await expect(completePackingResponse.json()).resolves.toEqual({
      id: "shp_1",
      version: 2,
      status: "packed",
    });
    expect(dispatchResponse.status).toBe(200);
    await expect(dispatchResponse.json()).resolves.toEqual({
      id: "shp_1",
      version: 4,
      status: "dispatched",
    });
    expect(deliverResponse.status).toBe(200);
    await expect(deliverResponse.json()).resolves.toEqual({
      id: "shp_1",
      version: 5,
      status: "delivered",
    });
    expect(services.packShipment).toHaveBeenCalledWith(
      {
        shipmentId: "shp_1",
        sellerAccountId: "acc_seller",
        packageCount: 1,
        mutationAttemptId: "018f47d2-9d2a-4d68-8f33-6fb718c3f001",
      },
      expect.any(Object),
    );
    expect(services.setPackingLineQuantity).toHaveBeenCalledWith(
      {
        shipmentId: "shp_1",
        sellerAccountId: "acc_seller",
        lineId: "spl_1",
        confirmedQuantity: 1,
        mutationAttemptId: "018f47d2-9d2a-4d68-8f33-6fb718c3f001",
      },
      expect.any(Object),
    );
    expect(services.startPackingShipment).toHaveBeenCalledWith(
      {
        shipmentId: "shp_1",
        sellerAccountId: "acc_seller",
        mutationAttemptId: "018f47d2-9d2a-4d68-8f33-6fb718c3f001",
      },
      expect.any(Object),
    );
    expect(services.dispatchShipment).toHaveBeenCalledWith(
      {
        shipmentId: "shp_1",
        sellerAccountId: "acc_seller",
        mutationAttemptId: "018f47d2-9d2a-4d68-8f33-6fb718c3f001",
      },
      expect.any(Object),
    );
    expect(services.deliverShipment).toHaveBeenCalledWith(
      {
        shipmentId: "shp_1",
        sellerAccountId: "acc_seller",
        mutationAttemptId: "018f47d2-9d2a-4d68-8f33-6fb718c3f001",
      },
      expect.any(Object),
    );
  });

  it("routes seller cancellation through the aggregate-authoritative service", async () => {
    const services = createServices();
    const app = buildSellerApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_seller",
        accountId: "acc_seller",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["fulfillment.view", "fulfillment.manage"],
      },
      services,
    });
    const response = await app.fetch(
      new Request("http://fulfillment.test/account/sales/shipments/shp_1/cancel", {
        method: "POST",
        headers: MUTATION_HEADERS,
        body: JSON.stringify({}),
      }),
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ id: "shp_1", version: 5, status: "cancelled" });
    expect(services.cancelShipment).toHaveBeenCalledWith(
      expect.objectContaining({ shipmentId: "shp_1", sellerAccountId: "acc_seller" }),
      expect.objectContaining({ tenantId: "tnt_identity" }),
    );
  });

  it.each([
    ["dispatch", "dispatchShipment"],
    ["label/purchase", "purchaseUspsLabel"],
  ] as const)(
    "tells the seller of a disputed order why it can't ship, with a code of its own (%s)",
    async (path, step) => {
      const services = createServices();
      vi.mocked(services[step]).mockRejectedValueOnce(new PaymentDisputedError("open"));
      const app = buildSellerApp({
        actor: {
          sessionId: "ses_1",
          tenantId: "tnt_identity",
          userId: "usr_seller",
          accountId: "acc_seller",
          membershipId: "mbr_1",
          roleKey: "owner",
          permissions: ["fulfillment.view", "fulfillment.manage"],
        },
        services,
      });
      const response = await app.fetch(
        new Request(`http://fulfillment.test/account/sales/shipments/shp_1/${path}`, {
          method: "POST",
          headers: MUTATION_HEADERS,
          body: JSON.stringify({}),
        }),
      );
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        error: { code: "payment_disputed", message: new PaymentDisputedError("open").message },
      });
    },
  );

  it("surfaces the aggregate refusal for a shipment without a matching order-cancelled conflict", async () => {
    const services = createServices();
    const fraudOnlyState = {
      ...initialFulfillmentShipmentState,
      shipmentId: "shp_1" as never,
      orderId: "ord_1" as never,
      buyerAccountId: "acc_buyer" as never,
      sellerAccountId: "acc_seller" as never,
      status: "packing" as const,
      packageStatus: "packing" as const,
      conflicts: [
        {
          orderId: "ord_1" as never,
          conflictKind: "cancellation" as const,
          origin: "payment-fraud-warning" as const,
          reason: null,
          shipmentStatus: "packing" as const,
        },
      ],
    };
    vi.mocked(services.cancelShipment).mockImplementationOnce(async () => {
      const events = decideFulfillmentShipment(fraudOnlyState, {
        type: "CancelShipment",
        cancelledAt: "2026-08-02T12:00:00.000Z",
      });
      return { shipmentId: "shp_1", version: events.length + 1 };
    });
    const app = buildSellerApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_seller",
        accountId: "acc_seller",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["fulfillment.view", "fulfillment.manage"],
      },
      services,
    });
    const response = await app.fetch(
      new Request("http://fulfillment.test/account/sales/shipments/shp_1/cancel", {
        method: "POST",
        headers: MUTATION_HEADERS,
        body: JSON.stringify({}),
      }),
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: "validation_failed",
        message: "Only shipments with an order cancellation conflict can be cancelled.",
      },
    });
    expect(services.cancelShipment).toHaveBeenCalledTimes(1);
  });

  it("refuses the real seller cancel route for an awaiting-package shipment without a conflict", async () => {
    const store = createInMemoryEventStore();
    const checkpoints = new Map<string, GlobalPosition>();
    const checkpointStore: ProjectionCheckpointStore = {
      loadCheckpoint: async (projectorName) => checkpoints.get(projectorName) ?? ZERO_GLOBAL_POSITION,
      saveCheckpoint: async (projectorName, checkpoint) => {
        checkpoints.set(projectorName, checkpoint);
      },
    };
    const db = {
      query: vi.fn(async (sql: string) =>
        sql.includes("FROM fulfillment_shipment_pages")
          ? {
              rows: [
                {
                  shipment_id: "shp_real",
                  seller_account_id: "acc_seller",
                  status: "awaiting-package",
                  package_status: "awaiting-package",
                },
              ],
            }
          : { rows: [] },
      ),
    };
    const services = createFulfillmentShipmentRuntime({
      eventStore: store.eventStore,
      checkpointStore,
      db: db as never,
    });
    const context = {
      tenantId: "tnt_identity" as never,
      audit: { performedByUserId: "usr_seller" as never, forAccountId: "acc_seller" as never },
    };
    const addressSnapshot = {
      name: "Buyer",
      company: null,
      line1: "2 Market St",
      line2: null,
      city: "Chicago",
      state: "IL",
      postalCode: "60601",
      country: "US",
      phone: null,
      email: null,
    } as const;
    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_real",
      command: {
        type: "CreateShipment",
        shipmentId: "shp_real" as never,
        orderId: "ord_real" as never,
        buyerAccountId: "acc_buyer" as never,
        sellerAccountId: "acc_seller" as never,
        shippingOption: "standard",
        shippingDestinationSnapshot: addressSnapshot,
        shippingOriginSnapshot: { ...addressSnapshot, name: "Seller" },
        lines: [
          {
            lineId: "spl_real" as never,
            orderLineId: "oli_real",
            catalogItemId: "cat_real",
            productId: "cat_real::",
            itemTitle: "Route fixture",
            itemSubtitle: null,
            productSummary: null,
            quantity: 1,
          },
        ],
        createdAt: "2026-08-02T11:00:00.000Z",
      },
      context,
    });
    const app = buildSellerApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_seller",
        accountId: "acc_seller",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["fulfillment.view", "fulfillment.manage"],
      },
      services,
    });

    const response = await app.fetch(
      new Request("http://fulfillment.test/account/sales/shipments/shp_real/cancel", {
        method: "POST",
        headers: MUTATION_HEADERS,
        body: JSON.stringify({}),
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: "validation_failed",
        message: "This shipment can't be cancelled because its order hasn't been cancelled.",
      },
    });
    const events = store.readAllEvents();
    expect(events.map((event) => event.eventType)).not.toContain("fulfillment.shipment.cancelled");
    const state = events
      .map((event) => ({ type: event.eventType, data: event.payload }) as never)
      .reduce(evolveFulfillmentShipment, initialFulfillmentShipmentState);
    expect(state.status).toBe("awaiting-package");
  });

  it("purchases a USPS label through the configured postage provider path", async () => {
    const services = createServices();
    const app = buildSellerApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_seller",
        accountId: "acc_seller",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["fulfillment.view", "fulfillment.manage"],
      },
      services,
    });

    const response = await app.fetch(
      new Request("http://fulfillment.test/account/sales/shipments/shp_1/label/purchase", {
        method: "POST",
        headers: MUTATION_HEADERS,
        body: JSON.stringify({
          serviceLevel: "USPS_GROUND_ADVANTAGE",
          senderName: "Seller",
          senderStreet1: "1 Main St",
          senderCity: "Austin",
          senderState: "TX",
          senderPostalCode: "78701",
          senderCountry: "US",
          recipientName: "Buyer",
          recipientStreet1: "2 Market St",
          recipientCity: "Chicago",
          recipientState: "IL",
          recipientPostalCode: "60601",
          recipientCountry: "US",
          packageLengthInches: 7,
          packageWidthInches: 5,
          packageHeightInches: 1,
          packageWeightOunces: 4,
        }),
      }),
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({
      id: "shp_1",
      version: 3,
      status: "label-attached",
      trackingIdentifier: "940000000000000000",
    });
    expect(body).not.toHaveProperty("jobId");
    expect(body).not.toHaveProperty("pollUrl");
    expect(services.purchaseUspsLabel).toHaveBeenCalledWith(
      {
        shipmentId: "shp_1",
        sellerAccountId: "acc_seller",
        serviceLevel: "USPS_GROUND_ADVANTAGE",
        overrideReason: null,
        sender: expect.objectContaining({
          name: "Seller",
          postalCode: "78701",
        }),
        recipient: expect.objectContaining({
          name: "Buyer",
          postalCode: "60601",
        }),
        package: {
          lengthInches: 7,
          widthInches: 5,
          heightInches: 1,
          weightOunces: 4,
        },
        mutationAttemptId: "018f47d2-9d2a-4d68-8f33-6fb718c3f001",
      },
      expect.any(Object),
    );
  });

  it.each([
    [
      new TypeError("Cannot read properties of undefined (reading 'find')"),
      "Something went wrong on our side. Try again, and contact support if it keeps happening.",
    ],
    [new FulfillmentDomainError("Shipment not found."), "Shipment not found."],
  ])("answers a mistake in our code in plain words and a refusal in its own: %s", async (error, message) => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const services = createServices();
    vi.mocked(services.purchaseUspsLabel).mockRejectedValueOnce(error);
    const app = buildSellerApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_seller",
        accountId: "acc_seller",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["fulfillment.view", "fulfillment.manage"],
      },
      services,
    });

    const response = await app.fetch(
      new Request("http://fulfillment.test/account/sales/shipments/shp_1/label/purchase", {
        method: "POST",
        headers: MUTATION_HEADERS,
        body: "{}",
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: { message } });
    expect(logged.mock.calls.map((call) => call[1])).toEqual(error instanceof TypeError ? [error] : []);
    logged.mockRestore();
  });

  it("leaves the USPS service to the package when the request names none", async () => {
    const services = createServices();
    const app = buildSellerApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_seller",
        accountId: "acc_seller",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["fulfillment.view", "fulfillment.manage"],
      },
      services,
    });

    const response = await app.fetch(
      new Request("http://fulfillment.test/account/sales/shipments/shp_1/label/purchase", {
        method: "POST",
        headers: MUTATION_HEADERS,
        body: "{}",
      }),
    );

    expect(response.status).toBe(200);
    expect(services.purchaseUspsLabel).toHaveBeenCalledWith(
      expect.objectContaining({ shipmentId: "shp_1", serviceLevel: null }),
      expect.any(Object),
    );
  });

  it("accepts provider postage webhooks without account authentication", async () => {
    const services = createServices();
    const app = new Hono();
    const rawBody = JSON.stringify({ id: "evt_1" });

    app.route("/api/fulfillment/provider", createPostageProviderWebhookRoutes(services));

    const response = await app.fetch(
      new Request("http://fulfillment.test/api/fulfillment/provider/postage/webhooks", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-provider-test": "present",
        },
        body: rawBody,
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      status: "recorded",
      providerEventId: "evt_1",
      processingResult: "delivered",
    });
    expect(services.processPostageProviderWebhook).toHaveBeenCalledWith(
      {
        rawBody,
        method: "POST",
        path: "/api/fulfillment/provider/postage/webhooks",
        headers: expect.any(Headers),
      },
      {
        tenantId: "tnt_identity",
        audit: {
          performedByUserId: "usr_identity_system",
          forAccountId: "acc_identity_system",
        },
      },
    );
  });

  it("returns a retryable error when postage webhook processing fails after verification", async () => {
    const services = {
      ...createServices(),
      processPostageProviderWebhook: vi.fn(async () => {
        throw new Error("simulated postage webhook commit conflict");
      }),
    };
    const app = new Hono();
    app.route("/api/fulfillment/provider", createPostageProviderWebhookRoutes(services));

    const response = await app.fetch(
      new Request("http://fulfillment.test/api/fulfillment/provider/postage/webhooks", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-provider-test": "present",
        },
        body: JSON.stringify({ id: "evt_1" }),
      }),
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "postage_webhook_processing_failed",
        message: "Something went wrong on our side. Try again, and contact support if it keeps happening.",
      },
    });
  });

  it("tells the provider why a webhook could not be verified", async () => {
    const message = "EasyPost webhook signature verification failed.";
    const app = new Hono();
    app.route(
      "/api/fulfillment/provider",
      createPostageProviderWebhookRoutes({
        ...createServices(),
        processPostageProviderWebhook: vi.fn(async () => Promise.reject(new Error(message))),
      }),
    );

    const response = await app.request("/api/fulfillment/provider/postage/webhooks", { method: "POST", body: "{}" });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: { code: "postage_webhook_rejected", message } });
  });
});
