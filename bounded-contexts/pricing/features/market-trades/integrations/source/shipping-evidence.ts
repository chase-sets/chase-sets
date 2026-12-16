import { createHash } from "node:crypto";
import type { ChaseSetsEventPayloads } from "@chase-sets/event-core/public-event-payloads";
import { defineProjectorHandlers } from "@chase-sets/event-core/projector";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { tryMoneyToCents } from "@chase-sets/primitives/money";
import type { OrderFact, ShipmentFact } from "../../domain/net-shipping";

type Inputs = Pick<
  ChaseSetsEventPayloads,
  | "ordering.order.created"
  | "ordering.order.cancelled"
  | "payments.payment-captured"
  | "payments.payment-refunded"
  | "fulfillment.shipment.created"
  | "fulfillment.shipment.package-prepared"
  | "fulfillment.shipment.label-attached"
  | "fulfillment.shipment.label-refund-status-recorded"
  | "fulfillment.shipment.cancelled"
> & {
  "payments.payment-disputed": Readonly<{ orderIds: readonly string[] }>;
  "fulfillment.shipment.label-voided": Readonly<{ shipmentId: string }>;
};
const cents = (value?: string) => Number(tryMoneyToCents(value ?? "") ?? -1n);
const labelKey = (id: string) => createHash("sha256").update(id).digest("hex");

// Independent source checkpoints can arrive in any order. Keep only the
// membership and money needed for the join, never an event envelope.
export function shippingEvidenceHandlers(db: PgQueryable) {
  async function record(
    event: { id: string; timing: { recordedAt: string } },
    subject: string,
    fact: OrderFact | ShipmentFact,
  ) {
    await db.query(
      `INSERT INTO pricing_shipping_evidence (subject_id, event_id, fact, recorded_at)
       VALUES ($1,$2,$3::jsonb, $4) ON CONFLICT (subject_id,event_id) DO NOTHING`,
      [subject, event.id, JSON.stringify(fact), event.timing.recordedAt],
    );
  }
  return defineProjectorHandlers<Inputs>({
    "ordering.order.created": async (event) => {
      const { data } = event;
      if (!data.sellerAccountId || !data.lines?.length) return;
      await record(event, data.orderId, {
        kind: "order",
        seller: data.sellerAccountId,
        subtotal: cents(data.itemSubtotalAmount),
        buyerShipping: cents(data.shippingChargeAmount),
        lines: data.lines.length,
      });
    },
    "ordering.order.cancelled": async (event) => record(event, event.data.orderId, { kind: "excluded" }),
    "payments.payment-captured": async (event) => {
      const { data } = event;
      for (const orderId of new Set(data.orderIds)) {
        const payouts = data.sellerPayouts?.filter((p) => p.orderId === orderId);
        const payout = payouts?.[0];
        if (data.processorName !== "stripe" || !payout || payouts?.length !== 1) continue;
        await record(event, orderId, {
          kind: "payout",
          seller: payout.sellerAccountId,
          currency: data.currencyCode.toUpperCase(),
          shipping: cents(payout.sellerShippingPayoutAmount),
        });
      }
    },
    "payments.payment-refunded": async (event) => {
      const { data } = event;
      for (const orderId of data.orderIds) await record(event, orderId, { kind: "excluded" });
    },
    "payments.payment-disputed": async (event) => {
      for (const orderId of event.data.orderIds) await record(event, orderId, { kind: "excluded" });
    },
    "fulfillment.shipment.created": async (event) => {
      const { data } = event;
      const plan = data.shippingPlanSnapshot;
      await record(event, data.orderId, {
        kind: "package",
        seller: data.sellerAccountId,
        shipmentId: data.shipmentId,
        packageId: plan?.packageCount === 1 && plan.packages.length === 1 ? plan.packages[0]!.packageId : null,
        members: data.lines.map((line) => ({ lineId: line.orderLineId, quantity: line.quantity })),
      });
    },
    "fulfillment.shipment.package-prepared": async (event) =>
      record(event, event.data.shipmentId, {
        kind: "count",
        shipmentId: event.data.shipmentId,
        count: event.data.packageCount,
      }),
    "fulfillment.shipment.cancelled": async (event) =>
      record(event, event.data.shipmentId, { kind: "excluded", shipmentId: event.data.shipmentId }),
    "fulfillment.shipment.label-voided": async (event) =>
      record(event, event.data.shipmentId, {
        kind: "void",
        shipmentId: event.data.shipmentId,
        version: event.streamVersion,
      }),
    "fulfillment.shipment.label-attached": async (event) => {
      const { data } = event;
      const shipmentId = data.shipmentId;
      const label = data.postageProviderLabelId?.trim();
      if (!label || data.postageProviderMode !== "production" || !data.postageAmountCents || !data.postageCurrency)
        return record(event, shipmentId, { kind: "excluded", shipmentId });
      await record(event, shipmentId, {
        kind: "label",
        version: event.streamVersion,
        shipmentId,
        label: labelKey(label),
        cents: data.postageAmountCents,
        currency: data.postageCurrency.toUpperCase(),
      });
    },
    "fulfillment.shipment.label-refund-status-recorded": async (event) => {
      const { data } = event;
      const shipmentId = data.shipmentId;
      const label = data.postageProviderLabelId?.trim();
      if (!label || !["refunded", "rejected"].includes(data.refundStatus))
        return record(event, shipmentId, { kind: "excluded", shipmentId });
      await record(event, shipmentId, {
        kind: "refund",
        shipmentId,
        label: labelKey(label),
        refunded: data.refundStatus === "refunded",
      });
    },
  });
}
