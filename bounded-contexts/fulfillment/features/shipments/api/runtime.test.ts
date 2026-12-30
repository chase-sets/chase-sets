import { describe, expect, it, vi } from "vitest";
import { buildTransportEvent, createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { ProjectionCheckpointStore } from "@chase-sets/event-core/projector";
import type {
  AppendToStreamInput,
  GlobalPosition,
  ReadAllInput,
  ReadStreamInput,
  StoredEvent,
} from "@chase-sets/event-core/storage";
import type {
  PostageLabelProvider,
  PostageProviderWebhookGateway,
  UspsShipmentRefund,
} from "@chase-sets/postage-labels";
import { PostageLabelProviderError } from "@chase-sets/postage-labels";
import type { PackagePlan } from "@chase-sets/product-measures";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import { recordFulfillmentPostageLabelOperationPending } from "../read-model/queries";
import { buildFulfillmentOrderProjectionHandlers } from "../integrations/source/source-projection";
import { createFulfillmentShipmentRuntime } from "./runtime";
import { createId } from "@chase-sets/primitives/typed-ids";
import { parseAdmissionIdentity } from "@chase-sets/order-groups";
import { FulfillmentDomainError, ShipmentAdmissionBusyError } from "../domain/common";
import { FulfillmentMutationConflictError, ShipmentHistoryPoisonedError } from "../domain/mutation-attempt";

describe("Shipment Group admission authority", () => {
  const now = "2026-10-04T00:00:00.000Z";
  const context = {
    tenantId: "tnt_admission" as never,
    audit: { performedByUserId: "usr_buyer" as never, forAccountId: "acc_buyer" as never },
  };
  const identity = parseAdmissionIdentity({
    requestId: "request",
    sourceGeneration: 1,
    draftKey: "draft",
    anchorShipmentId: createId("shp"),
    anchorOrderId: createId("ord"),
    proposedMemberOrderId: createId("ord"),
    groupId: createId("ogr"),
    quoteFingerprint: "quote",
  });
  async function fixture(wrap: (store: EventStore) => EventStore = (store) => store) {
    const memory = createInMemoryEventStore();
    const runtime = createFulfillmentShipmentRuntime({
      eventStore: wrap(memory.eventStore),
      checkpointStore: createCheckpointStore(),
      db: {
        query: vi.fn().mockResolvedValue({
          rows: [
            createPackedShipmentRow({
              shipment_id: identity.anchorShipmentId,
              status: "awaiting-package",
              package_status: "pending",
            }),
          ],
        }),
      },
    });
    const streamId = `fulfillment.shipment-${identity.anchorShipmentId}`;
    await runtime.commandHandler({
      streamId,
      context,
      command: {
        type: "CreateShipment",
        shipmentId: identity.anchorShipmentId,
        orderId: identity.anchorOrderId,
        buyerAccountId: "acc_buyer" as never,
        sellerAccountId: "acc_seller" as never,
        shippingOption: "standard",
        createdAt: now,
        shippingDestinationSnapshot,
        shippingOriginSnapshot,
        lines: [
          {
            lineId: "spl_test" as never,
            orderLineId: "line",
            catalogItemId: "cat_test" as never,
            productId: "cat_test::",
            itemTitle: "Card",
            itemSubtitle: null,
            productSummary: null,
            quantity: 1,
          },
        ],
      },
    });
    return { ...memory, runtime, streamId, authority: runtime.shipmentGroupAdmissionAuthority };
  }
  it.each(["startPackingShipment", "packShipment", "cancelShipment"] as const)(
    "busy %s consumes no attempt and the same ID succeeds after Abort",
    async (method) => {
      const f = await fixture();
      await f.authority.reserve(identity, context);
      const params = {
        shipmentId: identity.anchorShipmentId,
        sellerAccountId: "acc_seller",
        packageCount: 1,
        mutationAttemptId: "018f47d2-9d2a-4d68-8f33-6fb718c7829a",
      };
      const before = f.readAllEvents();
      await expect(f.runtime[method](params, context)).rejects.toBeInstanceOf(ShipmentAdmissionBusyError);
      expect(f.readAllEvents()).toEqual(before);
      await f.authority.abort({ ...identity, reason: "cancelled" }, context);
      if (method === "packShipment") {
        await f.runtime.commandHandler({
          streamId: f.streamId,
          context,
          command: { type: "StartShipmentPacking", startedAt: now },
        });
        await f.runtime.commandHandler({
          streamId: f.streamId,
          context,
          command: { type: "ConfirmShipmentPackingLine", lineId: "spl_test" as never, confirmedAt: now },
        });
      }
      if (method === "cancelShipment") {
        await f.runtime.commandHandler({
          streamId: f.streamId,
          context,
          command: { type: "StartShipmentPacking", startedAt: now },
        });
        await f.runtime.commandHandler({
          streamId: f.streamId,
          context,
          command: {
            type: "CancelShipment",
            cancelledAt: now,
            cancellationSignal: {
              orderId: identity.anchorOrderId,
              origin: "order-cancelled",
              reason: "buyer-cancelled",
            },
          },
        });
      }
      await expect(f.runtime[method](params, context)).resolves.toMatchObject({
        shipmentId: identity.anchorShipmentId,
      });
      expect(f.readAllEvents().filter((event) => event.streamId !== f.streamId)).toHaveLength(1);
    },
  );
  it.each(["StartShipmentPacking", "CancelShipment"] as const)(
    "reloads a reserve after concurrent %s wins the expected-version append",
    async (type) => {
      let enter!: () => void;
      let release!: () => void;
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      const resume = new Promise<void>((resolve) => {
        release = resolve;
      });
      let gated = false;
      const f = await fixture((store) => ({
        ...store,
        appendToStream: async (input) => {
          if (!gated && input.events[0]?.eventType === "fulfillment.shipment-group.admission-reserved") {
            gated = true;
            enter();
            await resume;
          }
          return store.appendToStream(input);
        },
      }));
      const reserve = f.authority.reserve(identity, context);
      await entered;
      await f.runtime.commandHandler({
        streamId: f.streamId,
        context,
        command: type === "StartShipmentPacking" ? { type, startedAt: now } : { type, cancelledAt: now },
      });
      release();
      expect(await reserve).toEqual({ status: type === "CancelShipment" ? "cancelled" : "packing-started" });
      expect(f.readAllEvents().at(-1)).toMatchObject({
        eventType: "fulfillment.shipment-group.admission-rejected",
        streamVersion: 3,
      });
      expect(f.readAllEvents().some((event) => event.eventType.endsWith("admission-reserved"))).toBe(false);
    },
  );
  it("serializes competing reservations and replays a duplicate without another receipt", async () => {
    const f = await fixture();
    const other = {
      ...identity,
      requestId: "other",
      sourceGeneration: 2,
      groupId: createId("ogr"),
      quoteFingerprint: "other",
    };
    const results = await Promise.all([f.authority.reserve(identity, context), f.authority.reserve(other, context)]);
    expect(results.map((result) => result.status).sort()).toEqual(["accepted", "identity-conflict"]);
    const before = f.readAllEvents();
    await Promise.all([f.authority.reserve(identity, context), f.authority.reserve(other, context)]);
    expect(f.readAllEvents()).toEqual(before);
  });
  it.each(["missing", "order", "tenant"])("rejects %s binding with no write", async (kind) => {
    const f = await fixture();
    const before = f.readAllEvents();
    const input =
      kind === "missing"
        ? { ...identity, anchorShipmentId: createId("shp") }
        : kind === "order"
          ? { ...identity, anchorOrderId: createId("ord") }
          : identity;
    expect(
      await f.authority.reserve(input, kind === "tenant" ? { ...context, tenantId: "tnt_foreign" as never } : context),
    ).toEqual({ status: "identity-conflict" });
    expect(f.readAllEvents()).toEqual(before);
  });
  it.each(["reserve", "commit", "abort"] as const)(
    "strictly rejects malformed and extra %s fields before append",
    async (method) => {
      const f = await fixture();
      const before = f.readAllEvents();
      const valid =
        method === "commit"
          ? { ...identity, anchorOrderVersion: 2 }
          : method === "abort"
            ? { ...identity, reason: "cancelled" as const }
            : identity;
      const invalid: unknown[] = [
        null,
        [],
        { ...valid, callerClock: now },
        { ...valid, sellerAccountId: "acc_seller" },
      ];
      for (const key of Object.keys(valid)) invalid.push({ ...valid, [key]: undefined }, { ...valid, [key]: {} });
      for (const input of invalid) {
        // Deliberately malformed boundary values, not a production capability cast.
        await expect(f.authority[method](input as never, context)).rejects.toThrow();
      }
      expect(f.readAllEvents()).toEqual(before);
    },
  );
  it.each(["unexpected", "mixed tenant", "repeated creation", "repeated reservation", "wrong receipt version"])(
    "poisons %s history before any write",
    async (kind) => {
      const f = await fixture();
      await f.authority.reserve(identity, context);
      const events = f.streams.get(f.streamId)!;
      const last = events.at(-1)!;
      if (kind === "unexpected") events[1] = { ...last, eventType: "fulfillment.unknown" };
      if (kind === "mixed tenant") events[1] = { ...last, tenantId: "tnt_foreign" as never };
      if (kind === "repeated creation") events[1] = { ...events[0]!, streamVersion: 2 };
      if (kind === "repeated reservation")
        events.push({ ...last, streamVersion: 3, payload: { ...last.payload, shipmentVersion: 3 } });
      if (kind === "wrong receipt version") events[1] = { ...last, payload: { ...last.payload, shipmentVersion: 9 } };
      const count = f.readAllEvents().length;
      await expect(f.authority.reserve(identity, context)).rejects.toBeInstanceOf(ShipmentHistoryPoisonedError);
      expect(f.readAllEvents()).toHaveLength(count);
    },
  );
});

function webhookReceiptQueryResult(sql: string, values: readonly unknown[] = []) {
  if (sql.includes("WITH inserted AS") && sql.includes("fulfillment_postage_provider_events")) {
    return {
      rows: [
        {
          provider_event_id: values[0],
          payload_hash: values[11],
          handoff_state: "reserved",
          processing_result: "reserved",
          inserted: true,
        },
      ],
      rowCount: 1,
    };
  }
  if (sql.includes("SET claim_token") && sql.includes("fulfillment_postage_provider_events")) {
    return { rows: [{ provider_event_id: values[0] }], rowCount: 1 };
  }
  if (sql.includes("INSERT INTO fulfillment_postage_provider_events")) {
    return { rows: [{ provider_event_id: values[0] }], rowCount: 1 };
  }
  return null;
}

function createCheckpointStore(): ProjectionCheckpointStore {
  const checkpoints = new Map<string, GlobalPosition>();

  return {
    loadCheckpoint: async (projectorName) => checkpoints.get(projectorName) ?? ZERO_GLOBAL_POSITION,
    saveCheckpoint: async (projectorName, checkpoint) => {
      checkpoints.set(projectorName, checkpoint);
    },
  };
}

const shippingDestinationSnapshot = {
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

const shippingOriginSnapshot = {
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
} as const;

const parcelShippingPlan: PackagePlan = {
  packagePlanVersion: "measured-package-plan-v1",
  packageCount: 1,
  missingProductIds: [],
  letterEligibility: {
    eligible: false,
    reasons: ["declared-value-requires-parcel"],
  },
  postagePolicySnapshot: {
    policyVersion: "operator-postage-v1",
    parcelRequired: true,
    parcelReasons: ["declared-value-requires-parcel"],
    signatureRequired: true,
    signatureReasons: ["declared-value-requires-signature"],
    insuranceRequired: false,
    insuranceReasons: [],
    insuredValueAmount: null,
    shippingEvidenceTier: "signature-confirmed",
  },
  packages: [
    {
      packageId: "pkg_1",
      mailpieceClass: "parcel",
      lengthInches: 8,
      widthInches: 6,
      heightInches: 2,
      weightOunces: 5.25,
      billableWeightOunces: 6,
      serviceLevel: "standard-parcel",
      productMeasureVersions: ["test-measure-v1"],
    },
  ],
};

const insuredShippingPlan: PackagePlan = {
  ...parcelShippingPlan,
  postagePolicySnapshot: {
    ...parcelShippingPlan.postagePolicySnapshot!,
    insuranceRequired: true,
    insuranceReasons: ["declared-value-requires-insurance"],
    insuredValueAmount: "500.00",
    shippingEvidenceTier: "carrier-insured",
  },
};

const letterShippingPlan: PackagePlan = {
  packagePlanVersion: "measured-package-plan-v1",
  packageCount: 1,
  missingProductIds: [],
  letterEligibility: {
    eligible: true,
    reasons: [],
  },
  postagePolicySnapshot: {
    policyVersion: "operator-postage-v1",
    parcelRequired: false,
    parcelReasons: [],
    signatureRequired: false,
    signatureReasons: [],
    insuranceRequired: false,
    insuranceReasons: [],
    insuredValueAmount: null,
    shippingEvidenceTier: "letter-untracked",
  },
  packages: [
    {
      packageId: "pkg_1",
      mailpieceClass: "letter",
      lengthInches: 9.5,
      widthInches: 4.125,
      heightInches: 0.012,
      weightOunces: 0.47,
      billableWeightOunces: 0.47,
      serviceLevel: "letter",
      productMeasureVersions: ["test-measure-v1"],
    },
  ],
};

const purchasedSandboxLabel = {
  providerName: "sandbox-usps",
  providerMode: "test" as const,
  providerShipmentId: "sandbox_shipment_1",
  providerLabelId: "sandbox_label_1",
  providerRateId: "sandbox_rate_1",
  carrierName: "USPS",
  serviceLevel: "USPS_GROUND_ADVANTAGE",
  labelReference: "sandbox_label_1",
  labelDocumentUrl: "https://sandbox.test/label.pdf",
  trackingIdentifier: "940000000000000000",
  postageAmountCents: 499,
  postageCurrency: "USD",
  purchasedAt: "2026-04-02T00:10:00.000Z",
};

async function seedPackedShipmentAggregate(
  services: ReturnType<typeof createFulfillmentShipmentRuntime>,
  context: Parameters<ReturnType<typeof createFulfillmentShipmentRuntime>["commandHandler"]>[0]["context"],
  shipmentId = "shp_1",
) {
  await services.commandHandler({
    streamId: `fulfillment.shipment-${shipmentId}`,
    command: {
      type: "CreateShipment",
      shipmentId: shipmentId as never,
      orderId: "ord_1" as never,
      buyerAccountId: "acc_buyer" as never,
      sellerAccountId: "acc_seller" as never,
      shippingOption: "standard",
      shippingDestinationSnapshot,
      shippingOriginSnapshot,
      shippingPlanSnapshot: parcelShippingPlan,
      lines: [
        {
          lineId: "spl_1" as never,
          orderLineId: "oli_1",
          catalogItemId: "cat_1",
          productId: "cat_1::",
          itemTitle: "Charizard",
          itemSubtitle: null,
          productSummary: null,
          quantity: 1,
        },
      ],
      createdAt: "2026-04-02T00:00:00.000Z",
    },
    context,
  });
  await services.commandHandler({
    streamId: `fulfillment.shipment-${shipmentId}`,
    command: {
      type: "StartShipmentPacking",
      startedAt: "2026-04-02T00:03:00.000Z",
    },
    context,
  });
  await services.commandHandler({
    streamId: `fulfillment.shipment-${shipmentId}`,
    command: {
      type: "ConfirmShipmentPackingLine",
      lineId: "spl_1" as never,
      confirmedAt: "2026-04-02T00:04:00.000Z",
    },
    context,
  });
  await services.commandHandler({
    streamId: `fulfillment.shipment-${shipmentId}`,
    command: {
      type: "PrepareShipmentPackage",
      packageCount: 1,
      preparedAt: "2026-04-02T00:05:00.000Z",
    },
    context,
  });
}

async function seedAttachedShipmentAggregate(
  services: ReturnType<typeof createFulfillmentShipmentRuntime>,
  context: Parameters<ReturnType<typeof createFulfillmentShipmentRuntime>["commandHandler"]>[0]["context"],
) {
  await seedPackedShipmentAggregate(services, context);
  await services.commandHandler({
    streamId: "fulfillment.shipment-shp_1",
    command: {
      type: "AttachShipmentLabel",
      shippingMethod: "standard",
      carrierName: "USPS",
      labelReference: "synthetic_label_A",
      trackingIdentifier: "synthetic_tracking_A",
      postageProviderName: "synthetic-postage",
      postageProviderMode: "test",
      postageProviderShipmentId: "synthetic_shipment_A",
      postageProviderLabelId: "synthetic_label_A",
      postageAmountCents: 499,
      postageCurrency: "USD",
      attachedAt: "2026-09-10T00:01:00.000Z",
    },
    context,
  });
}

function createPackedShipmentRow(overrides: Record<string, unknown> = {}) {
  return {
    shipment_id: "shp_1",
    order_id: "ord_1",
    buyer_account_id: "acc_buyer",
    buyer_display_name: "Buyer",
    seller_account_id: "acc_seller",
    seller_display_name: "Seller",
    shipping_option: "standard",
    shipping_destination_snapshot: shippingDestinationSnapshot,
    shipping_origin_snapshot: shippingOriginSnapshot,
    shipping_plan_snapshot: parcelShippingPlan,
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
    status: "awaiting-label",
    package_status: "packed",
    package_count: 1,
    current_exception_type: null,
    current_exception_notes: null,
    created_at: "2026-04-02T00:00:00.000Z",
    updated_at: "2026-04-02T00:05:00.000Z",
    packing_started_at: "2026-04-02T00:03:00.000Z",
    package_prepared_at: "2026-04-02T00:05:00.000Z",
    label_attached_at: null,
    label_voided_at: null,
    cancelled_at: null,
    dispatched_at: null,
    delivered_at: null,
    returned_at: null,
    exception_raised_at: null,
    line_count: 1,
    total_quantity: 1,
    ...overrides,
  };
}

function createPostageOperationDb(shipmentRow = createPackedShipmentRow()) {
  let operation: Record<string, unknown> | null = null;
  const db = {
    query: vi.fn(async (sql: string, params?: readonly unknown[]) => {
      if (sql.includes("WITH reserved_operation")) {
        if (!operation || operation.status === "failed") {
          operation = {
            operation_key: params?.[0],
            operation_kind: params?.[1],
            subject_kind: params?.[2],
            subject_id: params?.[3],
            provider_name: params?.[4],
            provider_mode: params?.[5],
            idempotency_key: params?.[6],
            request_json: JSON.parse(String(params?.[7] ?? "{}")),
            status: "pending",
            provider_shipment_id: null,
            provider_label_id: null,
            tracking_identifier: null,
            error_message: null,
            created_at: params?.[8],
            updated_at: params?.[8],
            completed_at: null,
          };
          return { rows: [{ ...operation, operation_reserved: true }] };
        }
        return { rows: [{ ...operation, operation_reserved: false }] };
      }

      if (sql.includes("SET status = 'provider-succeeded'")) {
        operation = {
          ...operation,
          status: "provider-succeeded",
          provider_shipment_id: params?.[1],
          provider_label_id: params?.[2],
          tracking_identifier: params?.[3],
          updated_at: params?.[4],
        };
        return { rows: [] };
      }

      if (sql.includes("SET status = 'succeeded'")) {
        operation = {
          ...operation,
          status: "succeeded",
          provider_shipment_id: params?.[1],
          provider_label_id: params?.[2],
          tracking_identifier: params?.[3],
          completed_at: params?.[4],
          updated_at: params?.[4],
        };
        return { rows: [] };
      }

      if (sql.includes("SET status = 'failed'")) {
        operation = {
          ...operation,
          status: "failed",
          error_message: params?.[1],
          completed_at: params?.[2],
          updated_at: params?.[2],
        };
        return { rows: [] };
      }

      if (sql.includes("ORDER BY updated_at ASC, operation_key ASC")) {
        return operation && ["pending", "provider-succeeded"].includes(String(operation.status))
          ? { rows: [operation] }
          : { rows: [] };
      }

      if (sql.includes("FROM fulfillment_shipment_pages AS page")) {
        return { rows: [shipmentRow] };
      }

      return { rows: [] };
    }),
    readOperation: () => operation,
  };
  return db;
}

function createAuthoritativeVoidOperationDb(
  input: Readonly<{
    status: "reserved" | "ambiguous" | "provider-succeeded" | "failed-safe";
    providerResult: Readonly<{ refundStatus: "refunded" | "rejected"; refundReference: string; voidedAt: string }>;
    reserveAsExisting?: boolean;
  }>,
) {
  let operation = {
    operation_key: "postage-operation/v1:tnt_test:acc_seller:synthetic_digest_A",
    operation_id: "pop_synthetic_void_A",
    operation_kind: "void-label",
    subject_kind: "shipment",
    subject_id: "shp_1",
    tenant_id: "tnt_test",
    seller_account_id: "acc_seller",
    key_digest: "synthetic_digest_A",
    request_hash: "synthetic_request_hash_A",
    target_key: "void:shp_1:synthetic_label_A",
    provider_name: "synthetic-postage",
    provider_mode: "test",
    provider_idempotency_key: "synthetic_idempotency_A",
    provider_result_json: input.status === "provider-succeeded" ? input.providerResult : null,
    request_json: {
      providerShipmentId: "synthetic_shipment_A",
      providerLabelId: "synthetic_label_A",
      trackingIdentifier: "synthetic_tracking_A",
    },
    status: input.status as string,
    lifecycle_generation: 0,
    claim_token: null as string | null,
    claim_expires_at: null as string | null,
    closed_reason: (input.status === "ambiguous" ? "invocation-outcome-unknown" : null) as string | null,
    provider_invoked: input.status === "provider-succeeded" || input.status === "ambiguous",
    provider_shipment_id: "synthetic_shipment_A",
    provider_label_id: "synthetic_label_A",
    tracking_identifier: "synthetic_tracking_A",
    created_at: "2026-09-10T00:01:00.000Z",
    updated_at: "2026-09-10T00:02:00.000Z",
    completed_at: null,
  };
  let inserted = false;
  const db = {
    query: vi.fn(async (sql: string, values: readonly unknown[] = []) => {
      if (sql.includes("FROM fulfillment_shipment_pages AS page")) {
        return {
          rows: [
            createPackedShipmentRow({
              tenant_id: "tnt_test",
              status: "label-attached",
              label_status: "purchased",
              tracking_identifier: "synthetic_tracking_A",
              postage_provider_shipment_id: "synthetic_shipment_A",
              postage_provider_label_id: "synthetic_label_A",
            }),
          ],
        };
      }
      if (sql.includes("INSERT INTO fulfillment_postage_label_operations")) {
        if (input.reserveAsExisting || inserted) {
          operation = {
            ...operation,
            operation_key: String(values[0]),
            operation_kind: String(values[2]),
            subject_kind: String(values[3]),
            subject_id: String(values[4]),
            tenant_id: String(values[5]),
            seller_account_id: String(values[6]),
            key_digest: String(values[7]),
            request_hash: String(values[8]),
            target_key: String(values[9]),
          };
          return { rows: [] };
        }
        inserted = true;
        return { rows: [operation] };
      }
      if (sql.includes("FROM fulfillment_postage_label_operations AS operation")) {
        return { rows: [operation] };
      }
      if (sql.includes("SET claim_token = $4") && sql.includes("status = 'reserved'")) {
        if (operation.status !== "reserved") return { rows: [] };
        operation = {
          ...operation,
          lifecycle_generation: operation.lifecycle_generation + 1,
          claim_token: String(values[3]),
          claim_expires_at: String(values[4]),
        };
        return { rows: [operation] };
      }
      if (sql.includes("SET claim_token = $4") && sql.includes("status = 'provider-succeeded'")) {
        if (operation.status !== "provider-succeeded") return { rows: [] };
        operation = {
          ...operation,
          lifecycle_generation: operation.lifecycle_generation + 1,
          claim_token: String(values[3]),
          claim_expires_at: String(values[4]),
        };
        return { rows: [operation] };
      }
      if (sql.includes("SET claim_token = $4") && sql.includes("status = 'ambiguous'")) {
        if (operation.status !== "ambiguous") return { rows: [] };
        operation = {
          ...operation,
          lifecycle_generation: operation.lifecycle_generation + 1,
          claim_token: String(values[3]),
          claim_expires_at: String(values[4]),
        };
        return { rows: [operation] };
      }
      if (sql.includes("SET claim_token = NULL, claim_expires_at = NULL")) {
        operation = { ...operation, claim_token: null, claim_expires_at: null };
        return { rows: [] };
      }
      if (sql.includes("SET status = $6")) {
        operation = {
          ...operation,
          status: String(values[5]) as typeof operation.status,
          provider_result_json: values[10] == null ? operation.provider_result_json : JSON.parse(String(values[10])),
          closed_reason: values[11] == null ? operation.closed_reason : String(values[11]),
          updated_at: String(values[4]),
        };
        return { rows: [operation] };
      }
      return { rows: [], rowCount: 0 };
    }),
    readOperation: () => operation,
  };
  return db;
}

/** The operations table for one shipment's label purchases and the voids of labels it never used. */
function createPurchaseOperationsDb(seed?: "reserved" | "ambiguous") {
  type Row = Record<string, unknown> & {
    operation_id: string;
    operation_key: string;
    operation_kind: string;
    key_digest: string;
    status: string;
    lifecycle_generation: number;
    claim_token: string | null;
    claim_expires_at: string | null;
  };
  const blank = {
    subject_kind: "shipment",
    subject_id: "shp_1",
    tenant_id: "tnt_test",
    seller_account_id: "acc_seller",
    provider_name: "synthetic-postage",
    provider_mode: "test",
    provider_result_json: null,
    lifecycle_generation: 0,
    claim_token: null,
    claim_expires_at: null,
    closed_reason: null,
    provider_invoked: false,
    provider_shipment_id: null,
    provider_label_id: null,
    tracking_identifier: null,
    completed_at: null,
  };
  const operations: Row[] = [];
  if (seed) {
    operations.push({
      ...blank,
      operation_key: "postage-operation/v1:tnt_test:acc_seller:synthetic_digest_P",
      operation_id: "pop_synthetic_purchase_A",
      operation_kind: "purchase-usps-label",
      key_digest: "synthetic_digest_P",
      request_hash: "synthetic_request_hash_P",
      target_key: "purchase:shp_1:initial",
      provider_idempotency_key: "synthetic_idempotency_P",
      request_json: { serviceLevel: "USPS_GROUND_ADVANTAGE", insuranceAmount: "500.00" },
      status: seed,
      closed_reason: seed === "ambiguous" ? "invocation-outcome-unknown" : null,
      provider_invoked: seed === "ambiguous",
      created_at: "2026-09-10T00:01:00.000Z",
      updated_at: "2026-09-10T00:02:00.000Z",
    });
  }
  const byId = (id: unknown) => operations.find((operation) => operation.operation_id === id);
  /** The operation its claim still holds: every write but a claim names the token and generation. */
  const held = (values: readonly unknown[]) => {
    const operation = byId(values[0]);
    return operation !== undefined &&
      operation.claim_token === values[2] &&
      operation.lifecycle_generation === values[3]
      ? operation
      : undefined;
  };
  const rows = (...found: readonly (Row | undefined)[]) => ({
    rows: found.filter((row) => row !== undefined).map((row) => ({ ...row })),
  });
  const db = {
    query: vi.fn(async (sql: string, values: readonly unknown[] = []) => {
      if (sql.includes("FROM fulfillment_shipment_pages AS page")) {
        return {
          rows: [createPackedShipmentRow({ tenant_id: "tnt_test", shipping_plan_snapshot: insuredShippingPlan })],
        };
      }
      if (sql.includes("WITH closed AS")) {
        const purchase = held(values);
        if (!purchase || purchase.status !== (values[14] ?? "provider-succeeded")) return rows();
        Object.assign(purchase, {
          status: "failed-safe",
          closed_reason: values[15] ?? "label-voided",
          completed_at: values[4],
          updated_at: values[4],
        });
        if (operations.some((operation) => operation.operation_key === values[5])) return rows();
        operations.push({
          ...blank,
          operation_key: String(values[5]),
          operation_id: String(values[6]),
          operation_kind: "orphan-label-void",
          key_digest: String(values[7]),
          request_hash: values[7],
          target_key: values[8],
          provider_idempotency_key: values[9],
          provider_shipment_id: values[10],
          provider_label_id: values[11],
          tracking_identifier: values[12],
          request_json: JSON.parse(String(values[13])),
          status: "reserved",
          created_at: values[4],
          updated_at: values[4],
        });
        return rows(operations.at(-1));
      }
      if (sql.includes("INSERT INTO fulfillment_postage_label_operations")) {
        const taken = operations.some(
          (operation) =>
            operation.operation_key === values[0] ||
            (operation.operation_kind === values[2] &&
              operation.target_key === values[9] &&
              operation.status !== "failed-safe"),
        );
        if (taken || sql.includes("'active-target-conflict'")) return rows();
        operations.push({
          ...blank,
          operation_key: String(values[0]),
          operation_id: String(values[1]),
          operation_kind: String(values[2]),
          key_digest: String(values[7]),
          request_hash: values[8],
          target_key: values[9],
          provider_idempotency_key: values[12],
          request_json: JSON.parse(String(values[13])),
          status: "reserved",
          created_at: values[14],
          updated_at: values[14],
        });
        return rows(operations.at(-1));
      }
      if (sql.includes("operation.key_digest = $3")) {
        return rows(operations.find((operation) => operation.key_digest === values[2]));
      }
      if (sql.includes("operation.operation_id = $1")) return rows(byId(values[0]));
      if (sql.includes("SET claim_token = $4")) {
        const operation = byId(values[0]);
        const claimed =
          sql.includes("claim_token IS NULL OR") &&
          operation?.claim_token != null &&
          String(operation.claim_expires_at) > String(values[5]);
        if (
          !operation ||
          claimed ||
          operation.lifecycle_generation !== values[2] ||
          !sql.includes(`status = '${operation.status}'`)
        ) {
          return rows();
        }
        Object.assign(operation, {
          lifecycle_generation: operation.lifecycle_generation + 1,
          claim_token: String(values[3]),
          claim_expires_at: String(values[4]),
        });
        return rows(operation);
      }
      if (sql.includes("SET claim_token = NULL, claim_expires_at = NULL")) {
        const operation = held(values);
        if (operation) Object.assign(operation, { claim_token: null, claim_expires_at: null });
        return rows();
      }
      if (sql.includes("SET status = $6")) {
        const operation = held(values);
        if (!operation || operation.status !== values[13]) return rows();
        Object.assign(operation, {
          status: values[5],
          provider_invoked: values[6] ?? operation.provider_invoked,
          provider_shipment_id: values[7] ?? operation.provider_shipment_id,
          provider_label_id: values[8] ?? operation.provider_label_id,
          tracking_identifier: values[9] ?? operation.tracking_identifier,
          provider_result_json: values[10] == null ? operation.provider_result_json : JSON.parse(String(values[10])),
          closed_reason: values[11] ?? operation.closed_reason,
          completed_at: values[12] ?? operation.completed_at,
          updated_at: values[4],
        });
        return rows(operation);
      }
      return { rows: [], rowCount: 0 };
    }),
    /** Each operation's kind, status and closing reason, oldest first. */
    operations: () =>
      operations.map(({ operation_kind, status, closed_reason }) => [operation_kind, status, closed_reason]),
    voidId: () => operations.find((operation) => operation.operation_kind === "orphan-label-void")?.operation_id,
  };
  return db;
}

type RaceStatus =
  | "awaiting-package"
  | "packing"
  | "awaiting-label"
  | "label-attached"
  | "dispatched"
  | "delivered"
  | "returned"
  | "exception"
  | "cancelled";

async function driveRaceStatus(
  services: ReturnType<typeof createFulfillmentShipmentRuntime>,
  context: Parameters<ReturnType<typeof createFulfillmentShipmentRuntime>["commandHandler"]>[0]["context"],
  status: RaceStatus,
) {
  const streamId = "fulfillment.shipment-shp_race";
  const dispatch = (command: Parameters<typeof services.commandHandler>[0]["command"]) =>
    services.commandHandler({ streamId, command, context });
  await dispatch({
    type: "CreateShipment",
    shipmentId: "shp_race" as never,
    orderId: "ord_race" as never,
    buyerAccountId: "acc_buyer" as never,
    sellerAccountId: "acc_seller" as never,
    shippingOption: "standard",
    shippingDestinationSnapshot,
    shippingOriginSnapshot,
    lines: [
      {
        lineId: "spl_race" as never,
        orderLineId: "oli_race",
        catalogItemId: "cat_race",
        productId: "cat_race::",
        itemTitle: "Race fixture",
        itemSubtitle: null,
        productSummary: null,
        quantity: 1,
      },
    ],
    createdAt: "2026-08-02T11:00:00.000Z",
  });
  if (status === "awaiting-package") return;
  if (status === "cancelled") {
    await dispatch({ type: "CancelShipment", cancelledAt: "2026-08-02T11:30:00.000Z" });
    return;
  }
  await dispatch({ type: "StartShipmentPacking", startedAt: "2026-08-02T11:10:00.000Z" });
  if (status === "packing") return;
  if (status === "exception") {
    await dispatch({
      type: "RaiseShipmentException",
      exceptionType: "other",
      notes: null,
      raisedAt: "2026-08-02T11:11:00.000Z",
    });
    return;
  }
  await dispatch({
    type: "ConfirmShipmentPackingLine",
    lineId: "spl_race" as never,
    confirmedAt: "2026-08-02T11:15:00.000Z",
  });
  await dispatch({ type: "PrepareShipmentPackage", packageCount: 1, preparedAt: "2026-08-02T11:20:00.000Z" });
  if (status === "awaiting-label") return;
  await dispatch({
    type: "AttachShipmentLabel",
    shippingMethod: "standard",
    carrierName: "USPS",
    labelReference: "lbl_race",
    trackingIdentifier: "trk_race",
    postageAmountCents: 499,
    postageCurrency: "USD",
    attachedAt: "2026-08-02T11:25:00.000Z",
  });
  if (status === "label-attached") return;
  await dispatch({ type: "DispatchShipment", dispatchedAt: "2026-08-02T11:30:00.000Z" });
  if (status === "dispatched") return;
  if (status === "delivered") {
    await dispatch({ type: "RecordShipmentDelivery", deliveredAt: "2026-08-02T11:40:00.000Z" });
    return;
  }
  await dispatch({ type: "ReturnShipment", reason: "return-to-sender", returnedAt: "2026-08-02T11:40:00.000Z" });
}

async function raceHarness(status: RaceStatus, pageStatus: RaceStatus = status) {
  const store = createInMemoryEventStore();
  const review = { open: false };
  const db = {
    query: vi.fn(async (sql: string) =>
      review.open && sql.includes("FROM fulfillment_payment_fraud_review_holds")
        ? { rows: [{ provider_review_id: "prv_race" }] }
        : sql.includes("FROM event_store_events")
          ? { rows: [{ shipment_id: "shp_race" }] }
          : sql.includes("FROM fulfillment_shipment_pages")
            ? { rows: [{ shipment_id: "shp_race", status: pageStatus, package_status: pageStatus }] }
            : { rows: [] },
    ),
  };
  const services = createFulfillmentShipmentRuntime({
    eventStore: store.eventStore,
    checkpointStore: createCheckpointStore(),
    db: db as never,
  });
  const context = {
    tenantId: "tnt_test" as never,
    audit: { performedByUserId: "usr_test" as never, forAccountId: "acc_buyer" as never },
  };
  await driveRaceStatus(services, context, status);
  const handlers = buildFulfillmentOrderProjectionHandlers(db as never, {
    onOrderCancelled: async (params) => {
      await services.cancelShipmentForCancelledOrder({ ...params, origin: "order-cancelled" });
    },
  });
  const cancel = (data: Record<string, unknown>, streamVersion = 2) =>
    handlers["ordering.order.cancelled"]!(
      buildTransportEvent("ordering.order.cancelled", data, {
        id: `evt_cancel_${streamVersion}`,
        streamId: "ordering.order-ord_race",
        streamVersion,
        globalPosition: String(streamVersion),
        tenantId: "tnt_test",
        audit: context.audit,
        timing: {
          occurredAt: "2026-08-02T12:00:00.000Z",
          recordedAt: "2026-08-02T12:00:00.000Z",
        },
      }),
    );
  return { ...store, services, context, cancel, review };
}

async function recordFraudSignal(harness: Awaited<ReturnType<typeof raceHarness>>, eventId: string) {
  return harness.services.cancelShipmentForCancelledOrder({
    orderId: "ord_race",
    cancelledAt: "2026-08-02T12:00:00.000Z",
    reason: null,
    origin: "payment-fraud-warning",
    context: harness.context,
    sourceIdentity: {
      eventId,
      streamId: "payments.payment-pay_race",
      streamVersion: 3,
      eventType: "payments.payment-fraud-warning-received",
    },
  });
}

const overLengthCancellationReason = "x".repeat(4097);

describe("fulfillment shipment runtime", () => {
  it("refuses a stale page's exception for a cancelled shipment and keeps it cancelled", async () => {
    const harness = await raceHarness("cancelled");
    const before = harness.readAllEvents().filter((event) => event.streamId === "fulfillment.shipment-shp_race");

    await expect(
      harness.services.raiseShipmentException(
        {
          shipmentId: "shp_race",
          sellerAccountId: "acc_seller",
          exceptionType: "other",
          notes: null,
          mutationAttemptId: "218f47d2-9d2a-4d68-8f33-6fb718c7829c",
        },
        harness.context,
      ),
    ).rejects.toThrow("Shipment mutation was refused safely (shipment-cancelled).");

    const after = harness.readAllEvents().filter((event) => event.streamId === "fulfillment.shipment-shp_race");
    expect(after).toEqual(before);
    expect(after.some((event) => event.eventType === "fulfillment.shipment.exception-raised")).toBe(false);
    expect(after.at(-1)?.eventType).toBe("fulfillment.shipment.cancelled");
  });

  it.each(["cancelled", "label-attached"] as const)(
    "refuses a label purchase for a stored %s shipment behind a lagging awaiting-label row",
    async (storedStatus) => {
      const memory = createInMemoryEventStore();
      const postageWrites: string[] = [];
      const db = {
        query: vi.fn(async (sql: string) => {
          if (sql.includes("FROM fulfillment_shipment_pages AS page")) {
            return { rows: [createPackedShipmentRow()] };
          }
          if (/^\s*(INSERT|UPDATE)\b/.test(sql) && sql.includes("fulfillment_postage_label_operations")) {
            postageWrites.push(sql);
          }
          return { rows: [] };
        }),
      };
      const postageLabelProvider = {
        providerName: "synthetic-postage",
        providerMode: "test",
        purchaseUspsLabel: vi.fn(async () => purchasedSandboxLabel),
        voidLabel: vi.fn(),
      } as unknown as PostageLabelProvider;
      const services = createFulfillmentShipmentRuntime({
        eventStore: memory.eventStore,
        checkpointStore: createCheckpointStore(),
        db: db as never,
        postageLabelProvider,
      });
      const context = {
        tenantId: "tnt_test" as never,
        audit: { performedByUserId: "usr_test" as never, forAccountId: "acc_seller" as never },
      };
      if (storedStatus === "cancelled") {
        await seedPackedShipmentAggregate(services, context);
        for (const command of [
          {
            type: "CancelShipment",
            cancelledAt: "2026-04-02T00:06:00.000Z",
            cancellationSignal: {
              orderId: "ord_1" as never,
              origin: "order-cancelled",
              reason: "seller-cannot-fulfill",
            },
          },
          { type: "CancelShipment", cancelledAt: "2026-04-02T00:07:00.000Z" },
        ] as const) {
          await services.commandHandler({ streamId: "fulfillment.shipment-shp_1", command, context });
        }
      } else {
        await seedAttachedShipmentAggregate(services, context);
      }
      const before = memory.readAllEvents().filter((event) => event.streamId === "fulfillment.shipment-shp_1");

      await expect(
        services.purchaseUspsLabel(
          {
            shipmentId: "shp_1",
            sellerAccountId: "acc_seller",
            serviceLevel: "USPS_GROUND_ADVANTAGE",
            mutationAttemptId: "218f47d2-9d2a-4d68-8f33-6fb718c7829c",
          } as never,
          context,
        ),
      ).rejects.toThrow(
        storedStatus === "cancelled"
          ? "You can't buy a label for this shipment because it's cancelled."
          : "You can't buy a label for this shipment because it already has one.",
      );

      expect(postageLabelProvider.purchaseUspsLabel).not.toHaveBeenCalled();
      expect(postageWrites).toEqual([]);
      expect(memory.readAllEvents().filter((event) => event.streamId === "fulfillment.shipment-shp_1")).toEqual(before);
    },
  );

  it.each([{}, { packages: [] }, null])("asks for the package size when the saved plan is %j", async (plan) => {
    const memory = createInMemoryEventStore();
    const db = createPostageOperationDb(createPackedShipmentRow({ shipping_plan_snapshot: plan }));
    const postageLabelProvider = {
      providerName: "synthetic-postage",
      providerMode: "test",
      purchaseUspsLabel: vi.fn(async () => purchasedSandboxLabel),
      voidLabel: vi.fn(),
    } as unknown as PostageLabelProvider;
    const services = createFulfillmentShipmentRuntime({
      eventStore: memory.eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      postageLabelProvider,
    });
    const context = {
      tenantId: "tnt_test" as never,
      audit: { performedByUserId: "usr_test" as never, forAccountId: "acc_seller" as never },
    };
    await seedPackedShipmentAggregate(services, context);

    await expect(
      services.purchaseUspsLabel(
        { shipmentId: "shp_1", sellerAccountId: "acc_seller", serviceLevel: "USPS_GROUND_ADVANTAGE" },
        context,
      ),
    ).rejects.toThrow("This shipment has no saved package size.");
    expect(postageLabelProvider.purchaseUspsLabel).not.toHaveBeenCalled();
  });

  it("names the shipment's latest event when an attempt is looked up, so a page can wait for it", async () => {
    const memory = createInMemoryEventStore();
    // The label is bought between the lookup's read of the shipment and its read of the operation.
    let buyLabel: (() => Promise<unknown>) | null = null;
    const pages = createPostageOperationDb();
    const db = {
      query: async (sql: string, params?: readonly unknown[]) => {
        if (buyLabel && sql.includes("operation.key_digest = $3")) {
          const buy = buyLabel;
          buyLabel = null;
          await buy();
          return { rows: [{ operation_kind: "purchase-label", status: "effect-applied" }] };
        }
        return pages.query(sql, params);
      },
    };
    const services = createFulfillmentShipmentRuntime({
      eventStore: memory.eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      postageLabelProvider: {
        providerName: "synthetic-postage",
        providerMode: "test",
        purchaseUspsLabel: vi.fn(async () => purchasedSandboxLabel),
        voidLabel: vi.fn(),
      } as unknown as PostageLabelProvider,
    });
    const context = {
      tenantId: "tnt_test" as never,
      audit: { performedByUserId: "usr_test" as never, forAccountId: "acc_seller" as never },
    };
    const latest = () => {
      const event = memory
        .readAllEvents()
        .filter((candidate) => candidate.streamId === "fulfillment.shipment-shp_1")
        .at(-1)!;
      return { eventId: event.eventId, globalPosition: String(event.globalPosition) };
    };
    const recover = (mutationAttemptId: string) =>
      services.recoverShipmentMutation(
        { shipmentId: "shp_1", sellerAccountId: "acc_seller", mutationAttemptId },
        context,
      );
    await seedPackedShipmentAggregate(services, context);
    const packed = latest();

    await expect(recover("318f47d2-9d2a-4d68-8f33-6fb718c7829c")).resolves.toMatchObject({
      receiptKind: "absent",
      commitReceipt: packed,
    });

    buyLabel = () =>
      services.purchaseUspsLabel(
        { shipmentId: "shp_1", sellerAccountId: "acc_seller", serviceLevel: "USPS_GROUND_ADVANTAGE" },
        context,
      );
    const purchase = await recover("418f47d2-9d2a-4d68-8f33-6fb718c7829c");
    const labelled = latest();
    expect(labelled).not.toEqual(packed);
    expect(purchase).toMatchObject({
      receiptKind: "postage-operation",
      status: "succeeded",
      shipmentStatus: "label-attached",
      commitReceipt: labelled,
    });

    const problem = "518f47d2-9d2a-4d68-8f33-6fb718c7829c";
    await services.raiseShipmentException(
      {
        shipmentId: "shp_1",
        sellerAccountId: "acc_seller",
        exceptionType: "other",
        notes: "Synthetic problem.",
        mutationAttemptId: problem,
      } as never,
      context,
    );
    const raised = latest();
    expect(raised).not.toEqual(labelled);
    await expect(recover(problem)).resolves.toMatchObject({ receiptKind: "shipment-attempt", commitReceipt: raised });
  });

  it("answers a lookup the same for a missing shipment and another seller's, whatever that one holds", async () => {
    const memory = createInMemoryEventStore();
    const services = createFulfillmentShipmentRuntime({
      eventStore: memory.eventStore,
      checkpointStore: createCheckpointStore(),
      db: createPostageOperationDb() as never,
    });
    const context = {
      tenantId: "tnt_test" as never,
      audit: { performedByUserId: "usr_test" as never, forAccountId: "acc_seller" as never },
    };
    await seedPackedShipmentAggregate(services, context);
    await seedPackedShipmentAggregate(services, context, "shp_2");
    await memory.eventStore.appendToStream({
      streamId: "fulfillment.shipment-shp_2",
      expectedVersion: 4,
      context,
      events: [{ eventType: "fulfillment.shipment.repainted", payload: { name: "Ada" } }],
    });
    const recover = (shipmentId: string, sellerAccountId: string, tenantId = "tnt_test") =>
      services.recoverShipmentMutation(
        { shipmentId, sellerAccountId, mutationAttemptId: "618f47d2-9d2a-4d68-8f33-6fb718c7829c" },
        { ...context, tenantId: tenantId as never },
      );

    for (const lookup of [
      () => recover("shp_missing", "acc_other"),
      () => recover("shp_1", "acc_other"),
      () => recover("shp_2", "acc_other"),
      () => recover("shp_2", "acc_seller", "tnt_other"),
    ]) {
      await expect(lookup()).rejects.toThrow(new FulfillmentDomainError("Shipment mutation recovery is unavailable."));
    }
    await expect(recover("shp_2", "acc_seller")).rejects.toThrow("Unhandled variant: fulfillment.shipment.repainted");
  });

  it("refuses to cancel a missing shipment and another seller's alike, whatever that one holds", async () => {
    const memory = createInMemoryEventStore();
    const services = createFulfillmentShipmentRuntime({
      eventStore: memory.eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows: [] })) } as never,
    });
    const context = {
      tenantId: "tnt_test" as never,
      audit: { performedByUserId: "usr_test" as never, forAccountId: "acc_seller" as never },
    };
    await seedPackedShipmentAggregate(services, context);
    await seedPackedShipmentAggregate(services, context, "shp_2");
    await memory.eventStore.appendToStream({
      streamId: "fulfillment.shipment-shp_2",
      expectedVersion: 4,
      context,
      events: [{ eventType: "fulfillment.shipment.repainted", payload: { name: "Ada" } }],
    });

    for (const shipmentId of ["shp_missing", "shp_1", "shp_2"]) {
      await expect(
        services.cancelShipment(
          { shipmentId, sellerAccountId: "acc_other", mutationAttemptId: "618f47d2-9d2a-4d68-8f33-6fb718c7829c" },
          context,
        ),
      ).rejects.toThrow(new FulfillmentDomainError("Shipment not found."));
    }
  });

  it("refuses a label address that lacks a field as the seller's to correct", async () => {
    const memory = createInMemoryEventStore();
    const purchaseUspsLabel = vi.fn();
    const services = createFulfillmentShipmentRuntime({
      eventStore: memory.eventStore,
      checkpointStore: createCheckpointStore(),
      db: createPostageOperationDb() as never,
      postageLabelProvider: { providerName: "synthetic-postage", providerMode: "test", purchaseUspsLabel } as never,
    });
    const context = {
      tenantId: "tnt_test" as never,
      audit: { performedByUserId: "usr_test" as never, forAccountId: "acc_seller" as never },
    };
    await seedPackedShipmentAggregate(services, context);

    const refused = await services
      .purchaseUspsLabel(
        {
          shipmentId: "shp_1",
          sellerAccountId: "acc_seller",
          serviceLevel: "USPS_GROUND_ADVANTAGE",
          recipient: {
            name: "Buyer",
            street1: "2 Market St",
            city: "",
            state: "IL",
            postalCode: "60601",
            country: "US",
          },
        },
        context,
      )
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(FulfillmentDomainError);
    expect(refused).toMatchObject({ message: expect.stringMatching(/city is required\.$/) });
    expect(purchaseUspsLabel).not.toHaveBeenCalled();
  });

  it("closes a fresh operation without buying when the stored shipment is cancelled behind its page row", async () => {
    const memory = createInMemoryEventStore();
    const db = createPostageOperationDb();
    const postageLabelProvider = {
      providerName: "synthetic-postage",
      providerMode: "test",
      purchaseUspsLabel: vi.fn(async () => purchasedSandboxLabel),
      voidLabel: vi.fn(),
    } as unknown as PostageLabelProvider;
    const services = createFulfillmentShipmentRuntime({
      eventStore: memory.eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      postageLabelProvider,
    });
    const context = {
      tenantId: "tnt_test" as never,
      audit: { performedByUserId: "usr_test" as never, forAccountId: "acc_seller" as never },
    };
    await seedPackedShipmentAggregate(services, context);
    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "CancelShipment",
        cancelledAt: "2026-04-02T00:06:00.000Z",
        cancellationSignal: { orderId: "ord_1" as never, origin: "order-cancelled", reason: "seller-cannot-fulfill" },
      },
      context,
    });
    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: { type: "CancelShipment", cancelledAt: "2026-04-02T00:07:00.000Z" },
      context,
    });
    const before = memory.readAllEvents().filter((event) => event.streamId === "fulfillment.shipment-shp_1");

    await expect(
      services.purchaseUspsLabel(
        { shipmentId: "shp_1", sellerAccountId: "acc_seller", serviceLevel: "USPS_GROUND_ADVANTAGE" },
        context,
      ),
    ).rejects.toThrow("You can't buy a label for this shipment because it's cancelled.");

    expect(postageLabelProvider.purchaseUspsLabel).not.toHaveBeenCalled();
    expect(db.readOperation()).toMatchObject({
      status: "failed",
      error_message: "You can't buy a label for this shipment because it's cancelled.",
    });
    expect(memory.readAllEvents().filter((event) => event.streamId === "fulfillment.shipment-shp_1")).toEqual(before);
  });

  it.each(["packing", "awaiting-label", "label-attached", "dispatched", "delivered", "returned", "exception"] as const)(
    "records one verbatim order-cancellation conflict from %s through the real seam",
    async (status) => {
      const harness = await raceHarness(status);
      await harness.cancel({
        orderId: "ord_race",
        cancelledAt: "2026-08-02T12:00:00.000Z",
        reason: "buyer-cancelled",
      });
      const conflicts = harness
        .readAllEvents()
        .filter((event) => event.eventType === "fulfillment.shipment.cancellation-conflict-recorded");
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0]?.payload).toEqual({
        shipmentId: "shp_race",
        orderId: "ord_race",
        reason: "buyer-cancelled",
        shipmentStatus: status,
        origin: "order-cancelled",
      });
    },
  );

  it.each(
    (
      ["packing", "awaiting-label", "label-attached", "dispatched", "delivered", "returned", "exception"] as const
    ).flatMap((status) =>
      (["support-cancel-order", "seller-cannot-fulfill"] as const).map((reason) => [status, reason] as const),
    ),
  )("records designed-flow reason %s/%s without rewriting it", async (status, reason) => {
    const harness = await raceHarness(status);
    await harness.cancel({ orderId: "ord_race", cancelledAt: "2026-08-02T12:00:00.000Z", reason });
    const conflicts = harness
      .readAllEvents()
      .filter((event) => event.eventType === "fulfillment.shipment.cancellation-conflict-recorded");
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.payload).toMatchObject({ shipmentStatus: status, reason, origin: "order-cancelled" });
  });

  it.each([
    ["omitted", {}, null],
    ["whitespace", { reason: "   " }, "   "],
    ["unrecognized", { reason: "zzz-not-a-reason" }, "zzz-not-a-reason"],
    ["over-length", { reason: overLengthCancellationReason }, overLengthCancellationReason],
  ] as const)("preserves the synthetic %s reason control", async (_name, reasonInput, expectedReason) => {
    const harness = await raceHarness("packing");
    await harness.cancel({
      orderId: "ord_race",
      cancelledAt: "2026-08-02T12:00:00.000Z",
      ...reasonInput,
    });
    const conflict = harness
      .readAllEvents()
      .find((event) => event.eventType === "fulfillment.shipment.cancellation-conflict-recorded");
    expect(conflict?.payload.reason).toBe(expectedReason);
  });

  it("keeps both cancellation origins idempotent and commutative, including after the seller exit", async () => {
    const orderThenFraud = await raceHarness("packing");
    await orderThenFraud.cancel({
      orderId: "ord_race",
      cancelledAt: "2026-08-02T12:00:00.000Z",
      reason: "support-cancel-order",
    });
    await recordFraudSignal(orderThenFraud, "evt_fraud_a");
    await orderThenFraud.cancel({
      orderId: "ord_race",
      cancelledAt: "2026-08-02T12:00:00.000Z",
      reason: "support-cancel-order",
    });
    await recordFraudSignal(orderThenFraud, "evt_fraud_a");

    const fraudThenOrder = await raceHarness("packing");
    await recordFraudSignal(fraudThenOrder, "evt_fraud_b");
    await fraudThenOrder.cancel({
      orderId: "ord_race",
      cancelledAt: "2026-08-02T12:00:00.000Z",
      reason: "support-cancel-order",
    });

    const conflictPayloads = (harness: Awaited<ReturnType<typeof raceHarness>>) =>
      harness
        .readAllEvents()
        .filter((event) => event.eventType === "fulfillment.shipment.cancellation-conflict-recorded")
        .map((event) => event.payload)
        .sort((left, right) => String(left.origin).localeCompare(String(right.origin), "en"));

    expect(conflictPayloads(orderThenFraud)).toEqual(conflictPayloads(fraudThenOrder));
    expect(conflictPayloads(orderThenFraud)).toHaveLength(2);

    await orderThenFraud.services.commandHandler({
      streamId: "fulfillment.shipment-shp_race",
      context: orderThenFraud.context,
      command: { type: "CancelShipment", cancelledAt: "2026-08-02T12:02:00.000Z" },
    });
    const afterExit = orderThenFraud.readAllEvents().length;
    await expect(
      orderThenFraud.services.cancelShipmentForCancelledOrder({
        orderId: "ord_race",
        cancelledAt: "2026-08-02T12:03:00.000Z",
        reason: "support-cancel-order",
        origin: "order-cancelled",
        context: orderThenFraud.context,
        sourceIdentity: {
          eventId: "evt_cancel_after_exit",
          streamId: "ordering.order-ord_race",
          streamVersion: 4,
          eventType: "ordering.order.cancelled",
        },
      }),
    ).resolves.toEqual({ shipmentIds: [] });
    expect(orderThenFraud.readAllEvents()).toHaveLength(afterExit);
  });

  it("keeps a fraud-only conflict visible but refuses the seller cancellation exit", async () => {
    const harness = await raceHarness("packing");
    await recordFraudSignal(harness, "evt_fraud_only");
    const before = harness.readAllEvents();
    await expect(
      harness.services.cancelShipment({ shipmentId: "shp_race", sellerAccountId: "acc_seller" }, harness.context),
    ).rejects.toThrow("This shipment can't be cancelled because its order hasn't been cancelled.");
    expect(harness.readAllEvents()).toEqual(before);
    expect(before.map((event) => event.eventType)).not.toContain("fulfillment.shipment.cancelled");
  });

  it("decides from the aggregate when the page row lags in either direction", async () => {
    const advanced = await raceHarness("packing", "awaiting-package");
    await advanced.cancel({
      orderId: "ord_race",
      cancelledAt: "2026-08-02T12:00:00.000Z",
      reason: "buyer-cancelled",
    });
    expect(advanced.readAllEvents().map((event) => event.eventType)).toContain(
      "fulfillment.shipment.cancellation-conflict-recorded",
    );
    expect(advanced.readAllEvents().map((event) => event.eventType)).not.toContain("fulfillment.shipment.cancelled");

    const early = await raceHarness("awaiting-package", "packing");
    await early.cancel({
      orderId: "ord_race",
      cancelledAt: "2026-08-02T12:00:00.000Z",
      reason: "buyer-cancelled",
    });
    expect(early.readAllEvents().map((event) => event.eventType)).toContain("fulfillment.shipment.cancelled");
    expect(early.readAllEvents().map((event) => event.eventType)).not.toContain(
      "fulfillment.shipment.cancellation-conflict-recorded",
    );
  });

  it("keeps the no-shipment and cancelled redelivery branches inert", async () => {
    const cancelled = await raceHarness("cancelled");
    const before = cancelled.readAllEvents().length;
    const result = await cancelled.services.cancelShipmentForCancelledOrder({
      orderId: "ord_race",
      cancelledAt: "2026-08-02T12:00:00.000Z",
      reason: "buyer-cancelled",
      origin: "order-cancelled",
      context: cancelled.context,
      sourceIdentity: {
        eventId: "evt_cancel_2",
        streamId: "ordering.order-ord_race",
        streamVersion: 2,
        eventType: "ordering.order.cancelled",
      },
    });
    expect(result).toEqual({ shipmentIds: [] });
    expect(cancelled.readAllEvents()).toHaveLength(before);

    const empty = await raceHarness("packing");
    vi.mocked(empty.services.cancelShipmentForCancelledOrder);
    const noShipmentDb = { query: vi.fn(async () => ({ rows: [] })) };
    const noShipment = createFulfillmentShipmentRuntime({
      eventStore: empty.eventStore,
      checkpointStore: createCheckpointStore(),
      db: noShipmentDb as never,
    });
    await expect(
      noShipment.cancelShipmentForCancelledOrder({
        orderId: "ord_race",
        cancelledAt: "2026-08-02T12:00:00.000Z",
        reason: "buyer-cancelled",
        origin: "order-cancelled",
        context: empty.context,
        sourceIdentity: {
          eventId: "evt_cancel_3",
          streamId: "ordering.order-ord_race",
          streamVersion: 3,
          eventType: "ordering.order.cancelled",
        },
      }),
    ).resolves.toEqual({ shipmentIds: [] });
  });
  it("validates internal cancellation identity, tenant history, and expected Shipment version", async () => {
    const store = createInMemoryEventStore();
    const appendToStream = vi.fn(store.eventStore.appendToStream);
    const eventStore: EventStore = { ...store.eventStore, appendToStream };
    const db = {
      query: vi.fn(async (sql: string) =>
        sql.includes("FROM event_store_events") ? { rows: [{ shipment_id: "shp_1" }] } : { rows: [] },
      ),
    };
    const services = createFulfillmentShipmentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
    });
    const context = {
      tenantId: "tnt_test" as never,
      audit: { performedByUserId: "usr_test" as never, forAccountId: "acc_seller" as never },
    };
    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      context,
      command: {
        type: "CreateShipment",
        shipmentId: "shp_1" as never,
        orderId: "ord_1" as never,
        buyerAccountId: "acc_buyer" as never,
        sellerAccountId: "acc_seller" as never,
        shippingOption: "standard",
        shippingDestinationSnapshot,
        shippingOriginSnapshot,
        lines: [
          {
            lineId: "spl_1" as never,
            orderLineId: "oli_1",
            catalogItemId: "cat_1",
            productId: "cat_1::",
            itemTitle: "Charizard",
            itemSubtitle: null,
            productSummary: null,
            quantity: 1,
          },
        ],
        createdAt: "2026-08-24T00:00:00.000Z",
      },
    });
    const cancellation = {
      orderId: "ord_1",
      cancelledAt: "2026-08-24T00:01:00.000Z",
      reason: "buyer-cancelled",
      origin: "order-cancelled" as const,
      context,
      sourceIdentity: {
        eventId: "evt_cancel_1",
        streamId: "ordering.order-ord_1",
        streamVersion: 2,
        eventType: "ordering.order.cancelled",
      },
    };
    await services.cancelShipmentForCancelledOrder(cancellation);
    await services.cancelShipmentForCancelledOrder(cancellation);

    const cancelledAppends = appendToStream.mock.calls
      .map(([input]) => input)
      .filter((input) => input.events.some((event) => event.eventType === "fulfillment.shipment.cancelled"));
    expect(cancelledAppends).toHaveLength(1);
    expect(cancelledAppends[0]?.expectedVersion).toBe(1);
    await expect(
      services.cancelShipmentForCancelledOrder({
        ...cancellation,
        sourceIdentity: { ...cancellation.sourceIdentity, streamVersion: 0 },
      }),
    ).rejects.toThrow("source identity is invalid");
  });

  it("creates a shipment from a ready local order source", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM event_store_events")) {
          return { rows: [] };
        }

        if (sql.includes("FROM fulfillment_order_sources")) {
          return {
            rows: [
              {
                order_id: "ord_1",
                buyer_account_id: "acc_buyer",
                seller_account_id: "acc_seller",
                shipping_option: "standard",
                shipping_destination_snapshot: shippingDestinationSnapshot,
                shipping_origin_snapshot: shippingOriginSnapshot,
                status: "ready-for-fulfillment",
              },
            ],
          };
        }

        if (sql.includes("FROM fulfillment_order_source_lines")) {
          return {
            rows: [
              {
                order_line_id: "oli_1",
                catalog_catalog_item_id: "cat_1",
                product_id: "cat_1::",
                item_title: "Charizard",
                item_subtitle: null,
                product_summary: null,
                quantity: 1,
              },
            ],
          };
        }

        return { rows: [] };
      }),
    };

    const services = createFulfillmentShipmentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
    });

    await services.createShipmentForReadyOrder({
      orderId: "ord_1",
      readyForFulfillmentAt: "2026-04-02T00:00:00.000Z",
      context: {
        tenantId: "tnt_test" as never,
        audit: {
          performedByUserId: "usr_test" as never,
          forAccountId: "acc_buyer" as never,
        },
      },
    });

    const createdEvent = readAllEvents().find((event) => event.eventType === "fulfillment.shipment.created");

    expect(createdEvent?.payload).toMatchObject({
      orderId: "ord_1",
      buyerAccountId: "acc_buyer",
      sellerAccountId: "acc_seller",
      shippingOption: "standard",
    });
  });

  it("purchases USPS postage through a sandbox-compatible provider", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const postageLabelProvider: PostageLabelProvider = {
      providerName: "sandbox-usps",
      providerMode: "test" as const,
      purchaseUspsLabel: vi.fn(async () => ({
        providerName: "sandbox-usps",
        providerMode: "test" as const,
        providerShipmentId: "sandbox_shipment_1",
        providerLabelId: "sandbox_label_1",
        providerRateId: "sandbox_rate_1",
        carrierName: "USPS",
        serviceLevel: "USPS_GROUND_ADVANTAGE",
        labelReference: "sandbox_label_1",
        labelDocumentUrl: "https://sandbox.test/label.pdf",
        trackingIdentifier: "940000000000000000",
        postageAmountCents: 499,
        postageCurrency: "USD",
        purchasedAt: "2026-04-02T00:10:00.000Z",
      })),
      voidLabel: vi.fn(async () => ({
        providerName: "sandbox-usps",
        providerMode: "test" as const,
        refundReference: "sandbox_refund_1",
        refundStatus: "submitted",
        voidedAt: "2026-04-02T00:15:00.000Z",
      })),
    };
    const db = {
      query: vi.fn(async (sql: string, _params?: readonly unknown[]) => {
        if (sql.includes("FROM fulfillment_shipment_pages")) {
          return {
            rows: [
              {
                shipment_id: "shp_1",
                order_id: "ord_1",
                seller_account_id: "acc_seller",
                status: "awaiting-label",
                package_status: "packed",
                shipping_destination_snapshot: shippingDestinationSnapshot,
                shipping_origin_snapshot: shippingOriginSnapshot,
                shipping_plan_snapshot: parcelShippingPlan,
              },
            ],
          };
        }

        return { rows: [] };
      }),
    };
    const services = createFulfillmentShipmentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      postageLabelProvider,
    });
    const context = {
      tenantId: "tnt_test" as never,
      audit: {
        performedByUserId: "usr_test" as never,
        forAccountId: "acc_seller" as never,
      },
    };

    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "CreateShipment",
        shipmentId: "shp_1" as never,
        orderId: "ord_1" as never,
        buyerAccountId: "acc_buyer" as never,
        sellerAccountId: "acc_seller" as never,
        shippingOption: "standard",
        shippingDestinationSnapshot,
        shippingOriginSnapshot,
        shippingPlanSnapshot: parcelShippingPlan,
        lines: [
          {
            lineId: "spl_1" as never,
            orderLineId: "oli_1",
            catalogItemId: "cat_1",
            productId: "cat_1::",
            itemTitle: "Charizard",
            itemSubtitle: null,
            productSummary: null,
            quantity: 1,
          },
        ],
        createdAt: "2026-04-02T00:00:00.000Z",
      },
      context,
    });
    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "StartShipmentPacking",
        startedAt: "2026-04-02T00:03:00.000Z",
      },
      context,
    });
    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "ConfirmShipmentPackingLine",
        lineId: "spl_1" as never,
        confirmedAt: "2026-04-02T00:04:00.000Z",
      },
      context,
    });
    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "PrepareShipmentPackage",
        packageCount: 1,
        preparedAt: "2026-04-02T00:05:00.000Z",
      },
      context,
    });

    await services.purchaseUspsLabel(
      {
        shipmentId: "shp_1",
        sellerAccountId: "acc_seller",
        serviceLevel: "USPS_GROUND_ADVANTAGE",
      },
      context,
    );

    expect(postageLabelProvider.purchaseUspsLabel).toHaveBeenCalledWith(
      expect.objectContaining({
        subjectKind: "shipment",
        subjectId: "shp_1",
        deliveryConfirmation: "signature",
        insuranceAmount: null,
        sender: expect.objectContaining({
          name: "Seller",
          street1: "1 Main St",
          postalCode: "78701",
        }),
        recipient: expect.objectContaining({
          name: "Buyer",
          street1: "2 Market St",
          postalCode: "60601",
        }),
        package: expect.objectContaining({
          mailpieceClass: "parcel",
          lengthInches: 8,
          widthInches: 6,
          heightInches: 2,
          weightOunces: 5.25,
        }),
      }),
    );
    const providerOperationCall = db.query.mock.calls.find(([sql]) =>
      String(sql).includes("INSERT INTO fulfillment_postage_label_operations"),
    );
    expect(providerOperationCall).toBeTruthy();
    const operationRequest = String(providerOperationCall?.[1]?.[7]);
    expect(operationRequest).toContain('"postagePolicySnapshot"');
    expect(operationRequest).toContain('"signatureRequired":true');
    expect(operationRequest).toContain('"insuranceRequired":false');
    expect(operationRequest).toContain('"shippingEvidenceTier":"signature-confirmed"');
    expect(operationRequest).not.toContain("1 Main St");
    expect(operationRequest).not.toContain("2 Market St");
    expect(operationRequest).not.toContain('"sender"');
    expect(operationRequest).not.toContain('"recipient"');
    expect(db.query.mock.invocationCallOrder[db.query.mock.calls.indexOf(providerOperationCall!)]).toBeLessThan(
      vi.mocked(postageLabelProvider.purchaseUspsLabel).mock.invocationCallOrder[0],
    );
    const attachedEvent = readAllEvents().find((event) => event.eventType === "fulfillment.shipment.label-attached");
    expect(attachedEvent?.payload).toMatchObject({
      carrierName: "USPS",
      labelDocumentUrl: "https://sandbox.test/label.pdf",
      trackingIdentifier: "940000000000000000",
      postageProviderName: "sandbox-usps",
      postageProviderMode: "test",
    });
  });

  it("attaches required carrier insurance from the committed shipping-evidence tier", async () => {
    const { eventStore } = createInMemoryEventStore();
    const postageLabelProvider: PostageLabelProvider = {
      providerName: "sandbox-usps",
      providerMode: "test" as const,
      purchaseUspsLabel: vi.fn(async () => purchasedSandboxLabel),
      voidLabel: vi.fn(),
    };
    const db = createPostageOperationDb(createPackedShipmentRow({ shipping_plan_snapshot: insuredShippingPlan }));
    const services = createFulfillmentShipmentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      postageLabelProvider,
    });
    const context = {
      tenantId: "tnt_test" as never,
      audit: {
        performedByUserId: "usr_test" as never,
        forAccountId: "acc_seller" as never,
      },
    };
    await seedPackedShipmentAggregate(services, context);

    await services.purchaseUspsLabel(
      {
        shipmentId: "shp_1",
        sellerAccountId: "acc_seller",
      },
      context,
    );

    expect(postageLabelProvider.purchaseUspsLabel).toHaveBeenCalledWith(
      expect.objectContaining({
        // The request names no service, and the plan is a parcel's.
        serviceLevel: "USPS_GROUND_ADVANTAGE",
        deliveryConfirmation: "signature",
        insuranceAmount: "500.00",
      }),
    );
    expect(db.readOperation()?.request_json).toMatchObject({
      insuranceAmount: "500.00",
      postagePolicySnapshot: {
        insuranceRequired: true,
        insuredValueAmount: "500.00",
        shippingEvidenceTier: "carrier-insured",
      },
    });
  });

  it("keeps concurrent USPS label purchases single-flight for one shipment intent", async () => {
    const { eventStore } = createInMemoryEventStore();
    let releaseProvider!: () => void;
    let providerStarted!: () => void;
    const providerStartedSignal = new Promise<void>((resolve) => {
      providerStarted = resolve;
    });
    const providerReleaseSignal = new Promise<void>((resolve) => {
      releaseProvider = resolve;
    });
    const postageLabelProvider: PostageLabelProvider = {
      providerName: "sandbox-usps",
      providerMode: "test" as const,
      purchaseUspsLabel: vi.fn(async () => {
        providerStarted();
        await providerReleaseSignal;
        return purchasedSandboxLabel;
      }),
      recoverPurchasedUspsLabel: vi.fn(),
      voidLabel: vi.fn(),
    };
    const db = createPostageOperationDb();
    const services = createFulfillmentShipmentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      postageLabelProvider,
    });
    const context = {
      tenantId: "tnt_test" as never,
      audit: {
        performedByUserId: "usr_test" as never,
        forAccountId: "acc_seller" as never,
      },
    };
    await seedPackedShipmentAggregate(services, context);

    const firstPurchase = services.purchaseUspsLabel(
      {
        shipmentId: "shp_1",
        sellerAccountId: "acc_seller",
        serviceLevel: "USPS_GROUND_ADVANTAGE",
      },
      context,
    );
    await providerStartedSignal;

    await expect(
      services.purchaseUspsLabel(
        {
          shipmentId: "shp_1",
          sellerAccountId: "acc_seller",
          serviceLevel: "USPS_GROUND_ADVANTAGE",
        },
        context,
      ),
    ).rejects.toThrow("Postage label purchase is already in progress");

    releaseProvider();
    await firstPurchase;

    expect(postageLabelProvider.purchaseUspsLabel).toHaveBeenCalledTimes(1);
    expect(postageLabelProvider.purchaseUspsLabel).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: "shipment:shp_1:purchase-usps-label:initial",
      }),
    );
  });

  it("reconciles provider-success/local-append failure and replays seller retries without buying again", async () => {
    const store = createInMemoryEventStore();
    let failNextAttachAppend = true;
    const eventStore: EventStore = {
      ...store.eventStore,
      appendToStream: async (input) => {
        if (
          failNextAttachAppend &&
          input.events.some((event) => event.eventType === "fulfillment.shipment.label-attached")
        ) {
          failNextAttachAppend = false;
          throw new Error("simulated append failure");
        }
        return store.eventStore.appendToStream(input);
      },
    };
    const postageLabelProvider: PostageLabelProvider = {
      providerName: "sandbox-usps",
      providerMode: "test" as const,
      purchaseUspsLabel: vi.fn(async () => purchasedSandboxLabel),
      recoverPurchasedUspsLabel: vi.fn(async () => purchasedSandboxLabel),
      voidLabel: vi.fn(),
    };
    const db = createPostageOperationDb();
    const services = createFulfillmentShipmentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      postageLabelProvider,
    });
    const context = {
      tenantId: "tnt_test" as never,
      audit: {
        performedByUserId: "usr_test" as never,
        forAccountId: "acc_seller" as never,
      },
    };
    await seedPackedShipmentAggregate(services, context);

    await expect(
      services.purchaseUspsLabel(
        {
          shipmentId: "shp_1",
          sellerAccountId: "acc_seller",
          serviceLevel: "USPS_GROUND_ADVANTAGE",
        },
        context,
      ),
    ).rejects.toThrow("simulated append failure");
    expect(db.readOperation()).toMatchObject({
      status: "provider-succeeded",
      provider_label_id: "sandbox_label_1",
      tracking_identifier: "940000000000000000",
    });

    await expect(
      services.reconcileStalePostageLabelPurchases({
        staleBefore: "2026-04-02T00:20:00.000Z",
      }),
    ).resolves.toMatchObject({ checked: 1, attached: 1, failed: 0 });

    await services.purchaseUspsLabel(
      {
        shipmentId: "shp_1",
        sellerAccountId: "acc_seller",
        serviceLevel: "USPS_GROUND_ADVANTAGE",
      },
      context,
    );

    expect(postageLabelProvider.purchaseUspsLabel).toHaveBeenCalledTimes(1);
    expect(postageLabelProvider.recoverPurchasedUspsLabel).toHaveBeenCalledTimes(1);
    expect(
      store.readAllEvents().filter((event) => event.eventType === "fulfillment.shipment.label-attached"),
    ).toHaveLength(1);
  });

  it("marks stale pending label purchases failed when EasyPost has no purchased shipment to recover", async () => {
    const { eventStore } = createInMemoryEventStore();
    const postageLabelProvider: PostageLabelProvider = {
      providerName: "sandbox-usps",
      providerMode: "test" as const,
      purchaseUspsLabel: vi.fn(async () => {
        throw new Error("provider buy should not run during stale reconciliation");
      }),
      recoverPurchasedUspsLabel: vi.fn(async () => null),
      voidLabel: vi.fn(),
    };
    const db = createPostageOperationDb();
    const services = createFulfillmentShipmentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      postageLabelProvider,
    });
    await seedPackedShipmentAggregate(services, {
      tenantId: "tnt_test" as never,
      audit: {
        performedByUserId: "usr_test" as never,
        forAccountId: "acc_seller" as never,
      },
    });
    await recordFulfillmentPostageLabelOperationPending(db as never, {
      operationKey: "shipment:shp_1:purchase-usps-label:initial",
      operationKind: "purchase-usps-label",
      subjectKind: "shipment",
      subjectId: "shp_1",
      providerName: "sandbox-usps",
      providerMode: "test",
      idempotencyKey: "shipment:shp_1:purchase-usps-label:initial",
      request: {},
      createdAt: "2026-04-02T00:00:00.000Z",
    });

    await expect(
      services.reconcileStalePostageLabelPurchases({
        staleBefore: "2026-04-02T00:20:00.000Z",
      }),
    ).resolves.toMatchObject({ checked: 1, attached: 0, failed: 1 });

    expect(db.readOperation()).toMatchObject({
      status: "failed",
      error_message: "No purchased provider label was found for the stale postage label purchase operation.",
    });
    expect(postageLabelProvider.purchaseUspsLabel).not.toHaveBeenCalled();
  });

  it("stale label recovery does not attach a label whose provider insurance contradicts the request", async () => {
    const { eventStore } = createInMemoryEventStore();
    const postageLabelProvider: PostageLabelProvider = {
      providerName: "easypost",
      providerMode: "test",
      purchaseUspsLabel: vi.fn(),
      recoverPurchasedUspsLabel: vi.fn(async () => {
        throw new PostageLabelProviderError({
          kind: "capability",
          capability: "insurance",
          message: "EasyPost did not confirm the requested insurance amount.",
          providerName: "easypost",
          providerMode: "test",
        });
      }),
      voidLabel: vi.fn(),
    };
    const db = createPostageOperationDb();
    const services = createFulfillmentShipmentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      postageLabelProvider,
    });
    await seedPackedShipmentAggregate(services, {
      tenantId: "tnt_test" as never,
      audit: { performedByUserId: "usr_test" as never, forAccountId: "acc_seller" as never },
    });
    await recordFulfillmentPostageLabelOperationPending(db as never, {
      operationKey: "shipment:shp_1:purchase-usps-label:initial",
      operationKind: "purchase-usps-label",
      subjectKind: "shipment",
      subjectId: "shp_1",
      providerName: "easypost",
      providerMode: "test",
      idempotencyKey: "shipment:shp_1:purchase-usps-label:initial",
      request: { insuranceAmount: "600.00" },
      createdAt: "2026-04-02T00:00:00.000Z",
    });

    await expect(
      services.reconcileStalePostageLabelPurchases({ staleBefore: "2026-04-02T00:20:00.000Z" }),
    ).resolves.toMatchObject({ checked: 1, attached: 0, failed: 1 });
    expect(db.readOperation()).toMatchObject({
      status: "failed",
      error_message: "EasyPost did not confirm the requested insurance amount.",
    });
    expect(postageLabelProvider.recoverPurchasedUspsLabel).toHaveBeenCalledWith({
      idempotencyKey: "shipment:shp_1:purchase-usps-label:initial",
      insuranceAmount: "600.00",
    });
  });

  it.each([
    [
      "a provider HTTP error",
      new PostageLabelProviderError({
        kind: "provider",
        message: "EasyPost request failed (synthetic 503).",
        providerName: "easypost",
        providerMode: "test",
      }),
    ],
    [
      "a different capability error",
      new PostageLabelProviderError({
        kind: "capability",
        capability: "tracking",
        message: "EasyPost tracking is unavailable (synthetic).",
        providerName: "easypost",
        providerMode: "test",
      }),
    ],
  ] as const)("leaves a stale label purchase pending for %s", async (_description, providerError) => {
    const { eventStore } = createInMemoryEventStore();
    const postageLabelProvider: PostageLabelProvider = {
      providerName: "easypost",
      providerMode: "test",
      purchaseUspsLabel: vi.fn(),
      recoverPurchasedUspsLabel: vi.fn(async () => {
        throw providerError;
      }),
      voidLabel: vi.fn(),
    };
    const db = createPostageOperationDb();
    const services = createFulfillmentShipmentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      postageLabelProvider,
    });
    await seedPackedShipmentAggregate(services, {
      tenantId: "tnt_test" as never,
      audit: { performedByUserId: "usr_test" as never, forAccountId: "acc_seller" as never },
    });
    await recordFulfillmentPostageLabelOperationPending(db as never, {
      operationKey: "shipment:shp_1:purchase-usps-label:initial",
      operationKind: "purchase-usps-label",
      subjectKind: "shipment",
      subjectId: "shp_1",
      providerName: "easypost",
      providerMode: "test",
      idempotencyKey: "shipment:shp_1:purchase-usps-label:initial",
      request: { insuranceAmount: "600.00" },
      createdAt: "2026-04-02T00:00:00.000Z",
    });

    await expect(
      services.reconcileStalePostageLabelPurchases({ staleBefore: "2026-04-02T00:20:00.000Z" }),
    ).rejects.toBe(providerError);
    expect(db.readOperation()).toMatchObject({ status: "pending", error_message: null });
    expect(postageLabelProvider.recoverPurchasedUspsLabel).toHaveBeenCalledWith({
      idempotencyKey: "shipment:shp_1:purchase-usps-label:initial",
      insuranceAmount: "600.00",
    });
  });

  it("rejects parcel-required shipments when a label override attempts Letter Mail", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const postageLabelProvider: PostageLabelProvider = {
      providerName: "sandbox-usps",
      providerMode: "test" as const,
      purchaseUspsLabel: vi.fn(),
      voidLabel: vi.fn(),
    };
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM fulfillment_shipment_pages")) {
          return {
            rows: [
              {
                shipment_id: "shp_1",
                order_id: "ord_1",
                seller_account_id: "acc_seller",
                status: "awaiting-label",
                package_status: "packed",
                shipping_destination_snapshot: shippingDestinationSnapshot,
                shipping_origin_snapshot: shippingOriginSnapshot,
                shipping_plan_snapshot: parcelShippingPlan,
              },
            ],
          };
        }

        return { rows: [] };
      }),
    };
    const services = createFulfillmentShipmentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      postageLabelProvider,
    });
    const context = {
      tenantId: "tnt_test" as never,
      audit: {
        performedByUserId: "usr_test" as never,
        forAccountId: "acc_seller" as never,
      },
    };

    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "CreateShipment",
        shipmentId: "shp_1" as never,
        orderId: "ord_1" as never,
        buyerAccountId: "acc_buyer" as never,
        sellerAccountId: "acc_seller" as never,
        shippingOption: "standard",
        shippingDestinationSnapshot,
        shippingOriginSnapshot,
        shippingPlanSnapshot: parcelShippingPlan,
        lines: [
          {
            lineId: "spl_1" as never,
            orderLineId: "oli_1",
            catalogItemId: "cat_1",
            productId: "cat_1::",
            itemTitle: "Charizard",
            itemSubtitle: null,
            productSummary: null,
            quantity: 1,
          },
        ],
        createdAt: "2026-04-02T00:00:00.000Z",
      },
      context,
    });
    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "StartShipmentPacking",
        startedAt: "2026-04-02T00:03:00.000Z",
      },
      context,
    });
    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "ConfirmShipmentPackingLine",
        lineId: "spl_1" as never,
        confirmedAt: "2026-04-02T00:04:00.000Z",
      },
      context,
    });
    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "PrepareShipmentPackage",
        packageCount: 1,
        preparedAt: "2026-04-02T00:05:00.000Z",
      },
      context,
    });

    await expect(
      services.purchaseUspsLabel(
        {
          shipmentId: "shp_1",
          sellerAccountId: "acc_seller",
          serviceLevel: "First",
          package: {
            mailpieceClass: "letter",
            lengthInches: 9.5,
            widthInches: 4.125,
            heightInches: 0.25,
            weightOunces: 1,
          },
        },
        context,
      ),
    ).rejects.toThrow("Parcel postage is required by the committed postage policy snapshot for this shipment.");
    expect(postageLabelProvider.purchaseUspsLabel).not.toHaveBeenCalled();
    expect(db.query).not.toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO fulfillment_postage_label_operations"),
      expect.anything(),
    );
    const failedEvent = readAllEvents().find(
      (event) => event.eventType === "fulfillment.shipment.label-purchase-failed",
    );
    expect(failedEvent?.payload).toMatchObject({
      errorCode: "postage_policy_validation_failed",
      errorMessage: "Parcel postage is required by the committed postage policy snapshot for this shipment.",
    });
  });

  it("keeps ambiguous provider purchase failures pending so retries cannot buy another label", async () => {
    const { eventStore } = createInMemoryEventStore();
    const postageLabelProvider: PostageLabelProvider = {
      providerName: "sandbox-usps",
      providerMode: "test" as const,
      purchaseUspsLabel: vi.fn(async () => {
        throw new Error("network lost after provider request");
      }),
      recoverPurchasedUspsLabel: vi.fn(async () => null),
      voidLabel: vi.fn(),
    };
    const db = createPostageOperationDb();
    const services = createFulfillmentShipmentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      postageLabelProvider,
    });
    const context = {
      tenantId: "tnt_test" as never,
      audit: {
        performedByUserId: "usr_test" as never,
        forAccountId: "acc_seller" as never,
      },
    };
    await seedPackedShipmentAggregate(services, context);

    await expect(
      services.purchaseUspsLabel(
        {
          shipmentId: "shp_1",
          sellerAccountId: "acc_seller",
          serviceLevel: "USPS_GROUND_ADVANTAGE",
        },
        context,
      ),
    ).rejects.toThrow("network lost after provider request");
    expect(db.readOperation()).toMatchObject({
      status: "pending",
      operation_key: "shipment:shp_1:purchase-usps-label:initial",
    });

    await expect(
      services.purchaseUspsLabel(
        {
          shipmentId: "shp_1",
          sellerAccountId: "acc_seller",
          serviceLevel: "USPS_GROUND_ADVANTAGE",
        },
        context,
      ),
    ).rejects.toThrow("Postage label purchase is already in progress");

    expect(postageLabelProvider.purchaseUspsLabel).toHaveBeenCalledTimes(1);
    await expect(
      services.reconcileStalePostageLabelPurchases({
        staleBefore: "2026-04-02T00:20:00.000Z",
      }),
    ).resolves.toMatchObject({ checked: 1, failed: 1 });
    expect(db.readOperation()).toMatchObject({
      status: "failed",
      error_message: "No purchased provider label was found for the stale postage label purchase operation.",
    });
  });

  it("records provider capability failures with a distinct label error code", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const postageLabelProvider: PostageLabelProvider = {
      providerName: "sandbox-usps",
      providerMode: "test" as const,
      purchaseUspsLabel: vi.fn(async () => {
        throw new PostageLabelProviderError({
          kind: "capability",
          capability: "signature-delivery-confirmation",
          message: "Signature delivery confirmation is unavailable.",
          providerName: "sandbox-usps",
          providerMode: "test",
        });
      }),
      voidLabel: vi.fn(),
    };
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM fulfillment_shipment_pages")) {
          return {
            rows: [
              {
                shipment_id: "shp_1",
                order_id: "ord_1",
                seller_account_id: "acc_seller",
                status: "awaiting-label",
                package_status: "packed",
                shipping_destination_snapshot: shippingDestinationSnapshot,
                shipping_origin_snapshot: shippingOriginSnapshot,
                shipping_plan_snapshot: parcelShippingPlan,
              },
            ],
          };
        }

        return { rows: [] };
      }),
    };
    const services = createFulfillmentShipmentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      postageLabelProvider,
    });
    const context = {
      tenantId: "tnt_test" as never,
      audit: {
        performedByUserId: "usr_test" as never,
        forAccountId: "acc_seller" as never,
      },
    };

    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "CreateShipment",
        shipmentId: "shp_1" as never,
        orderId: "ord_1" as never,
        buyerAccountId: "acc_buyer" as never,
        sellerAccountId: "acc_seller" as never,
        shippingOption: "standard",
        shippingDestinationSnapshot,
        shippingOriginSnapshot,
        shippingPlanSnapshot: parcelShippingPlan,
        lines: [
          {
            lineId: "spl_1" as never,
            orderLineId: "oli_1",
            catalogItemId: "cat_1",
            productId: "cat_1::",
            itemTitle: "Charizard",
            itemSubtitle: null,
            productSummary: null,
            quantity: 1,
          },
        ],
        createdAt: "2026-04-02T00:00:00.000Z",
      },
      context,
    });
    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "StartShipmentPacking",
        startedAt: "2026-04-02T00:03:00.000Z",
      },
      context,
    });
    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "ConfirmShipmentPackingLine",
        lineId: "spl_1" as never,
        confirmedAt: "2026-04-02T00:04:00.000Z",
      },
      context,
    });
    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "PrepareShipmentPackage",
        packageCount: 1,
        preparedAt: "2026-04-02T00:05:00.000Z",
      },
      context,
    });

    await expect(
      services.purchaseUspsLabel(
        {
          shipmentId: "shp_1",
          sellerAccountId: "acc_seller",
          serviceLevel: "USPS_GROUND_ADVANTAGE",
        },
        context,
      ),
    ).rejects.toThrow("Signature delivery confirmation is unavailable.");

    const failedEvent = readAllEvents().find(
      (event) => event.eventType === "fulfillment.shipment.label-purchase-failed",
    );
    expect(failedEvent?.payload).toMatchObject({
      errorCode: "postage_provider_capability_failure",
      errorMessage: "Signature delivery confirmation is unavailable.",
      postageProviderName: "sandbox-usps",
      postageProviderMode: "test",
    });
  });

  it("uses the original shipping plan snapshot when a voided label is re-bought", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    let purchaseCount = 0;
    const postageLabelProvider: PostageLabelProvider = {
      providerName: "sandbox-usps",
      providerMode: "test" as const,
      purchaseUspsLabel: vi.fn(async () => {
        purchaseCount += 1;
        return {
          providerName: "sandbox-usps",
          providerMode: "test" as const,
          providerShipmentId: `sandbox_shipment_${purchaseCount}`,
          providerLabelId: `sandbox_label_${purchaseCount}`,
          providerRateId: "sandbox_rate_1",
          carrierName: "USPS",
          serviceLevel: "USPS_GROUND_ADVANTAGE",
          labelReference: `sandbox_label_${purchaseCount}`,
          labelDocumentUrl: "https://sandbox.test/label.pdf",
          trackingIdentifier: "940000000000000000",
          postageAmountCents: 499,
          postageCurrency: "USD",
          purchasedAt: "2026-04-02T00:10:00.000Z",
        };
      }),
      voidLabel: vi.fn(async () => ({
        providerName: "sandbox-usps",
        providerMode: "test" as const,
        refundReference: "sandbox_refund_1",
        refundStatus: "submitted",
        voidedAt: "2026-04-02T00:15:00.000Z",
      })),
    };
    const awaitingLabelRow = {
      shipment_id: "shp_1",
      order_id: "ord_1",
      seller_account_id: "acc_seller",
      status: "awaiting-label",
      package_status: "packed",
      shipping_destination_snapshot: shippingDestinationSnapshot,
      shipping_origin_snapshot: shippingOriginSnapshot,
      shipping_plan_snapshot: parcelShippingPlan,
    };
    const labelAttachedRow = {
      ...awaitingLabelRow,
      status: "label-attached",
      postage_provider_shipment_id: "sandbox_shipment_1",
      postage_provider_label_id: "sandbox_label_1",
      tracking_identifier: "940000000000000000",
    };
    const shipmentRows = [awaitingLabelRow, labelAttachedRow, awaitingLabelRow, awaitingLabelRow];
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM fulfillment_shipment_pages")) {
          return { rows: [shipmentRows.shift() ?? awaitingLabelRow] };
        }

        return { rows: [] };
      }),
    };
    const services = createFulfillmentShipmentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      postageLabelProvider,
    });
    const context = {
      tenantId: "tnt_test" as never,
      audit: {
        performedByUserId: "usr_test" as never,
        forAccountId: "acc_seller" as never,
      },
    };

    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "CreateShipment",
        shipmentId: "shp_1" as never,
        orderId: "ord_1" as never,
        buyerAccountId: "acc_buyer" as never,
        sellerAccountId: "acc_seller" as never,
        shippingOption: "standard",
        shippingDestinationSnapshot,
        shippingOriginSnapshot,
        shippingPlanSnapshot: parcelShippingPlan,
        lines: [
          {
            lineId: "spl_1" as never,
            orderLineId: "oli_1",
            catalogItemId: "cat_1",
            productId: "cat_1::",
            itemTitle: "Charizard",
            itemSubtitle: null,
            productSummary: null,
            quantity: 1,
          },
        ],
        createdAt: "2026-04-02T00:00:00.000Z",
      },
      context,
    });
    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "StartShipmentPacking",
        startedAt: "2026-04-02T00:03:00.000Z",
      },
      context,
    });
    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "ConfirmShipmentPackingLine",
        lineId: "spl_1" as never,
        confirmedAt: "2026-04-02T00:04:00.000Z",
      },
      context,
    });
    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "PrepareShipmentPackage",
        packageCount: 1,
        preparedAt: "2026-04-02T00:05:00.000Z",
      },
      context,
    });

    await services.purchaseUspsLabel(
      {
        shipmentId: "shp_1",
        sellerAccountId: "acc_seller",
        serviceLevel: "USPS_GROUND_ADVANTAGE",
      },
      context,
    );
    await services.voidLabel({ shipmentId: "shp_1", sellerAccountId: "acc_seller" }, context);
    expect(readAllEvents().at(-1)?.eventType).toBe("fulfillment.shipment.label-voided");
    expect(
      readAllEvents().filter((event) => event.eventType === "fulfillment.shipment.label-refund-status-recorded"),
    ).toEqual([]);
    await expect(
      services.purchaseUspsLabel(
        {
          shipmentId: "shp_1",
          sellerAccountId: "acc_seller",
          serviceLevel: "First",
          package: {
            mailpieceClass: "letter",
            lengthInches: 9.5,
            widthInches: 4.125,
            heightInches: 0.25,
            weightOunces: 1,
          },
        },
        context,
      ),
    ).rejects.toThrow("Parcel postage is required by the committed postage policy snapshot for this shipment.");
    expect(postageLabelProvider.purchaseUspsLabel).toHaveBeenCalledTimes(1);

    await services.purchaseUspsLabel(
      {
        shipmentId: "shp_1",
        sellerAccountId: "acc_seller",
        serviceLevel: "USPS_GROUND_ADVANTAGE",
      },
      context,
    );

    expect(postageLabelProvider.purchaseUspsLabel).toHaveBeenCalledTimes(2);
    expect(postageLabelProvider.purchaseUspsLabel).toHaveBeenLastCalledWith(
      expect.objectContaining({
        deliveryConfirmation: "signature",
        package: expect.objectContaining({
          mailpieceClass: "parcel",
          weightOunces: 5.25,
        }),
      }),
    );
  });

  it("validates the aggregate before submitting provider label voids", async () => {
    const { eventStore } = createInMemoryEventStore();
    const postageLabelProvider: PostageLabelProvider = {
      providerName: "sandbox-usps",
      providerMode: "test" as const,
      purchaseUspsLabel: vi.fn(),
      voidLabel: vi.fn(async () => ({
        providerName: "sandbox-usps",
        providerMode: "test" as const,
        refundReference: "sandbox_refund_1",
        refundStatus: "submitted",
        voidedAt: "2026-04-02T00:15:00.000Z",
      })),
    };
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM fulfillment_shipment_pages")) {
          return {
            rows: [
              createPackedShipmentRow({
                status: "label-attached",
                label_status: "purchased",
                tracking_identifier: "940000000000000000",
                postage_provider_shipment_id: "sandbox_shipment_1",
                postage_provider_label_id: "sandbox_label_1",
              }),
            ],
          };
        }
        return { rows: [], rowCount: 0 };
      }),
    };
    const services = createFulfillmentShipmentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      postageLabelProvider,
    });
    const context = {
      tenantId: "tnt_test" as never,
      audit: {
        performedByUserId: "usr_test" as never,
        forAccountId: "acc_seller" as never,
      },
    };
    await seedPackedShipmentAggregate(services, context);
    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "AttachShipmentLabel",
        shippingMethod: "standard",
        carrierName: "USPS",
        labelReference: "sandbox_label_1",
        trackingIdentifier: "940000000000000000",
        postageProviderShipmentId: "sandbox_shipment_1",
        postageProviderLabelId: "sandbox_label_1",
        postageAmountCents: 499,
        postageCurrency: "USD",
        attachedAt: "2026-04-02T00:10:00.000Z",
      },
      context,
    });
    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "DispatchShipment",
        dispatchedAt: "2026-04-02T00:12:00.000Z",
      },
      context,
    });

    await expect(services.voidLabel({ shipmentId: "shp_1", sellerAccountId: "acc_seller" }, context)).rejects.toThrow(
      "Only attached labels can be voided before dispatch.",
    );

    expect(postageLabelProvider.voidLabel).not.toHaveBeenCalled();
    expect(db.query).not.toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO fulfillment_postage_label_operations"),
      expect.anything(),
    );
  });

  describe("shipment-label-refund-producer-callers", () => {
    const context = {
      tenantId: "tnt_test" as never,
      audit: {
        performedByUserId: "usr_test" as never,
        forAccountId: "acc_seller" as never,
      },
    };
    const terminalResult = {
      refundStatus: "refunded" as const,
      refundReference: "synthetic_refund_A",
      voidedAt: "2026-09-10T00:02:00.000Z",
    };

    function expectStoredOriginalLabelFact(
      readAllEvents: () => readonly StoredEvent[],
      expected: Readonly<{
        refundStatus: "refunded" | "rejected";
        refundReference: string;
        voidedAt: string;
      }> = terminalResult,
    ) {
      const stored = readAllEvents().find(
        (event) => event.eventType === "fulfillment.shipment.label-refund-status-recorded",
      );
      expect(stored).toBeDefined();
      expect(toTransportEvent(stored!)).toMatchObject({
        type: "fulfillment.shipment.label-refund-status-recorded",
        data: {
          shipmentId: "shp_1",
          postageProviderLabelId: "synthetic_label_A",
          refundStatus: expected.refundStatus,
          refundReference: expected.refundReference,
          resolvedAt: expected.voidedAt,
        },
      });
    }

    it("stores the terminal fact from the non-attempt void runtime after its aggregate preflight", async () => {
      const { eventStore, readAllEvents } = createInMemoryEventStore();
      const db = createPostageOperationDb(
        createPackedShipmentRow({
          tenant_id: "tnt_test",
          status: "label-attached",
          label_status: "purchased",
          tracking_identifier: "synthetic_tracking_A",
          postage_provider_shipment_id: "synthetic_shipment_A",
          postage_provider_label_id: "synthetic_label_A",
        }),
      );
      const services = createFulfillmentShipmentRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: db as never,
        postageLabelProvider: {
          providerName: "synthetic-postage",
          providerMode: "test",
          purchaseUspsLabel: vi.fn(),
          voidLabel: vi.fn(async () => ({
            providerName: "synthetic-postage",
            providerMode: "test" as const,
            ...terminalResult,
          })),
        },
      });
      await seedAttachedShipmentAggregate(services, context);

      await services.voidLabel({ shipmentId: "shp_1", sellerAccountId: "acc_seller" }, context);

      expect(
        readAllEvents()
          .slice(-2)
          .map((event) => event.eventType),
      ).toEqual(["fulfillment.shipment.label-voided", "fulfillment.shipment.label-refund-status-recorded"]);
      expectStoredOriginalLabelFact(readAllEvents);
    });

    it("stores the terminal fact from a newly reserved authoritative void attempt", async () => {
      const { eventStore, readAllEvents } = createInMemoryEventStore();
      const rejectedResult = {
        refundStatus: "rejected" as const,
        refundReference: "synthetic_refund_A_rejected",
        voidedAt: "2026-09-10T00:02:01.000Z",
      };
      const db = createAuthoritativeVoidOperationDb({ status: "reserved", providerResult: rejectedResult });
      const services = createFulfillmentShipmentRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: db as never,
        postageLabelProvider: {
          providerName: "synthetic-postage",
          providerMode: "test",
          purchaseUspsLabel: vi.fn(),
          voidLabel: vi.fn(async () => ({
            providerName: "synthetic-postage",
            providerMode: "test" as const,
            ...rejectedResult,
          })),
        },
      });
      await seedAttachedShipmentAggregate(services, context);

      await services.voidLabel(
        {
          shipmentId: "shp_1",
          sellerAccountId: "acc_seller",
          mutationAttemptId: "018f47d2-9d2a-4d68-8f33-6fb718c7829a",
        },
        context,
      );

      expectStoredOriginalLabelFact(readAllEvents, rejectedResult);
    });

    it("stores the terminal fact when a retry finds the provider-succeeded void operation", async () => {
      const { eventStore, readAllEvents } = createInMemoryEventStore();
      const db = createAuthoritativeVoidOperationDb({
        status: "provider-succeeded",
        providerResult: terminalResult,
        reserveAsExisting: true,
      });
      const providerVoid = vi.fn();
      const services = createFulfillmentShipmentRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: db as never,
        postageLabelProvider: {
          providerName: "synthetic-postage",
          providerMode: "test",
          purchaseUspsLabel: vi.fn(),
          voidLabel: providerVoid,
        },
      });
      await seedAttachedShipmentAggregate(services, context);

      await services.voidLabel(
        {
          shipmentId: "shp_1",
          sellerAccountId: "acc_seller",
          mutationAttemptId: "118f47d2-9d2a-4d68-8f33-6fb718c7829b",
        },
        context,
      );

      expect(providerVoid).not.toHaveBeenCalled();
      expectStoredOriginalLabelFact(readAllEvents);
    });

    it("tells a retry that its void was closed before it reached the carrier", async () => {
      const { eventStore } = createInMemoryEventStore();
      const providerVoid = vi.fn();
      const services = createFulfillmentShipmentRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: createAuthoritativeVoidOperationDb({
          status: "failed-safe",
          providerResult: terminalResult,
          reserveAsExisting: true,
        }) as never,
        postageLabelProvider: {
          providerName: "synthetic-postage",
          providerMode: "test",
          purchaseUspsLabel: vi.fn(),
          voidLabel: providerVoid,
        },
      });
      await seedAttachedShipmentAggregate(services, context);

      await expect(
        services.voidLabel(
          {
            shipmentId: "shp_1",
            sellerAccountId: "acc_seller",
            mutationAttemptId: "118f47d2-9d2a-4d68-8f33-6fb718c7829b",
          },
          context,
        ),
      ).rejects.toThrow("Postage label void was closed before it reached the carrier. Start a new one.");
      expect(providerVoid).not.toHaveBeenCalled();
    });

    it("stores the terminal fact when operation reconciliation finalizes the provider result", async () => {
      const { eventStore, readAllEvents } = createInMemoryEventStore();
      const db = createAuthoritativeVoidOperationDb({ status: "provider-succeeded", providerResult: terminalResult });
      const services = createFulfillmentShipmentRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: db as never,
      });
      await seedAttachedShipmentAggregate(services, context);

      await expect(
        services.reconcilePostageOperationLocator({
          operationId: "pop_synthetic_void_A",
          tenantId: "tnt_test",
          subjectKind: "shipment",
          subjectId: "shp_1",
        }),
      ).resolves.toEqual({ outcome: "effect-applied" });

      expectStoredOriginalLabelFact(readAllEvents);
    });

    describe("a void whose answer from the carrier was lost", () => {
      const locator = {
        operationId: "pop_synthetic_void_A",
        tenantId: "tnt_test",
        subjectKind: "shipment",
        subjectId: "shp_1",
      } as const;

      async function lostAnswer(refund?: () => Promise<UspsShipmentRefund>) {
        const { eventStore, readAllEvents } = createInMemoryEventStore();
        const db = createAuthoritativeVoidOperationDb({ status: "ambiguous", providerResult: terminalResult });
        const provider = {
          providerName: "synthetic-postage",
          providerMode: "test" as const,
          purchaseUspsLabel: vi.fn(),
          voidLabel: vi.fn(),
          ...(refund ? { refundUspsShipment: vi.fn(refund) } : {}),
        };
        const services = createFulfillmentShipmentRuntime({
          eventStore,
          checkpointStore: createCheckpointStore(),
          db: db as never,
          postageLabelProvider: provider,
        });
        await seedAttachedShipmentAggregate(services, context);
        const labelFacts = () =>
          readAllEvents()
            .map((event) => toTransportEvent(event))
            .filter((event) => /label-(voided|refund-status-recorded)$/.test(event.type))
            .map((event) => [event.type.split(".").at(-1), (event.data as { refundStatus: string }).refundStatus]);
        return { db, provider, services, labelFacts };
      }

      it.each([
        ["submitted", [["label-voided", "submitted"]]],
        [
          "refunded",
          [
            ["label-voided", "refunded"],
            ["label-refund-status-recorded", "refunded"],
          ],
        ],
        [
          "rejected",
          [
            ["label-voided", "rejected"],
            ["label-refund-status-recorded", "rejected"],
          ],
        ],
      ] as const)(
        "is settled from a refund the carrier says is %s, and never asked for again",
        async (status, facts) => {
          const { db, provider, services, labelFacts } = await lostAnswer(async () => ({
            status,
            refundReference: "synthetic_refund_A",
          }));

          await expect(services.reconcilePostageOperationLocator(locator)).resolves.toEqual({
            outcome: "effect-applied",
          });

          // The provider reads how the refund stands before it asks, which the plain void never does.
          expect(provider.refundUspsShipment).toHaveBeenCalledExactlyOnceWith({
            providerShipmentId: "synthetic_shipment_A",
          });
          expect(provider.voidLabel).not.toHaveBeenCalled();
          expect(labelFacts()).toEqual(facts);
          expect(db.readOperation()).toMatchObject({
            status: "effect-applied",
            provider_result_json: { refundStatus: status, refundReference: "synthetic_refund_A" },
          });
        },
      );

      it("stays as it is for the next pass while the carrier cannot say", async () => {
        const { db, services, labelFacts } = await lostAnswer(async () => {
          throw new Error("connection lost");
        });

        await expect(services.reconcilePostageOperationLocator(locator)).rejects.toThrow("connection lost");

        expect(labelFacts()).toEqual([]);
        expect(db.readOperation()).toMatchObject({ status: "ambiguous", claim_token: null });
      });

      it("asks the carrier nothing about a label the shipment has left with since", async () => {
        const { db, provider, services, labelFacts } = await lostAnswer(async () => ({
          status: "submitted",
          refundReference: "synthetic_refund_A",
        }));
        await services.commandHandler({
          streamId: "fulfillment.shipment-shp_1",
          command: { type: "DispatchShipment", dispatchedAt: "2026-09-10T00:03:00.000Z" },
          context,
        });

        await expect(services.reconcilePostageOperationLocator(locator)).resolves.toEqual({ outcome: "closed" });

        expect(provider.refundUspsShipment).not.toHaveBeenCalled();
        expect(labelFacts()).toEqual([]);
        expect(db.readOperation()).toMatchObject({
          status: "failed-safe",
          closed_reason: "shipment-refuses-postage-operation",
        });
      });

      it("waits for a postage account that can read how the refund stands", async () => {
        const { db, provider, services } = await lostAnswer();

        await expect(services.reconcilePostageOperationLocator(locator)).resolves.toEqual({ outcome: "ambiguous" });

        expect(provider.voidLabel).not.toHaveBeenCalled();
        expect(db.readOperation()).toMatchObject({ status: "ambiguous", lifecycle_generation: 0 });
      });

      /** The carrier's refund message, for a void that is still unknown and was last touched at microsecond precision. */
      async function refundMessage(status: "refunded" | "rejected", shipmentStatus: string) {
        const { eventStore, readAllEvents } = createInMemoryEventStore();
        const recordedOnVoid = vi.fn();
        const db = {
          query: vi.fn(async (sql: string, values: readonly unknown[] = []) => {
            const receipt = webhookReceiptQueryResult(sql, values);
            if (receipt) return receipt;
            if (sql.includes("FROM fulfillment_shipment_pages")) {
              return {
                rows: [
                  {
                    subject_kind: "shipment",
                    subject_id: "shp_1",
                    shipment_id: "shp_1",
                    tenant_id: "tnt_test",
                    seller_account_id: "acc_seller",
                    status: shipmentStatus,
                    label_status: "purchased",
                    label_refund_status: null,
                    label_voided_at: null,
                    tracking_identifier: "synthetic_tracking_A",
                    postage_provider_shipment_id: "synthetic_shipment_A",
                    postage_provider_label_id: "synthetic_label_A",
                    refund_postage_provider_label_id: "synthetic_label_A",
                    matched_void_operation_key: "postage-operation/v1:tnt_test:acc_seller:synthetic_digest_A",
                    matched_void_operation_kind: "void-label",
                    matched_void_operation_refund_status: null,
                    matched_void_operation_id: "pop_synthetic_void_A",
                    matched_void_operation_status: "ambiguous",
                    matched_void_operation_lifecycle_generation: 1,
                    matched_void_operation_updated_at: "2026-09-10T00:02:00.123456Z",
                  },
                ],
              };
            }
            if (sql.includes("SET status = CASE WHEN $8 = 'refunded'")) {
              recordedOnVoid(values.slice(4, 9));
              return { rows: [{ operation_id: values[0] }] };
            }
            return { rows: [], rowCount: 0 };
          }),
        };
        const services = createFulfillmentShipmentRuntime({
          eventStore,
          checkpointStore: createCheckpointStore(),
          db: db as never,
          postageWebhookGateway: {
            processPostageProviderWebhook: async () => ({
              providerEventId: "evt_refund_lost_answer",
              providerName: "synthetic-postage",
              providerMode: "test" as const,
              eventKind: "refund-status" as const,
              providerObjectReference: "synthetic_refund_A",
              providerShipmentId: "synthetic_shipment_A",
              trackingIdentifier: "synthetic_tracking_A",
              status,
              occurredAt: "2026-09-12T00:00:00.000Z",
              receivedAt: "2026-09-12T00:00:01.000Z",
              payload: {},
            }),
          },
        });
        await seedAttachedShipmentAggregate(services, context);
        if (shipmentStatus === "dispatched") {
          await services.commandHandler({
            streamId: "fulfillment.shipment-shp_1",
            command: { type: "DispatchShipment", dispatchedAt: "2026-09-10T00:03:00.000Z" },
            context,
          });
        }
        const { processingResult } = await services.processPostageProviderWebhook(
          { rawBody: "{}", method: "POST", path: "/api/fulfillment/provider/postage/webhooks", headers: new Headers() },
          context,
        );
        const labelFacts = readAllEvents()
          .map((event) => toTransportEvent(event))
          .filter((event) => /label-(voided|refund-status-recorded)$/.test(event.type))
          .map((event) => [event.type.split(".").at(-1), (event.data as { refundStatus: string }).refundStatus]);
        return { processingResult, labelFacts, recordedOnVoid };
      }

      it("is settled by the carrier's refund message when that comes first", async () => {
        const { processingResult, labelFacts, recordedOnVoid } = await refundMessage("refunded", "label-attached");

        expect(processingResult).toBe("refund-refunded");
        expect(labelFacts).toEqual([
          ["label-voided", "refunded"],
          ["label-refund-status-recorded", "refunded"],
        ]);
        // The void is found as it was read, to the microsecond.
        expect(recordedOnVoid).toHaveBeenCalledExactlyOnceWith([
          "ambiguous",
          1,
          "2026-09-10T00:02:00.123456Z",
          "refunded",
          "synthetic_refund_A",
        ]);
      });

      it("records the carrier's decision on the void alone when the shipment left with the label", async () => {
        const { processingResult, labelFacts, recordedOnVoid } = await refundMessage("rejected", "dispatched");

        expect(processingResult).toBe("refund-rejected");
        expect(labelFacts).toEqual([]);
        expect(recordedOnVoid).toHaveBeenCalledOnce();
      });
    });
  });

  describe("a label the carrier sold without the insurance asked for", () => {
    const context = {
      tenantId: "tnt_test" as never,
      audit: { performedByUserId: "usr_test" as never, forAccountId: "acc_seller" as never },
    };
    const purchase = {
      operationId: "pop_synthetic_purchase_A",
      tenantId: "tnt_test",
      subjectKind: "shipment",
      subjectId: "shp_1",
    } as const;
    const told = "without the insurance this shipment needs";
    const givenBack = [
      ["purchase-usps-label", "failed-safe", "label-uninsured"],
      ["orphan-label-void", "effect-applied", null],
    ];
    const uninsured = () =>
      new PostageLabelProviderError({
        kind: "capability",
        capability: "insurance",
        message: "The carrier did not confirm the requested insurance amount.",
        providerName: "synthetic-postage",
        providerMode: "test",
        boughtLabel: {
          providerShipmentId: "synthetic_shipment_U",
          providerLabelId: "synthetic_label_U",
          trackingIdentifier: "synthetic_tracking_U",
        },
      });

    async function soldUninsured(seed?: "reserved" | "ambiguous") {
      const { eventStore, readAllEvents } = createInMemoryEventStore();
      const db = createPurchaseOperationsDb(seed);
      const provider = {
        providerName: "synthetic-postage",
        providerMode: "test" as const,
        purchaseUspsLabel: vi.fn<PostageLabelProvider["purchaseUspsLabel"]>(async () => {
          throw uninsured();
        }),
        recoverPurchasedUspsLabel: vi.fn<NonNullable<PostageLabelProvider["recoverPurchasedUspsLabel"]>>(async () => {
          throw uninsured();
        }),
        refundUspsShipment: vi.fn(
          async (_request: Readonly<{ providerShipmentId: string }>): Promise<UspsShipmentRefund> => ({
            status: "submitted",
            refundReference: "synthetic_refund_U",
          }),
        ),
        voidLabel: vi.fn(),
      };
      const services = createFulfillmentShipmentRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: db as never,
        postageLabelProvider: provider,
      });
      await seedPackedShipmentAggregate(services, context);
      const labelFacts = () =>
        readAllEvents()
          .map((event) => toTransportEvent(event).type.split(".").at(-1)!)
          .filter((type) => type.startsWith("label-"));
      const buy = (mutationAttemptId: string) =>
        services.purchaseUspsLabel(
          {
            shipmentId: "shp_1",
            sellerAccountId: "acc_seller",
            serviceLevel: "USPS_GROUND_ADVANTAGE",
            mutationAttemptId,
          },
          context,
        );
      return { db, provider, services, labelFacts, buy };
    }

    it("is given back as soon as the seller's purchase is answered, and the seller can buy another", async () => {
      const { db, provider, labelFacts, buy } = await soldUninsured();
      const first = "018f47d2-9d2a-4d68-8f33-6fb718c7829a";

      await expect(buy(first)).rejects.toThrow(told);

      expect(provider.refundUspsShipment).toHaveBeenCalledExactlyOnceWith({
        providerShipmentId: "synthetic_shipment_U",
      });
      expect(db.operations()).toEqual(givenBack);
      // The shipment keeps why it has no label, and never had this one.
      expect(labelFacts()).toEqual(["label-purchase-failed"]);

      // Asked again, the same purchase says the same and buys nothing.
      await expect(buy(first)).rejects.toThrow(told);
      expect(provider.purchaseUspsLabel).toHaveBeenCalledOnce();

      provider.purchaseUspsLabel.mockResolvedValueOnce({ ...purchasedSandboxLabel, providerName: "synthetic-postage" });
      await expect(buy("118f47d2-9d2a-4d68-8f33-6fb718c7829b")).resolves.toMatchObject({
        trackingIdentifier: purchasedSandboxLabel.trackingIdentifier,
      });
      expect(labelFacts()).toEqual(["label-purchase-failed", "label-attached"]);
      expect(provider.refundUspsShipment).toHaveBeenCalledOnce();
    });

    it("is given back when the reconciliation makes the purchase its caller left behind", async () => {
      const { db, provider, services, labelFacts } = await soldUninsured("reserved");

      await expect(services.reconcilePostageOperationLocator(purchase)).resolves.toEqual({ outcome: "closed" });

      expect(provider.refundUspsShipment).toHaveBeenCalledExactlyOnceWith({
        providerShipmentId: "synthetic_shipment_U",
      });
      expect(db.operations()).toEqual(givenBack);
      expect(labelFacts()).toEqual(["label-purchase-failed"]);
    });

    it("is given back when it is found later, and is never put on the shipment", async () => {
      const { db, provider, services, labelFacts } = await soldUninsured("ambiguous");

      await expect(services.reconcilePostageOperationLocator(purchase)).resolves.toEqual({ outcome: "closed" });

      expect(provider.recoverPurchasedUspsLabel).toHaveBeenCalledExactlyOnceWith({
        idempotencyKey: "synthetic_idempotency_P",
        insuranceAmount: "500.00",
      });
      expect(provider.purchaseUspsLabel).not.toHaveBeenCalled();
      expect(provider.refundUspsShipment).toHaveBeenCalledExactlyOnceWith({
        providerShipmentId: "synthetic_shipment_U",
      });
      expect(db.operations()).toEqual(givenBack);
      expect(labelFacts()).toEqual(["label-purchase-failed"]);
    });

    it("keeps one void when the refund's answer is lost, and settles it on the next pass", async () => {
      const { db, provider, services, buy } = await soldUninsured();
      provider.refundUspsShipment.mockRejectedValueOnce(new Error("connection lost"));

      // The seller is told the same whether or not the carrier could be asked yet.
      await expect(buy("018f47d2-9d2a-4d68-8f33-6fb718c7829a")).rejects.toThrow(told);
      expect(db.operations()).toEqual([givenBack[0], ["orphan-label-void", "reserved", null]]);

      const unused = { ...purchase, operationId: db.voidId()! };
      await expect(services.reconcilePostageOperationLocator(unused)).resolves.toEqual({
        outcome: "effect-applied",
      });
      expect(db.operations()).toEqual(givenBack);
      // The provider reads how the refund stands before it asks, so the repeat asks the carrier nothing twice.
      expect(provider.refundUspsShipment).toHaveBeenCalledTimes(2);
      await services.reconcilePostageOperationLocator(unused);
      expect(provider.refundUspsShipment).toHaveBeenCalledTimes(2);
    });

    it("is given back for a shipment that stopped waiting for a label meanwhile", async () => {
      const { db, provider, services, labelFacts } = await soldUninsured("ambiguous");
      for (const cancellationSignal of [
        { orderId: "ord_1" as never, origin: "order-cancelled", reason: "buyer-cancelled" } as const,
        undefined,
      ]) {
        await services.commandHandler({
          streamId: "fulfillment.shipment-shp_1",
          command: { type: "CancelShipment", cancelledAt: "2026-09-10T00:03:00.000Z", cancellationSignal },
          context,
        });
      }

      await expect(services.reconcilePostageOperationLocator(purchase)).resolves.toEqual({ outcome: "closed" });

      expect(provider.refundUspsShipment).toHaveBeenCalledOnce();
      expect(db.operations()).toEqual(givenBack);
      expect(labelFacts()).toEqual([]);
    });
  });

  it.each([
    ["the service it names", { serviceLevel: "First" }],
    ["First when it names none", {}],
  ])("purchases Letter Mail postage from the committed package plan weight, with %s", async (_case, choice) => {
    const { eventStore } = createInMemoryEventStore();
    const postageLabelProvider: PostageLabelProvider = {
      providerName: "sandbox-usps",
      providerMode: "test" as const,
      purchaseUspsLabel: vi.fn(async () => ({
        providerName: "sandbox-usps",
        providerMode: "test" as const,
        providerShipmentId: "sandbox_letter_shipment_1",
        providerLabelId: "sandbox_letter_label_1",
        providerRateId: "sandbox_letter_rate_1",
        carrierName: "USPS",
        serviceLevel: "First",
        labelReference: "sandbox_letter_label_1",
        labelDocumentUrl: "https://sandbox.test/letter-label.pdf",
        trackingIdentifier: "940000000000000001",
        postageAmountCents: 73,
        postageCurrency: "USD",
        purchasedAt: "2026-04-02T00:10:00.000Z",
      })),
      voidLabel: vi.fn(),
    };
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM fulfillment_shipment_pages")) {
          return {
            rows: [
              {
                shipment_id: "shp_letter_1",
                order_id: "ord_1",
                seller_account_id: "acc_seller",
                status: "awaiting-label",
                package_status: "packed",
                shipping_destination_snapshot: shippingDestinationSnapshot,
                shipping_origin_snapshot: shippingOriginSnapshot,
                shipping_plan_snapshot: letterShippingPlan,
              },
            ],
          };
        }

        return { rows: [] };
      }),
    };
    const services = createFulfillmentShipmentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      postageLabelProvider,
    });
    const context = {
      tenantId: "tnt_test" as never,
      audit: {
        performedByUserId: "usr_test" as never,
        forAccountId: "acc_seller" as never,
      },
    };

    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_letter_1",
      command: {
        type: "CreateShipment",
        shipmentId: "shp_letter_1" as never,
        orderId: "ord_1" as never,
        buyerAccountId: "acc_buyer" as never,
        sellerAccountId: "acc_seller" as never,
        shippingOption: "standard",
        shippingDestinationSnapshot,
        shippingOriginSnapshot,
        shippingPlanSnapshot: letterShippingPlan,
        lines: [
          {
            lineId: "spl_1" as never,
            orderLineId: "oli_1",
            catalogItemId: "cat_1",
            productId: "cat_1::",
            itemTitle: "Charizard",
            itemSubtitle: null,
            productSummary: null,
            quantity: 1,
          },
        ],
        createdAt: "2026-04-02T00:00:00.000Z",
      },
      context,
    });
    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_letter_1",
      command: {
        type: "StartShipmentPacking",
        startedAt: "2026-04-02T00:03:00.000Z",
      },
      context,
    });
    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_letter_1",
      command: {
        type: "ConfirmShipmentPackingLine",
        lineId: "spl_1" as never,
        confirmedAt: "2026-04-02T00:04:00.000Z",
      },
      context,
    });
    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_letter_1",
      command: {
        type: "PrepareShipmentPackage",
        packageCount: 1,
        preparedAt: "2026-04-02T00:05:00.000Z",
      },
      context,
    });

    await services.purchaseUspsLabel(
      {
        shipmentId: "shp_letter_1",
        sellerAccountId: "acc_seller",
        ...choice,
      },
      context,
    );

    expect(postageLabelProvider.purchaseUspsLabel).toHaveBeenCalledWith(
      expect.objectContaining({
        serviceLevel: "First",
        deliveryConfirmation: null,
        insuranceAmount: null,
        labelSize: "7x3",
        package: {
          mailpieceClass: "letter",
          lengthInches: 9.5,
          widthInches: 4.125,
          heightInches: 0.25,
          weightOunces: 0.47,
        },
      }),
    );
  });

  it("rejects label address overrides without an override reason", async () => {
    const { eventStore } = createInMemoryEventStore();
    const postageLabelProvider: PostageLabelProvider = {
      providerName: "sandbox-usps",
      providerMode: "test" as const,
      purchaseUspsLabel: vi.fn(),
      voidLabel: vi.fn(async () => ({
        providerName: "sandbox-usps",
        providerMode: "test" as const,
        refundReference: "sandbox_refund_1",
        refundStatus: "submitted",
        voidedAt: "2026-04-02T00:15:00.000Z",
      })),
    };
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM fulfillment_shipment_pages")) {
          return {
            rows: [
              {
                subject_kind: "shipment",
                subject_id: "shp_1",
                shipment_id: "shp_1",
                order_id: "ord_1",
                seller_account_id: "acc_seller",
                status: "awaiting-label",
                package_status: "packed",
                shipping_destination_snapshot: shippingDestinationSnapshot,
                shipping_origin_snapshot: shippingOriginSnapshot,
              },
            ],
          };
        }

        return { rows: [] };
      }),
    };
    const services = createFulfillmentShipmentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      postageLabelProvider,
    });

    await expect(
      services.purchaseUspsLabel(
        {
          shipmentId: "shp_1",
          sellerAccountId: "acc_seller",
          serviceLevel: "USPS_GROUND_ADVANTAGE",
          sender: {
            name: "Seller",
            street1: "9 Override St",
            city: "Austin",
            state: "TX",
            postalCode: "78701",
            country: "US",
          },
          package: {
            lengthInches: 7,
            widthInches: 5,
            heightInches: 1,
            weightOunces: 4,
          },
        },
        {
          tenantId: "tnt_test" as never,
          audit: {
            performedByUserId: "usr_test" as never,
            forAccountId: "acc_seller" as never,
          },
        },
      ),
    ).rejects.toThrow("Address override reason is required when label addresses differ from shipment snapshots.");
    expect(postageLabelProvider.purchaseUspsLabel).not.toHaveBeenCalled();
  });

  it("records audit metadata when label address overrides include a reason", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const postageLabelProvider: PostageLabelProvider = {
      providerName: "sandbox-usps",
      providerMode: "test" as const,
      purchaseUspsLabel: vi.fn(async () => ({
        providerName: "sandbox-usps",
        providerMode: "test" as const,
        providerShipmentId: "sandbox_shipment_1",
        providerLabelId: "sandbox_label_1",
        providerRateId: "sandbox_rate_1",
        carrierName: "USPS",
        serviceLevel: "USPS_GROUND_ADVANTAGE",
        labelReference: "sandbox_label_1",
        labelDocumentUrl: "https://sandbox.test/label.pdf",
        trackingIdentifier: "940000000000000000",
        postageAmountCents: 499,
        postageCurrency: "USD",
        purchasedAt: "2026-04-02T00:10:00.000Z",
      })),
      voidLabel: vi.fn(async () => ({
        providerName: "sandbox-usps",
        providerMode: "test" as const,
        refundReference: "sandbox_refund_1",
        refundStatus: "submitted",
        voidedAt: "2026-04-02T00:15:00.000Z",
      })),
    };
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM fulfillment_shipment_pages")) {
          return {
            rows: [
              {
                shipment_id: "shp_1",
                order_id: "ord_1",
                seller_account_id: "acc_seller",
                status: "awaiting-label",
                package_status: "packed",
                shipping_destination_snapshot: shippingDestinationSnapshot,
                shipping_origin_snapshot: shippingOriginSnapshot,
              },
            ],
          };
        }

        return { rows: [] };
      }),
    };
    const services = createFulfillmentShipmentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      postageLabelProvider,
    });
    const context = {
      tenantId: "tnt_test" as never,
      audit: {
        performedByUserId: "usr_test" as never,
        forAccountId: "acc_seller" as never,
      },
    };

    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "CreateShipment",
        shipmentId: "shp_1" as never,
        orderId: "ord_1" as never,
        buyerAccountId: "acc_buyer" as never,
        sellerAccountId: "acc_seller" as never,
        shippingOption: "standard",
        shippingDestinationSnapshot,
        shippingOriginSnapshot,
        lines: [
          {
            lineId: "spl_1" as never,
            orderLineId: "oli_1",
            catalogItemId: "cat_1",
            productId: "cat_1::",
            itemTitle: "Charizard",
            itemSubtitle: null,
            productSummary: null,
            quantity: 1,
          },
        ],
        createdAt: "2026-04-02T00:00:00.000Z",
      },
      context,
    });
    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "StartShipmentPacking",
        startedAt: "2026-04-02T00:03:00.000Z",
      },
      context,
    });
    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "ConfirmShipmentPackingLine",
        lineId: "spl_1" as never,
        confirmedAt: "2026-04-02T00:04:00.000Z",
      },
      context,
    });
    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "PrepareShipmentPackage",
        packageCount: 1,
        preparedAt: "2026-04-02T00:05:00.000Z",
      },
      context,
    });

    await services.purchaseUspsLabel(
      {
        shipmentId: "shp_1",
        sellerAccountId: "acc_seller",
        serviceLevel: "USPS_GROUND_ADVANTAGE",
        recipient: {
          name: "Buyer",
          street1: "22 Market St",
          city: "Chicago",
          state: "IL",
          postalCode: "60601",
          country: "US",
        },
        overrideReason: "Buyer confirmed apartment correction.",
        package: {
          lengthInches: 7,
          widthInches: 5,
          heightInches: 1,
          weightOunces: 4,
        },
      },
      context,
    );

    const attachedEvent = readAllEvents().find((event) => event.eventType === "fulfillment.shipment.label-attached");
    expect(attachedEvent?.payload).toMatchObject({
      addressOverrideAudit: {
        changedSide: "recipient",
        reason: "Buyer confirmed apartment correction.",
        actor: "usr_test",
        originalRecipientSnapshot: shippingDestinationSnapshot,
        submittedRecipientAddress: expect.objectContaining({
          line1: "22 Market St",
        }),
      },
    });
  });

  it("records EasyPost tracking webhooks and advances labeled shipments to delivered", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const postageWebhookGateway: PostageProviderWebhookGateway = {
      processPostageProviderWebhook: vi.fn(async () => ({
        providerEventId: "evt_tracker_1",
        providerName: "easypost",
        providerMode: "production" as const,
        eventKind: "tracking-status" as const,
        providerObjectReference: "trk_provider_1",
        providerShipmentId: "shp_provider_1",
        trackingIdentifier: "940000000000000000",
        status: "delivered",
        statusDetail: "arrived_at_destination",
        occurredAt: "2026-05-30T12:00:01.000Z",
        receivedAt: "2026-05-30T12:00:03.000Z",
        payload: { id: "evt_tracker_1" },
      })),
    };
    const db = {
      query: vi.fn(async (sql: string, values: readonly unknown[] = []) => {
        const receipt = webhookReceiptQueryResult(sql, values);
        if (receipt) return receipt;
        if (sql.includes("FROM fulfillment_shipment_pages")) {
          return {
            rows: [
              {
                shipment_id: "shp_1",
                tenant_id: "tnt_test",
                seller_account_id: "acc_seller",
                status: "label-attached",
                subject_kind: "shipment",
                subject_id: "shp_1",
                tracking_identifier: "940000000000000000",
                postage_provider_shipment_id: "shp_provider_1",
                postage_provider_label_id: "pl_1",
                refund_postage_provider_label_id: "pl_1",
              },
            ],
          };
        }
        return { rows: [], rowCount: 0 };
      }),
    };
    const services = createFulfillmentShipmentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      postageWebhookGateway,
    });
    const context = {
      tenantId: "tnt_test" as never,
      audit: {
        performedByUserId: "usr_test" as never,
        forAccountId: "acc_seller" as never,
      },
    };

    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "CreateShipment",
        shipmentId: "shp_1" as never,
        orderId: "ord_1" as never,
        buyerAccountId: "acc_buyer" as never,
        sellerAccountId: "acc_seller" as never,
        shippingOption: "standard",
        shippingDestinationSnapshot,
        shippingOriginSnapshot,
        shippingPlanSnapshot: parcelShippingPlan,
        lines: [
          {
            lineId: "spl_1" as never,
            orderLineId: "oli_1",
            catalogItemId: "cat_1",
            productId: "cat_1::",
            itemTitle: "Charizard",
            itemSubtitle: null,
            productSummary: null,
            quantity: 1,
          },
        ],
        createdAt: "2026-05-30T11:45:00.000Z",
      },
      context,
    });
    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "StartShipmentPacking",
        startedAt: "2026-05-30T11:48:00.000Z",
      },
      context,
    });
    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "ConfirmShipmentPackingLine",
        lineId: "spl_1" as never,
        confirmedAt: "2026-05-30T11:49:00.000Z",
      },
      context,
    });
    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "PrepareShipmentPackage",
        packageCount: 1,
        preparedAt: "2026-05-30T11:50:00.000Z",
      },
      context,
    });
    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "AttachShipmentLabel",
        shippingMethod: "standard",
        carrierName: "USPS",
        labelReference: "pl_1",
        labelDocumentUrl: "https://labels.easypost.test/pl_1.pdf",
        trackingIdentifier: "940000000000000000",
        postageProviderName: "easypost",
        postageProviderMode: "production",
        postageProviderShipmentId: "shp_provider_1",
        postageProviderLabelId: "pl_1",
        postageAmountCents: 499,
        postageCurrency: "USD",
        attachedAt: "2026-05-30T11:55:00.000Z",
      },
      context,
    });

    await expect(
      services.processPostageProviderWebhook(
        {
          rawBody: "{}",
          method: "POST",
          path: "/api/fulfillment/provider/postage/webhooks",
          headers: new Headers(),
        },
        context,
      ),
    ).resolves.toMatchObject({
      status: "recorded",
      providerEventId: "evt_tracker_1",
      shipmentId: "shp_1",
      processingResult: "delivered",
    });

    expect(readAllEvents().map((event) => event.eventType)).toEqual(
      expect.arrayContaining(["fulfillment.shipment.dispatched", "fulfillment.shipment.delivered"]),
    );
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO fulfillment_postage_provider_events"),
      expect.arrayContaining(["evt_tracker_1", "easypost", "production", "tracking-status", "delivered"]),
    );
  });

  it("applies refunded EasyPost refund webhooks to requested label voids", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const postageWebhookGateway: PostageProviderWebhookGateway = {
      processPostageProviderWebhook: vi.fn(async () => ({
        providerEventId: "evt_refund_1",
        providerName: "easypost",
        providerMode: "production" as const,
        eventKind: "refund-status" as const,
        providerObjectReference: "rfnd_provider_1",
        providerShipmentId: "shp_provider_1",
        trackingIdentifier: "940000000000000000",
        status: "refunded",
        occurredAt: "2026-05-30T12:00:02.000Z",
        receivedAt: "2026-05-30T12:00:04.000Z",
        payload: { id: "evt_refund_1" },
      })),
    };
    const db = {
      query: vi.fn(async (sql: string, values: readonly unknown[] = []) => {
        const receipt = webhookReceiptQueryResult(sql, values);
        if (receipt) return receipt;
        if (sql.includes("FROM fulfillment_shipment_pages")) {
          return {
            rows: [
              {
                shipment_id: "shp_1",
                tenant_id: "tnt_test",
                seller_account_id: "acc_seller",
                status: "awaiting-label",
                label_status: "void-requested",
                subject_kind: "shipment",
                subject_id: "shp_1",
                label_refund_status: "submitted",
                label_voided_at: "2026-05-30T11:58:00.000Z",
                tracking_identifier: "940000000000000000",
                postage_provider_shipment_id: "shp_provider_1",
                postage_provider_label_id: "pl_1",
                refund_postage_provider_label_id: "pl_1",
                matched_void_operation_key: "shipment:shp_1:void-label:2026-05-30T11:58:00.000Z",
                matched_void_operation_kind: "void-label",
                matched_void_operation_status: "provider-succeeded",
              },
            ],
          };
        }
        if (sql.includes("SET status = 'succeeded'")) {
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }),
    };
    const services = createFulfillmentShipmentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      postageWebhookGateway,
    });
    const context = {
      tenantId: "tnt_test" as never,
      audit: {
        performedByUserId: "usr_test" as never,
        forAccountId: "acc_seller" as never,
      },
    };
    await seedPackedShipmentAggregate(services, context);
    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "AttachShipmentLabel",
        shippingMethod: "standard",
        carrierName: "USPS",
        labelReference: "pl_1",
        labelDocumentUrl: "https://labels.easypost.test/pl_1.pdf",
        trackingIdentifier: "940000000000000000",
        postageProviderName: "easypost",
        postageProviderMode: "production",
        postageProviderShipmentId: "shp_provider_1",
        postageProviderLabelId: "pl_1",
        postageAmountCents: 499,
        postageCurrency: "USD",
        attachedAt: "2026-05-30T11:55:00.000Z",
      },
      context,
    });
    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "VoidShipmentLabel",
        postageProviderLabelId: "pl_1",
        refundStatus: "submitted",
        refundReference: "rfnd_provider_1",
        voidedAt: "2026-05-30T11:58:00.000Z",
      },
      context,
    });

    await expect(
      services.processPostageProviderWebhook(
        {
          rawBody: "{}",
          method: "POST",
          path: "/api/fulfillment/provider/postage/webhooks",
          headers: new Headers(),
        },
        context,
      ),
    ).resolves.toMatchObject({
      status: "recorded",
      providerEventId: "evt_refund_1",
      eventKind: "refund-status",
      shipmentId: "shp_1",
      processingResult: "refund-refunded",
    });

    const storedRefund = readAllEvents().find(
      (event) => event.eventType === "fulfillment.shipment.label-refund-status-recorded",
    );
    expect(toTransportEvent(storedRefund!)).toMatchObject({
      type: "fulfillment.shipment.label-refund-status-recorded",
      data: {
        shipmentId: "shp_1",
        postageProviderLabelId: "pl_1",
        refundStatus: "refunded",
        refundReference: "rfnd_provider_1",
        resolvedAt: "2026-05-30T12:00:02.000Z",
      },
    });
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO fulfillment_postage_provider_events"),
      expect.arrayContaining([
        "evt_refund_1",
        "easypost",
        "production",
        "refund-status",
        "rfnd_provider_1",
        "shp_1",
        "940000000000000000",
        "refunded",
        "refund-refunded",
      ]),
    );
  });

  it("records a current-label refund webhook without a void request and finalizes its receipt", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const postageWebhookGateway: PostageProviderWebhookGateway = {
      processPostageProviderWebhook: vi.fn(async () => ({
        providerEventId: "evt_refund_without_request_1",
        providerName: "easypost",
        providerMode: "production" as const,
        eventKind: "refund-status" as const,
        providerObjectReference: "rfnd_provider_1",
        providerShipmentId: "shp_provider_1",
        trackingIdentifier: "940000000000000000",
        status: "refunded",
        occurredAt: "2026-05-30T12:00:02.000Z",
        receivedAt: "2026-05-30T12:00:04.000Z",
        payload: { id: "evt_refund_without_request_1" },
      })),
    };
    const db = {
      query: vi.fn(async (sql: string, values: readonly unknown[] = []) => {
        const receipt = webhookReceiptQueryResult(sql, values);
        if (receipt) return receipt;
        if (sql.includes("FROM fulfillment_shipment_pages")) {
          return {
            rows: [
              {
                subject_kind: "shipment",
                subject_id: "shp_1",
                shipment_id: "shp_1",
                tenant_id: "tnt_test",
                seller_account_id: "acc_seller",
                status: "label-attached",
                label_status: "purchased",
                label_refund_status: null,
                label_voided_at: null,
                tracking_identifier: "940000000000000000",
                postage_provider_shipment_id: "shp_provider_1",
                postage_provider_label_id: "pl_1",
                refund_postage_provider_label_id: "pl_1",
                matched_void_operation_key: null,
                matched_void_operation_id: null,
              },
            ],
          };
        }
        return { rows: [], rowCount: 0 };
      }),
    };
    const services = createFulfillmentShipmentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      postageWebhookGateway,
    });
    const context = {
      tenantId: "tnt_test" as never,
      audit: {
        performedByUserId: "usr_test" as never,
        forAccountId: "acc_seller" as never,
      },
    };
    await seedPackedShipmentAggregate(services, context);
    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "AttachShipmentLabel",
        shippingMethod: "standard",
        carrierName: "USPS",
        labelReference: "pl_1",
        labelDocumentUrl: "https://labels.easypost.test/pl_1.pdf",
        trackingIdentifier: "940000000000000000",
        postageProviderName: "easypost",
        postageProviderMode: "production",
        postageProviderShipmentId: "shp_provider_1",
        postageProviderLabelId: "pl_1",
        postageAmountCents: 499,
        postageCurrency: "USD",
        attachedAt: "2026-05-30T11:55:00.000Z",
      },
      context,
    });
    const eventCountBeforeWebhook = readAllEvents().length;

    await expect(
      services.processPostageProviderWebhook(
        {
          rawBody: "{}",
          method: "POST",
          path: "/api/fulfillment/provider/postage/webhooks",
          headers: new Headers(),
        },
        context,
      ),
    ).resolves.toMatchObject({
      status: "recorded",
      providerEventId: "evt_refund_without_request_1",
      eventKind: "refund-status",
      shipmentId: "shp_1",
      processingResult: "recorded",
    });

    expect(readAllEvents()).toHaveLength(eventCountBeforeWebhook);
    const candidateCall = db.query.mock.calls.find(([sql]) => sql.includes("WITH candidate_subjects AS"));
    expect(candidateCall?.[0]).toEqual(expect.stringContaining("page.postage_provider_name = $4"));
    expect(candidateCall?.[0]).toEqual(expect.stringContaining("page.postage_provider_mode = $5"));
    expect(candidateCall?.[0]).toEqual(expect.stringContaining("operation.provider_name = $4"));
    expect(candidateCall?.[0]).toEqual(expect.stringContaining("operation.provider_mode = $5"));
    expect(candidateCall?.[1]).toEqual(["940000000000000000", "shp_provider_1", true, "easypost", "production"]);
    const finalizationCall = db.query.mock.calls.find(([sql]) =>
      sql.includes("SET subject_kind = EXCLUDED.subject_kind"),
    );
    expect(finalizationCall?.[1]).toEqual(
      expect.arrayContaining(["evt_refund_without_request_1", "shipment", "shp_1", "recorded"]),
    );
  });

  it("applies rejected refund webhooks to requested label voids", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const postageWebhookGateway: PostageProviderWebhookGateway = {
      processPostageProviderWebhook: vi.fn(async () => ({
        providerEventId: "evt_refund_rejected_1",
        providerName: "easypost",
        providerMode: "production" as const,
        eventKind: "refund-status" as const,
        providerObjectReference: "rfnd_provider_1",
        providerShipmentId: "shp_provider_1",
        trackingIdentifier: "940000000000000000",
        status: "rejected",
        occurredAt: "2026-05-30T12:00:02.000Z",
        receivedAt: "2026-05-30T12:00:04.000Z",
        payload: { id: "evt_refund_rejected_1" },
      })),
    };
    const db = {
      query: vi.fn(async (sql: string, values: readonly unknown[] = []) => {
        const receipt = webhookReceiptQueryResult(sql, values);
        if (receipt) return receipt;
        if (sql.includes("FROM fulfillment_shipment_pages")) {
          return {
            rows: [
              {
                shipment_id: "shp_1",
                tenant_id: "tnt_test",
                seller_account_id: "acc_seller",
                status: "awaiting-label",
                label_status: "void-requested",
                subject_kind: "shipment",
                subject_id: "shp_1",
                label_refund_status: "submitted",
                label_voided_at: "2026-05-30T11:58:00.000Z",
                tracking_identifier: "940000000000000000",
                postage_provider_shipment_id: "shp_provider_1",
                postage_provider_label_id: "pl_1",
                refund_postage_provider_label_id: "pl_1",
                matched_void_operation_key: "shipment:shp_1:void-label:2026-05-30T11:58:00.000Z",
                matched_void_operation_kind: "void-label",
                matched_void_operation_status: "provider-succeeded",
              },
            ],
          };
        }
        if (sql.includes("SET status = 'failed'")) {
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }),
    };
    const services = createFulfillmentShipmentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      postageWebhookGateway,
    });
    const context = {
      tenantId: "tnt_test" as never,
      audit: {
        performedByUserId: "usr_test" as never,
        forAccountId: "acc_seller" as never,
      },
    };
    await seedPackedShipmentAggregate(services, context);
    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "AttachShipmentLabel",
        shippingMethod: "standard",
        carrierName: "USPS",
        labelReference: "pl_1",
        labelDocumentUrl: "https://labels.easypost.test/pl_1.pdf",
        trackingIdentifier: "940000000000000000",
        postageProviderName: "easypost",
        postageProviderMode: "production",
        postageProviderShipmentId: "shp_provider_1",
        postageProviderLabelId: "pl_1",
        postageAmountCents: 499,
        postageCurrency: "USD",
        attachedAt: "2026-05-30T11:55:00.000Z",
      },
      context,
    });
    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "VoidShipmentLabel",
        postageProviderLabelId: "pl_1",
        refundStatus: "submitted",
        refundReference: "rfnd_provider_1",
        voidedAt: "2026-05-30T11:58:00.000Z",
      },
      context,
    });

    await expect(
      services.processPostageProviderWebhook(
        {
          rawBody: "{}",
          method: "POST",
          path: "/api/fulfillment/provider/postage/webhooks",
          headers: new Headers(),
        },
        context,
      ),
    ).resolves.toMatchObject({
      status: "recorded",
      providerEventId: "evt_refund_rejected_1",
      eventKind: "refund-status",
      shipmentId: "shp_1",
      processingResult: "refund-rejected",
    });

    const refundEvent = readAllEvents().find(
      (event) => event.eventType === "fulfillment.shipment.label-refund-status-recorded",
    );
    expect(refundEvent?.payload).toMatchObject({
      postageProviderLabelId: "pl_1",
      refundStatus: "rejected",
      refundReference: "rfnd_provider_1",
    });
  });

  it("surfaces rejected refund webhooks after a replacement label without mutating the new label", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const postageWebhookGateway: PostageProviderWebhookGateway = {
      processPostageProviderWebhook: vi.fn(async () => ({
        providerEventId: "evt_refund_after_rebuy_1",
        providerName: "easypost",
        providerMode: "production" as const,
        eventKind: "refund-status" as const,
        providerObjectReference: "rfnd_provider_1",
        providerShipmentId: "old_provider_shipment_1",
        trackingIdentifier: "940000000000000000",
        status: "rejected",
        occurredAt: "2026-05-30T12:10:00.000Z",
        receivedAt: "2026-05-30T12:10:04.000Z",
        payload: { id: "evt_refund_after_rebuy_1" },
      })),
    };
    const db = {
      query: vi.fn(async (sql: string, values: readonly unknown[] = []) => {
        const receipt = webhookReceiptQueryResult(sql, values);
        if (receipt) return receipt;
        if (sql.includes("FROM fulfillment_shipment_pages")) {
          return {
            rows: [
              {
                shipment_id: "shp_1",
                tenant_id: "tnt_test",
                seller_account_id: "acc_seller",
                status: "label-attached",
                label_status: "purchased",
                subject_kind: "shipment",
                subject_id: "shp_1",
                label_refund_status: null,
                label_voided_at: null,
                tracking_identifier: "940000000000000001",
                postage_provider_shipment_id: "new_provider_shipment_1",
                postage_provider_label_id: "new_pl_1",
                refund_postage_provider_label_id: "old_pl_1",
                matched_void_operation_key: "shipment:shp_1:void-label:2026-05-30T11:58:00.000Z",
                matched_void_operation_kind: "void-label",
                matched_void_operation_status: "provider-succeeded",
              },
            ],
          };
        }
        if (sql.includes("SET status = 'failed'")) {
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }),
    };
    const services = createFulfillmentShipmentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      postageWebhookGateway,
    });
    const context = {
      tenantId: "tnt_test" as never,
      audit: {
        performedByUserId: "usr_test" as never,
        forAccountId: "acc_seller" as never,
      },
    };
    await seedPackedShipmentAggregate(services, context);
    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "AttachShipmentLabel",
        shippingMethod: "standard",
        carrierName: "USPS",
        labelReference: "old_pl_1",
        trackingIdentifier: "940000000000000000",
        postageProviderShipmentId: "old_provider_shipment_1",
        postageProviderLabelId: "old_pl_1",
        postageAmountCents: 499,
        postageCurrency: "USD",
        attachedAt: "2026-05-30T11:55:00.000Z",
      },
      context,
    });
    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "VoidShipmentLabel",
        postageProviderLabelId: "old_pl_1",
        refundStatus: "submitted",
        refundReference: "rfnd_provider_1",
        voidedAt: "2026-05-30T11:58:00.000Z",
      },
      context,
    });
    await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "AttachShipmentLabel",
        shippingMethod: "standard",
        carrierName: "USPS",
        labelReference: "new_pl_1",
        trackingIdentifier: "940000000000000001",
        postageProviderShipmentId: "new_provider_shipment_1",
        postageProviderLabelId: "new_pl_1",
        postageAmountCents: 499,
        postageCurrency: "USD",
        attachedAt: "2026-05-30T12:05:00.000Z",
      },
      context,
    });
    const eventCountBeforeWebhook = readAllEvents().length;

    await expect(
      services.processPostageProviderWebhook(
        {
          rawBody: "{}",
          method: "POST",
          path: "/api/fulfillment/provider/postage/webhooks",
          headers: new Headers(),
        },
        context,
      ),
    ).resolves.toMatchObject({
      status: "recorded",
      providerEventId: "evt_refund_after_rebuy_1",
      eventKind: "refund-status",
      shipmentId: "shp_1",
      processingResult: "refund-rejected-after-rebuy",
    });

    expect(readAllEvents()).toHaveLength(eventCountBeforeWebhook + 1);
    const storedRefund = readAllEvents().at(-1)!;
    expect(toTransportEvent(storedRefund)).toMatchObject({
      type: "fulfillment.shipment.label-refund-status-recorded",
      data: {
        shipmentId: "shp_1",
        postageProviderLabelId: "old_pl_1",
        refundStatus: "rejected",
        refundReference: "rfnd_provider_1",
        resolvedAt: "2026-05-30T12:10:00.000Z",
      },
    });
    const replay = await services.commandHandler({
      streamId: "fulfillment.shipment-shp_1",
      command: {
        type: "RecordShipmentLabelRefundStatus",
        postageProviderLabelId: "old_pl_1",
        refundStatus: "rejected",
        refundReference: "rfnd_provider_1",
        resolvedAt: "2026-05-30T12:10:00.000Z",
      },
      context,
    });
    expect(replay.newEvents).toEqual([]);
    expect(replay.state).toMatchObject({
      postageProviderLabelId: "new_pl_1",
      trackingIdentifier: "940000000000000001",
      labelStatus: "purchased",
      status: "label-attached",
    });
  });

  it("blocks dispatch while a Stripe Radar review hold is open for the order", async () => {
    const { eventStore } = createInMemoryEventStore();
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM fulfillment_shipment_pages")) {
          return {
            rows: [
              createPackedShipmentRow({
                shipment_id: "shp_1",
                order_id: "ord_1",
                seller_account_id: "acc_seller",
                status: "label-attached",
                label_status: "purchased",
              }),
            ],
          };
        }
        if (sql.includes("FROM fulfillment_payment_fraud_review_holds")) {
          return { rows: [{ provider_review_id: "prv_123" }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }),
    };
    const services = createFulfillmentShipmentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
    });
    const context = {
      tenantId: "tnt_test" as never,
      audit: {
        performedByUserId: "usr_test" as never,
        forAccountId: "acc_seller" as never,
      },
    };

    await expect(
      services.dispatchShipment(
        {
          shipmentId: "shp_1" as never,
          sellerAccountId: "acc_seller" as never,
        },
        context,
      ),
    ).rejects.toThrow("Shipment dispatch is blocked while Stripe reviews the payment.");
    expect(db.query).toHaveBeenCalledWith(expect.stringContaining("fulfillment_payment_fraud_review_holds"), ["ord_1"]);
  });

  describe("a cancel or dispatch whose answer was lost", () => {
    const attempt = {
      shipmentId: "shp_race",
      sellerAccountId: "acc_seller",
      mutationAttemptId: "218f47d2-9d2a-4d68-8f33-6fb718c7829c",
    };
    const otherKey = "318f47d2-9d2a-4d68-8f33-6fb718c7829c";
    const onHold = "Shipment dispatch is blocked while Stripe reviews the payment.";

    async function cancellable() {
      const harness = await raceHarness("packing");
      await harness.cancel({ orderId: "ord_race", cancelledAt: "2026-08-02T12:00:00.000Z", reason: "buyer-cancelled" });
      return harness;
    }

    it("answers a repeated cancel with its first result and writes nothing", async () => {
      const harness = await cancellable();
      const first = await harness.services.cancelShipment(attempt, harness.context);
      const events = harness.readAllEvents();
      await expect(harness.services.cancelShipment(attempt, harness.context)).resolves.toEqual(first);
      expect(harness.readAllEvents()).toEqual(events);
      expect(events.filter((event) => event.eventType === "fulfillment.shipment.cancelled")).toHaveLength(1);
    });

    it("gives two cancels sent together the same result", async () => {
      const harness = await cancellable();
      const [first, second] = await Promise.all([
        harness.services.cancelShipment(attempt, harness.context),
        harness.services.cancelShipment(attempt, harness.context),
      ]);
      expect(second).toEqual(first);
      expect(
        harness.readAllEvents().filter((event) => event.eventType === "fulfillment.shipment.cancelled"),
      ).toHaveLength(1);
    });

    it("refuses another cancel of a cancelled shipment, and the same key for another request", async () => {
      const harness = await cancellable();
      await harness.services.cancelShipment(attempt, harness.context);
      const events = harness.readAllEvents();
      await expect(
        harness.services.cancelShipment({ ...attempt, mutationAttemptId: otherKey }, harness.context),
      ).rejects.toThrow("This shipment can't be cancelled because it's already cancelled.");
      await expect(harness.services.dispatchShipment(attempt, harness.context)).rejects.toThrow(
        FulfillmentMutationConflictError,
      );
      expect(harness.readAllEvents()).toEqual(events);
    });

    it("refuses a key another action used before it looks at the shipment", async () => {
      const harness = await raceHarness("label-attached");
      await harness.services.dispatchShipment(attempt, harness.context);
      await expect(harness.services.cancelShipment(attempt, harness.context)).rejects.toThrow(
        FulfillmentMutationConflictError,
      );
    });

    it("keeps no record of a refused cancel, so the same key works once the order is cancelled", async () => {
      const harness = await raceHarness("packing");
      const events = harness.readAllEvents();
      await expect(harness.services.cancelShipment(attempt, harness.context)).rejects.toThrow(
        "This shipment can't be cancelled because its order hasn't been cancelled.",
      );
      expect(harness.readAllEvents()).toEqual(events);
      await harness.cancel({ orderId: "ord_race", cancelledAt: "2026-08-02T12:00:00.000Z", reason: "buyer-cancelled" });
      await expect(harness.services.cancelShipment(attempt, harness.context)).resolves.toMatchObject({
        shipmentId: "shp_race",
      });
    });

    it("answers a repeated dispatch with its first result after a payment review opened", async () => {
      const harness = await raceHarness("label-attached");
      const first = await harness.services.dispatchShipment(attempt, harness.context);
      const events = harness.readAllEvents();
      harness.review.open = true;
      await expect(harness.services.dispatchShipment(attempt, harness.context)).resolves.toEqual(first);
      expect(harness.readAllEvents()).toEqual(events);
      await expect(
        harness.services.dispatchShipment({ ...attempt, mutationAttemptId: otherKey }, harness.context),
      ).rejects.toThrow(onHold);
    });

    it("refuses a first dispatch during a payment review and lets the same key through afterwards", async () => {
      const harness = await raceHarness("label-attached");
      const events = harness.readAllEvents();
      harness.review.open = true;
      await expect(harness.services.dispatchShipment(attempt, harness.context)).rejects.toThrow(onHold);
      expect(harness.readAllEvents()).toEqual(events);
      harness.review.open = false;
      await expect(harness.services.dispatchShipment(attempt, harness.context)).resolves.toMatchObject({
        shipmentId: "shp_race",
      });
    });
  });
});
