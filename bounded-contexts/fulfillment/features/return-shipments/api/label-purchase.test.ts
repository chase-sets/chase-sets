import { describe, expect, it, vi } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  PostageLabelProviderError,
  type PostageLabelProvider,
  type PurchasedPostageLabel,
} from "@chase-sets/postage-labels";
import { createReturnFacilityDirectory, type ReturnFacilityDirectory } from "../domain/facility-directory";
import { createReturnShipmentLabelPurchaseService, type ReturnLabelDirective } from "./label-purchase";
import type { ReturnShipmentLinkageSource } from "../read-model/linkage";

const context: EventStoreContext = {
  tenantId: "tnt_fulfillment" as never,
  audit: { performedByUserId: "usr_ops" as never, forAccountId: "acc_ops" as never },
};

function directoryWith(
  overrides: Partial<Parameters<typeof createReturnFacilityDirectory>[0][number]> = {},
): ReturnFacilityDirectory {
  return createReturnFacilityDirectory([
    {
      facilityId: "fac_east",
      configVersion: "v1",
      effectiveAt: "2026-01-01T00:00:00.000Z",
      supportedReturnPrograms: ["platform-custody"],
      supportedCarriers: ["usps"],
      supportedRegions: ["us-east"],
      packageConstraints: { maxWeightOunces: 80, maxLengthInches: 24, maxWidthInches: 18, maxHeightInches: 12 },
      postalAddress: {
        name: "Returns East",
        line1: "100 Dock St",
        city: "Newark",
        state: "NJ",
        postalCode: "07102",
        country: "US",
      },
      restrictedRouting: { operationalContact: "ops@internal", internalRoutingCode: "EAST-42" },
      displayName: "Chase Sets Returns (East)",
      displayInstructions: "Include the packing slip.",
      ...overrides,
    },
  ]);
}

function directive(overrides: Partial<ReturnLabelDirective> = {}): ReturnLabelDirective {
  return {
    returnShipmentId: "rsh_1" as never,
    remedyId: "rmd_1" as never,
    supportRequestId: "sup_1" as never,
    orderId: "ord_1" as never,
    outboundShipmentId: "shp_1" as never,
    affectedOrderLineIds: ["oli_1"],
    returnProgram: "platform-custody",
    carrier: "usps",
    region: "us-east",
    serviceLevel: "usps_ground_advantage",
    shipFromSnapshot: {
      name: "Buyer",
      line1: "2 Market St",
      city: "Chicago",
      state: "IL",
      postalCode: "60601",
      country: "US",
    },
    packageRequirements: { weightOunces: 10, lengthInches: 9, widthInches: 6, heightInches: 2 },
    costPayer: "platform",
    costAllocationReference: "cov_1",
    estimatedPostageAmountCents: 450,
    selectionPolicyVersion: "facility-selection-v1",
    shipByDeadlineAt: "2026-06-10T00:00:00.000Z",
    returnByDeadlineAt: "2026-06-20T00:00:00.000Z",
    policyVersion: "return-policy-v1",
    idempotencyKey: "authz-1",
    ...overrides,
  };
}

/** In-memory stand-in for the return-label operation ledger, keyed by operation_key. */
function createLedgerDb() {
  const ops = new Map<string, Record<string, unknown>>();
  const db = {
    query: vi.fn(async (sql: string, params?: readonly unknown[]) => {
      const p = params ?? [];
      if (sql.includes("WITH reserved_operation")) {
        const key = String(p[0]);
        const existing = ops.get(key);
        if (!existing || (existing.status === "failed" && existing.operation_kind !== "purchase-label")) {
          const row = {
            operation_key: p[0],
            operation_kind: p[1],
            return_shipment_id: p[2],
            remedy_id: p[3],
            provider_name: p[4],
            provider_mode: p[5],
            idempotency_key: p[6],
            request_json: JSON.parse(String(p[7] ?? "{}")),
            status: "pending",
            provider_shipment_id: null,
            provider_label_id: null,
            tracking_identifier: null,
            error_message: null,
            created_at: p[8],
            updated_at: p[8],
            completed_at: null,
          };
          ops.set(key, row);
          return { rows: [{ ...row, operation_reserved: true }] };
        }
        return { rows: [{ ...existing, operation_reserved: false }] };
      }
      if (sql.includes("SET status = 'provider-succeeded'")) {
        const op = ops.get(String(p[0]));
        if (op) {
          op.status = "provider-succeeded";
          op.provider_shipment_id = p[1];
          op.provider_label_id = p[2];
          op.tracking_identifier = p[3];
          op.updated_at = p[4];
        }
        return { rows: [] };
      }
      if (sql.includes("SET status = 'succeeded'")) {
        const op = ops.get(String(p[0]));
        if (op) {
          op.status = "succeeded";
          op.provider_shipment_id = p[1];
          op.provider_label_id = p[2];
          op.tracking_identifier = p[3];
          op.completed_at = p[4];
          op.updated_at = p[4];
        }
        return { rows: [] };
      }
      if (sql.includes("SET status = 'failed'")) {
        const op = ops.get(String(p[0]));
        if (op) {
          op.status = "failed";
          op.error_message = p[1];
          op.completed_at = p[2];
          op.updated_at = p[2];
        }
        return { rows: [] };
      }
      if (sql.includes("FROM fulfillment_return_shipment_label_operations")) {
        const kind = p[2];
        const rows = [...ops.values()].filter(
          (o) => ["pending", "provider-succeeded"].includes(String(o.status)) && (!kind || o.operation_kind === kind),
        );
        return { rows };
      }
      return { rows: [] };
    }),
    peek: (key: string) => ops.get(key),
  };
  return db;
}

function purchasedLabel(idempotencyKey: string): PurchasedPostageLabel {
  const suffix = idempotencyKey.replace(/[^a-zA-Z0-9]/g, "").slice(-8) || "TEST";
  return {
    providerName: "sandbox-usps",
    providerMode: "test",
    providerShipmentId: `ps_${suffix}`,
    providerLabelId: `pl_${suffix}`,
    providerRateId: `rate_${suffix}`,
    carrierName: "USPS",
    serviceLevel: "usps_ground_advantage",
    labelReference: `lbl_${suffix}`,
    labelDocumentUrl: `https://sandbox.test/return-labels/${suffix}.pdf`,
    trackingIdentifier: `9400${suffix.padStart(18, "0").slice(0, 18)}`,
    postageAmountCents: 499,
    postageCurrency: "USD",
    purchasedAt: "2026-06-02T00:00:00.000Z",
  };
}

function createRecordingProvider(overrides: Partial<PostageLabelProvider> = {}): PostageLabelProvider {
  return {
    providerName: "sandbox-usps",
    providerMode: "test",
    purchaseUspsLabel: vi.fn(async (request) => purchasedLabel(request.idempotencyKey)),
    voidLabel: vi.fn(async () => ({
      providerName: "sandbox-usps",
      providerMode: "test" as const,
      refundReference: "refund_1",
      refundStatus: "submitted",
      voidedAt: "2026-06-02T12:00:00.000Z",
    })),
    ...overrides,
  };
}

function buildService(
  deps: {
    provider?: PostageLabelProvider;
    directory?: ReturnFacilityDirectory;
    linkageSource?: ReturnShipmentLinkageSource;
    now?: () => string;
  } = {},
) {
  const { eventStore, readAllEvents } = createInMemoryEventStore();
  const db = createLedgerDb();
  const provider = deps.provider ?? createRecordingProvider();
  const loadLinkageSource = vi.fn(
    async () =>
      deps.linkageSource ?? {
        supportOrderId: "ord_1",
        supportAffectedOrderLineIds: ["oli_1"],
        remedySupportRequestId: "sup_1",
        remedyReturnDirective: "return-to-platform",
        shipmentOrderId: "ord_1",
        shipmentOrderLineIds: ["oli_1"],
      },
  );
  const service = createReturnShipmentLabelPurchaseService({
    eventStore,
    db: db as never,
    postageLabelProvider: provider,
    facilityDirectory: deps.directory ?? directoryWith(),
    loadLinkageSource,
    now: deps.now ?? (() => "2026-06-02T00:00:00.000Z"),
  });
  return { service, eventStore, db, provider, loadLinkageSource, readAllEvents };
}

function eventTypes(readAllEvents: () => readonly { eventType: string }[]) {
  return readAllEvents().map((event) => event.eventType);
}

describe("return-shipment label purchase", () => {
  it("creates one shipment routed to the facility snapshot and a customer-safe label with recorded cost", async () => {
    const { service, provider, readAllEvents } = buildService();
    const result = await service.issueReturnLabel(directive(), context);

    expect(result.outcome).toBe("label-ready");
    if (result.outcome !== "label-ready") throw new Error("expected label-ready");
    expect(result.labelDocumentUrl).toContain("return-labels");
    expect(result.postageAmountCents).toBe(499);
    expect(provider.purchaseUspsLabel).toHaveBeenCalledTimes(1);

    const events = readAllEvents();
    const requested = events.find((e) => e.eventType === "fulfillment.return-shipment.requested.v2");
    const ready = events.find((e) => e.eventType === "fulfillment.return-shipment.label-ready.v1");
    expect((requested?.payload as { destinationSnapshot: { facilityId: string } }).destinationSnapshot.facilityId).toBe(
      "fac_east",
    );
    // Fulfillment records the declared cost payer; it never charges a seller for platform postage.
    expect((requested?.payload as { costPayer: string }).costPayer).toBe("platform");
    expect((ready?.payload as { postageAmountCents: number }).postageAmountCents).toBe(499);
    expect((ready?.payload as { estimatedPostageAmountCents: number }).estimatedPostageAmountCents).toBe(450);
    expect((ready?.payload as { postageProviderLabelId: string }).postageProviderLabelId).toContain("pl_");

    // The label routes buyer -> facility.
    const call = (provider.purchaseUspsLabel as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(call).toMatchObject({ subjectKind: "return-shipment", subjectId: "rsh_1" });
    expect(call.sender.city).toBe("Chicago");
    expect(call.recipient.city).toBe("Newark");
  });

  it("routes an ordinary support return back to the immutable seller origin without facility selection", async () => {
    const { service, provider, readAllEvents } = buildService({
      directory: createReturnFacilityDirectory([]),
      linkageSource: {
        supportOrderId: "ord_1",
        supportAffectedOrderLineIds: ["oli_1"],
        remedySupportRequestId: "sup_1",
        remedyReturnDirective: "return-to-seller",
        shipmentOrderId: "ord_1",
        shipmentOrderLineIds: ["oli_1"],
      },
    });
    const result = await service.issueReturnLabel(
      directive({
        returnDirective: "return-to-seller",
        destinationSnapshot: {
          destinationType: "seller",
          sellerAccountId: "acc_seller",
          snapshotVersion: "outbound-shipment-origin-v1",
          displayName: "Seller return",
          displayInstructions: "Use the provided label and keep the carrier receipt until the return is complete.",
          postalAddress: {
            name: "Seller",
            line1: "8 Seller St",
            city: "Madison",
            state: "WI",
            postalCode: "53703",
            country: "US",
          },
          region: "us",
          selectedAt: "2026-06-02T00:00:00.000Z",
        },
        costPayer: "seller",
      }),
      context,
    );

    expect(result.outcome).toBe("label-ready");
    const requested = readAllEvents().find((entry) => entry.eventType === "fulfillment.return-shipment.requested.v2");
    expect(requested?.payload).toMatchObject({
      returnDirective: "return-to-seller",
      costPayer: "seller",
      destinationSnapshot: { destinationType: "seller", sellerAccountId: "acc_seller" },
    });
    const call = (provider.purchaseUspsLabel as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(call).toMatchObject({ subjectKind: "return-shipment", subjectId: "rsh_1" });
    expect(call.recipient.city).toBe("Madison");
  });

  it("is idempotent under retries: a second directive buys no second label", async () => {
    const { service, provider, loadLinkageSource, readAllEvents } = buildService();
    const first = await service.issueReturnLabel(directive(), context);
    const second = await service.issueReturnLabel(directive(), context);

    expect(first.outcome).toBe("label-ready");
    expect(second.outcome).toBe("label-ready");
    expect(provider.purchaseUspsLabel).toHaveBeenCalledTimes(1);
    expect(loadLinkageSource).toHaveBeenCalledTimes(1);
    const readyCount = eventTypes(readAllEvents).filter(
      (t) => t === "fulfillment.return-shipment.label-ready.v1",
    ).length;
    expect(readyCount).toBe(1);
  });

  it("rejects reusing a return-shipment identity across support cases from immutable state", async () => {
    const { service, provider, loadLinkageSource } = buildService();
    await service.issueReturnLabel(directive(), context);

    const conflicting = await service.issueReturnLabel(directive({ supportRequestId: "sup_other" as never }), context);

    expect(conflicting).toMatchObject({ outcome: "failed", failureReason: "invalid-return-linkage" });
    expect(provider.purchaseUspsLabel).toHaveBeenCalledTimes(1);
    expect(loadLinkageSource).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["support case/order", { supportOrderId: "ord_other" }],
    ["remedy/case", { remedySupportRequestId: "sup_other" }],
    ["outbound shipment/order", { shipmentOrderId: "ord_other" }],
    ["affected line/shipment", { shipmentOrderLineIds: ["oli_other"] }],
  ])("rejects invalid %s linkage before buying a label", async (_label, mismatch) => {
    const { service, provider, readAllEvents } = buildService({
      linkageSource: {
        supportOrderId: "ord_1",
        supportAffectedOrderLineIds: ["oli_1"],
        remedySupportRequestId: "sup_1",
        remedyReturnDirective: "return-to-platform",
        shipmentOrderId: "ord_1",
        shipmentOrderLineIds: ["oli_1"],
        ...mismatch,
      },
    });

    const result = await service.issueReturnLabel(directive(), context);

    expect(result).toMatchObject({ outcome: "failed", failureReason: "invalid-return-linkage" });
    expect(provider.purchaseUspsLabel).not.toHaveBeenCalled();
    expect(readAllEvents()).toHaveLength(0);
  });

  it("does not buy a second label when the provider times out after success", async () => {
    let attempted = 0;
    const provider = createRecordingProvider({
      purchaseUspsLabel: vi.fn(async () => {
        attempted += 1;
        throw new PostageLabelProviderError({ kind: "provider", message: "gateway timeout" });
      }),
      recoverPurchasedUspsLabel: vi.fn(async (request) => purchasedLabel(request.idempotencyKey)),
    });
    const { service, readAllEvents } = buildService({ provider });
    const result = await service.issueReturnLabel(directive(), context);

    expect(result.outcome).toBe("label-ready");
    expect(attempted).toBe(1);
    expect(provider.recoverPurchasedUspsLabel).toHaveBeenCalledTimes(1);
    const readyCount = eventTypes(readAllEvents).filter(
      (t) => t === "fulfillment.return-shipment.label-ready.v1",
    ).length;
    expect(readyCount).toBe(1);
  });

  it("fails with no-eligible-facility when the region has no facility", async () => {
    const { service, readAllEvents } = buildService({ directory: directoryWith({ supportedRegions: ["us-west"] }) });
    const result = await service.issueReturnLabel(directive(), context);
    expect(result).toMatchObject({ outcome: "failed", failureReason: "no-eligible-facility", returnShipmentId: null });
    // Nothing was created, so there is no reverse-shipment stream to leak.
    expect(eventTypes(readAllEvents)).toHaveLength(0);
  });

  it("fails with unsupported-parcel when the route matches but the parcel is too large", async () => {
    const { service } = buildService();
    const result = await service.issueReturnLabel(
      directive({ packageRequirements: { weightOunces: 999, lengthInches: 9, widthInches: 6, heightInches: 2 } }),
      context,
    );
    expect(result).toMatchObject({ outcome: "failed", failureReason: "unsupported-parcel" });
  });

  it("fails with invalid-buyer-address when the return address is malformed", async () => {
    const { service } = buildService();
    const result = await service.issueReturnLabel(
      directive({ shipFromSnapshot: { name: "", line1: "", city: "", state: "", postalCode: "", country: "" } }),
      context,
    );
    expect(result).toMatchObject({ outcome: "failed", failureReason: "invalid-buyer-address" });
  });

  it("leaves a request it could not store to be tried again, instead of calling it a duplicate", async () => {
    const { service, eventStore, provider, readAllEvents } = buildService();
    vi.spyOn(eventStore, "appendToStream").mockRejectedValueOnce(new Error("connection lost"));

    await expect(service.issueReturnLabel(directive(), context)).rejects.toThrow("connection lost");
    expect(readAllEvents()).toEqual([]);
    expect(provider.purchaseUspsLabel).not.toHaveBeenCalled();

    expect(await service.issueReturnLabel(directive(), context)).toMatchObject({ outcome: "label-ready" });
    expect(provider.purchaseUspsLabel).toHaveBeenCalledTimes(1);
  });

  it("answers a request the return shipment itself refuses, since trying again would not help", async () => {
    const { service, provider } = buildService();
    const shipByDeadlineAt = "2026-06-20T00:00:00.000Z";
    const returnByDeadlineAt = "2026-06-10T00:00:00.000Z";

    expect(await service.issueReturnLabel(directive({ shipByDeadlineAt, returnByDeadlineAt }), context)).toEqual({
      outcome: "failed",
      returnShipmentId: null,
      failureReason: "duplicate-authorization",
      failureDetail: "Return-by deadline cannot precede the ship-by deadline.",
    });
    expect(provider.purchaseUspsLabel).not.toHaveBeenCalled();
  });

  it("records a machine-readable failure fact when the provider rejects the purchase", async () => {
    const provider = createRecordingProvider({
      purchaseUspsLabel: vi.fn(async () => {
        throw new PostageLabelProviderError({
          kind: "validation",
          message: "address undeliverable",
          nothingBought: true,
        });
      }),
      recoverPurchasedUspsLabel: vi.fn(async () => null),
    });
    const { service, db, readAllEvents } = buildService({ provider });
    const result = await service.issueReturnLabel(directive(), context);

    expect(result).toMatchObject({ outcome: "failed", failureReason: "label-purchase-rejected" });
    expect(eventTypes(readAllEvents)).toContain("fulfillment.return-shipment.label-purchase-failed.v1");
    expect(db.peek("return-shipment:rsh_1:purchase-label")?.status).toBe("failed");
    // Nothing was bought, so there is nothing to look for.
    expect(provider.recoverPurchasedUspsLabel).not.toHaveBeenCalled();
  });

  it("does not buy again after a purchase failed", async () => {
    const provider = createRecordingProvider({
      purchaseUspsLabel: vi.fn(async () => {
        throw new PostageLabelProviderError({
          kind: "validation",
          message: "address undeliverable",
          nothingBought: true,
        });
      }),
    });
    const { service, readAllEvents } = buildService({ provider });
    const first = await service.issueReturnLabel(directive(), context);
    const facts = eventTypes(readAllEvents);

    expect(await service.issueReturnLabel(directive(), context)).toEqual(first);
    expect(provider.purchaseUspsLabel).toHaveBeenCalledTimes(1);
    expect(eventTypes(readAllEvents)).toEqual(facts);
  });

  /** A purchase whose request ended without an answer, on a clock the test moves. */
  function unansweredPurchase(recover: PostageLabelProvider["recoverPurchasedUspsLabel"]) {
    const startedAt = Date.parse("2026-06-02T00:00:00.000Z");
    let elapsedMs = 0;
    const provider = createRecordingProvider({
      purchaseUspsLabel: vi.fn(async () => {
        throw new PostageLabelProviderError({ kind: "provider", message: "gateway timeout" });
      }),
      recoverPurchasedUspsLabel: recover,
    });
    const built = buildService({ provider, now: () => new Date(startedAt + elapsedMs).toISOString() });
    return {
      ...built,
      after: (ms: number) => {
        elapsedMs = ms;
      },
      operation: () => built.db.peek("return-shipment:rsh_1:purchase-label"),
      facts: () => eventTypes(built.readAllEvents).slice(1),
    };
  }
  const waiting = { outcome: "in-progress", returnShipmentId: "rsh_1" };
  const minutes = 60 * 1000;

  it("attaches a label that appears after the first lookup, without buying a second one", async () => {
    let sold = false;
    const recover = vi.fn(async (request: { idempotencyKey: string }) =>
      sold ? purchasedLabel(request.idempotencyKey) : null,
    );
    const { service, provider, after, operation, facts } = unansweredPurchase(recover);

    expect(await service.issueReturnLabel(directive(), context)).toEqual(waiting);
    expect(operation()?.status).toBe("pending");
    after(5 * minutes);
    const pass = { checked: 1, attached: 0, failed: 0, voided: 0, refused: 0, problems: [] };
    expect(await service.reconcileStaleReturnLabelPurchases()).toEqual(pass);
    expect(await service.issueReturnLabel(directive(), context)).toEqual(waiting);
    expect(operation()?.status).toBe("pending");
    expect(facts()).toEqual([]);

    sold = true;
    after(10 * minutes);
    expect(await service.reconcileStaleReturnLabelPurchases()).toEqual({ ...pass, attached: 1 });
    expect(operation()?.status).toBe("succeeded");
    expect(await service.issueReturnLabel(directive(), context)).toMatchObject({ outcome: "label-ready" });
    expect(facts()).toEqual(["fulfillment.return-shipment.label-ready.v1"]);
    expect(provider.purchaseUspsLabel).toHaveBeenCalledTimes(1);
  });

  it("gives up on an unanswered purchase after 30 minutes, and never buys again", async () => {
    const { service, provider, after, operation, facts } = unansweredPurchase(vi.fn(async () => null));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await service.issueReturnLabel(directive(), context)).toEqual(waiting);
      expect(warn.mock.calls).toEqual([
        ["A return label purchase returned no label.", { returnShipmentId: "rsh_1", error: "postage_provider_error" }],
      ]);
    } finally {
      warn.mockRestore();
    }

    after(30 * minutes - 1);
    expect(await service.reconcileStaleReturnLabelPurchases()).toMatchObject({ checked: 1, failed: 0 });
    expect(operation()?.status).toBe("pending");
    after(30 * minutes);
    expect(await service.reconcileStaleReturnLabelPurchases()).toMatchObject({ checked: 1, failed: 1 });
    expect(operation()?.status).toBe("failed");

    for (let again = 0; again < 2; again += 1)
      expect(await service.issueReturnLabel(directive(), context)).toMatchObject({
        outcome: "failed",
        failureReason: "provider-error",
      });
    expect(facts()).toEqual(["fulfillment.return-shipment.label-purchase-failed.v1"]);
    expect(provider.purchaseUspsLabel).toHaveBeenCalledTimes(1);
  });

  const refusedText = "Unable to verify Jane Doe, 417 Montgomery Street, San Francisco CA 94104";
  it.each([
    [
      "EasyPost's error code and status",
      new PostageLabelProviderError({
        kind: "provider",
        message: refusedText,
        providerCode: "SHIPMENT.PURCHASE.FAILURE",
        httpStatus: 422,
      }),
      { code: "SHIPMENT.PURCHASE.FAILURE", status: 422 },
    ],
    [
      "the status of an answer without a code",
      new PostageLabelProviderError({ kind: "provider", message: refusedText, httpStatus: 502 }),
      { code: null, status: 502 },
    ],
    ["the name of any other error", new TypeError(refusedText), { error: "TypeError" }],
    ["nothing of a thrown text", refusedText, { error: "unknown" }],
  ])("logs %s for an unanswered purchase, and never the message", async (_logged, failure, expected) => {
    const provider = createRecordingProvider({
      purchaseUspsLabel: vi.fn(async () => {
        throw failure;
      }),
      recoverPurchasedUspsLabel: vi.fn(async () => null),
    });
    const { service } = buildService({ provider });
    const logged = (["debug", "info", "log", "warn", "error"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => {}),
    );
    try {
      expect(await service.issueReturnLabel(directive(), context)).toEqual(waiting);
      expect(logged.flatMap((spy) => spy.mock.calls)).toEqual([
        ["A return label purchase returned no label.", { returnShipmentId: "rsh_1", ...expected }],
      ]);
    } finally {
      for (const spy of logged) spy.mockRestore();
    }
  });

  it("records a purchase that stopped halfway as failed, and does not buy again", async () => {
    // The purchase and the first recovery both end without an answer, as they do when a worker dies.
    const provider = createRecordingProvider({
      purchaseUspsLabel: vi.fn(async () => {
        throw new Error("connection lost");
      }),
      recoverPurchasedUspsLabel: vi.fn().mockRejectedValueOnce(new Error("connection lost")).mockResolvedValue(null),
    });
    let now = "2026-06-02T00:00:00.000Z";
    const { service, readAllEvents } = buildService({ provider, now: () => now });
    await expect(service.issueReturnLabel(directive(), context)).rejects.toThrow("connection lost");
    expect(await service.issueReturnLabel(directive(), context)).toEqual({
      outcome: "in-progress",
      returnShipmentId: "rsh_1",
    });
    now = "2026-06-02T00:30:00.000Z";
    expect(await service.reconcileStaleReturnLabelPurchases()).toEqual({
      checked: 1,
      attached: 0,
      failed: 1,
      voided: 0,
      refused: 0,
      problems: [],
    });

    for (let again = 0; again < 2; again += 1) {
      expect(await service.issueReturnLabel(directive(), context)).toMatchObject({
        outcome: "failed",
        failureReason: "provider-error",
        failureDetail: "No purchased provider label was recoverable for the stale return-label operation.",
      });
    }
    expect(provider.purchaseUspsLabel).toHaveBeenCalledTimes(1);
    expect(
      eventTypes(readAllEvents).filter((type) => type === "fulfillment.return-shipment.label-purchase-failed.v1"),
    ).toHaveLength(1);
  });

  it("voids an unused label and is idempotent on a repeated void", async () => {
    const { service, provider } = buildService();
    await service.issueReturnLabel(directive(), context);

    const voided = await service.voidReturnLabel({ returnShipmentId: "rsh_1", reason: "case cancelled" }, context);
    expect(voided).toMatchObject({ outcome: "voided", refundStatus: "submitted" });
    expect(provider.voidLabel).toHaveBeenCalledTimes(1);

    const again = await service.voidReturnLabel({ returnShipmentId: "rsh_1" }, context);
    expect(again).toMatchObject({ outcome: "noop", reason: "already-voided" });
    expect(provider.voidLabel).toHaveBeenCalledTimes(1);
  });

  it("reads how an earlier refund stands instead of asking for it blindly", async () => {
    const provider = createRecordingProvider({
      refundUspsShipment: vi.fn(async () => ({ status: "refunded" as const, refundReference: "refund_earlier" })),
    });
    const { service, db, readAllEvents } = buildService({ provider });
    await service.issueReturnLabel(directive(), context);

    expect(await service.voidReturnLabel({ returnShipmentId: "rsh_1" }, context)).toMatchObject({
      outcome: "voided",
      refundStatus: "refunded",
    });
    expect(provider.refundUspsShipment).toHaveBeenCalledExactlyOnceWith({
      providerShipmentId: db.peek("return-shipment:rsh_1:purchase-label")?.provider_shipment_id,
    });
    expect(provider.voidLabel).not.toHaveBeenCalled();
    const voided = readAllEvents().find((event) => event.eventType === "fulfillment.return-shipment.label-voided.v1");
    expect(voided?.payload).toMatchObject({
      refundStatus: "refunded",
      refundReference: "refund_earlier",
      voidedAt: "2026-06-02T00:00:00.000Z",
    });
  });

  it("keeps the label when the carrier refuses the refund, and voids it once the carrier takes it back", async () => {
    const refundUspsShipment = vi
      .fn<NonNullable<PostageLabelProvider["refundUspsShipment"]>>()
      .mockResolvedValueOnce({ status: "rejected", refundReference: null })
      .mockResolvedValue({ status: "submitted", refundReference: "refund_1" });
    const { service, db, readAllEvents } = buildService({ provider: createRecordingProvider({ refundUspsShipment }) });
    await service.issueReturnLabel(directive(), context);

    expect(await service.voidReturnLabel({ returnShipmentId: "rsh_1" }, context)).toEqual({
      outcome: "refused",
      returnShipmentId: "rsh_1",
      reason: "refund-refused",
    });
    expect(db.peek("return-shipment:rsh_1:void-label")?.status).toBe("failed");
    expect(eventTypes(readAllEvents)).not.toContain("fulfillment.return-shipment.label-voided.v1");

    expect(await service.voidReturnLabel({ returnShipmentId: "rsh_1" }, context)).toMatchObject({
      outcome: "voided",
      refundStatus: "submitted",
    });
  });

  const useAccount = (provider: PostageLabelProvider, providerMode: PostageLabelProvider["providerMode"]) =>
    Object.assign(provider, { providerMode });

  it("looks a bought label up only with the account that bought it", async () => {
    let sold = false;
    const recover = vi.fn(async (request: { idempotencyKey: string }) =>
      sold ? purchasedLabel(request.idempotencyKey) : null,
    );
    const { service, provider, operation } = unansweredPurchase(recover);
    await service.issueReturnLabel(directive(), context);
    // A worker that stopped after the purchase leaves the label on its row, and not on the return.
    Object.assign(operation()!, {
      status: "provider-succeeded",
      provider_shipment_id: "ps_1",
      provider_label_id: "pl_1",
      tracking_identifier: "9400",
    });
    recover.mockClear();
    sold = true;

    useAccount(provider, "production");
    expect(await service.issueReturnLabel(directive(), context)).toEqual(waiting);
    expect(recover).not.toHaveBeenCalled();
    expect(operation()?.status).toBe("provider-succeeded");

    useAccount(provider, "test");
    expect(await service.issueReturnLabel(directive(), context)).toMatchObject({ outcome: "label-ready" });
    expect(provider.purchaseUspsLabel).toHaveBeenCalledTimes(1);
  });

  it("asks only the account that bought the label to take it back", async () => {
    const refundUspsShipment = vi.fn(async () => ({ status: "submitted" as const, refundReference: "refund_1" }));
    const provider = createRecordingProvider({ refundUspsShipment });
    const { service, db, readAllEvents } = buildService({ provider });
    await service.issueReturnLabel(directive(), context);

    const elsewhere =
      "This return label was bought with another postage account, so its refund has to be requested there.";
    useAccount(provider, "production");
    await expect(service.voidReturnLabel({ returnShipmentId: "rsh_1" }, context)).rejects.toThrow(elsewhere);
    expect(refundUspsShipment).not.toHaveBeenCalled();
    expect(provider.voidLabel).not.toHaveBeenCalled();
    // The try is kept, so the deadline sweep gets to the other returns first next time.
    expect(db.peek("return-shipment:rsh_1:void-label")).toMatchObject({
      status: "failed",
      provider_name: "sandbox-usps",
      provider_mode: "test",
      error_message: elsewhere,
    });
    expect(eventTypes(readAllEvents)).not.toContain("fulfillment.return-shipment.label-voided.v1");

    useAccount(provider, "test");
    expect(await service.voidReturnLabel({ returnShipmentId: "rsh_1" }, context)).toMatchObject({ outcome: "voided" });
    expect(refundUspsShipment).toHaveBeenCalledTimes(1);
  });

  it("keeps reconciling the other purchases when one cannot be read, always as the system", async () => {
    let failing = true;
    const provider = createRecordingProvider({
      purchaseUspsLabel: vi.fn(async () => {
        throw new Error("connection lost");
      }),
      recoverPurchasedUspsLabel: vi.fn(async (request) => {
        if (failing || request.idempotencyKey.includes("rsh_1:")) throw new Error("12 Buyer Street");
        return purchasedLabel(request.idempotencyKey);
      }),
    });
    const { service, db, readAllEvents } = buildService({ provider });
    for (const returnShipmentId of ["rsh_1", "rsh_2"]) {
      await expect(
        service.issueReturnLabel(directive({ returnShipmentId: returnShipmentId as never }), context),
      ).rejects.toThrow();
    }
    failing = false;

    expect(await service.reconcileStaleReturnLabelPurchases()).toEqual({
      checked: 2,
      attached: 1,
      failed: 0,
      voided: 0,
      refused: 0,
      problems: [{ returnShipmentId: "rsh_1", detail: "Error" }],
    });
    expect(db.peek("return-shipment:rsh_1:purchase-label")?.status).toBe("pending");
    expect(db.peek("return-shipment:rsh_2:purchase-label")?.status).toBe("succeeded");
    const ready = readAllEvents().filter((event) => event.eventType === "fulfillment.return-shipment.label-ready.v1");
    expect(ready).toHaveLength(1);
    expect(ready[0]).toMatchObject({
      tenantId: "tnt_fulfillment",
      performedByUserId: "usr_fulfillment_system",
      forAccountId: "acc_fulfillment_system",
    });
  });
});
