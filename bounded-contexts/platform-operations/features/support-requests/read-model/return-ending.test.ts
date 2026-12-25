import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { describe, expect, it } from "vitest";
import { createRemedyExecution } from "../domain/remedy";
import { getAccountSupportRequest, getSupportOperationsRequest, listBuyerSupportRequests } from "./queries";

const now = "2026-07-20T00:00:00.000Z";
const shipBy = "2026-07-15 00:00:00+00";

function caseDb(shipping: Record<string, unknown>, overrides: Record<string, unknown> = {}): PgQueryable {
  const row = {
    support_request_id: "sup_1",
    order_id: "ord_1",
    flow_type: "product-damaged",
    status: "closed",
    buyer_account_id: "acc_buyer",
    seller_account_id: "acc_seller",
    affected_line_items: [],
    pending_offer: null,
    evidence: [],
    responses: [],
    offers: [],
    resolution: {
      resolutionType: "return-for-refund",
      summary: "Return the item for a refund.",
      refundAmount: "25.00",
      resolvedByAccountId: "acc_operator",
      resolvedByRole: "support",
      resolvedAt: "2026-07-01T00:00:00.000Z",
      responsibility: "carrier",
      evidenceBasis: { type: "operator-finding", reference: "note" },
      responsibilityReasonCode: "product-damaged.carrier-damage",
    },
    return_refund_gate_status: "awaiting-return-delivery",
    remedy: null,
    remedy_approval: null,
    return_shipping: {
      return_shipment_id: "rsh_1",
      status: "expired",
      label_status: "voided",
      cost_payer: "seller",
      tracking_identifier: "940011",
      label_document_url: null,
      postage_amount_cents: 451,
      postage_currency: "USD",
      failure_reason: null,
      ship_by_deadline_at: shipBy,
      return_by_deadline_at: "2026-07-31 00:00:00+00",
      order_delivered_at: "2026-06-28 00:00:00+00",
      newer_request: null,
      ...shipping,
    },
    ...overrides,
  };
  return {
    async query<Row = Record<string, unknown>>(sql: string) {
      return { rows: [(sql.includes("COUNT(*)") ? { count: "1" } : row) as Row] };
    },
  };
}

const buyer = async (shipping: Record<string, unknown>, overrides?: Record<string, unknown>) =>
  (await getAccountSupportRequest(caseDb(shipping, overrides), "sup_1", "acc_buyer", now))!;

describe("a return that ended without the item coming back", () => {
  it.each([
    ["expired with a label", { status: "expired", label_status: "voided" }, "not-shipped"],
    ["expired before it had a label", { status: "expired", label_status: "pending" }, "no-label"],
    ["expired after its label failed", { status: "expired", label_status: "failed" }, "no-label"],
    ["failed label", { status: "requested", label_status: "failed" }, "label-failed"],
    ["cancelled", { status: "cancelled", label_status: "pending" }, "cancelled"],
  ])("tells the buyer, in the case and in the list, about a return that is: %s", async (_name, shipping, reason) => {
    const expected = {
      reason,
      shipByDeadlineAt: shipBy,
      nextStep: { kind: "report-again", flowType: "product-damaged", reportBy: "2026-07-28T00:00:00.000Z" },
    };
    expect((await buyer(shipping)).returnEnding).toEqual(expected);
    const list = await listBuyerSupportRequests(caseDb(shipping), { buyerAccountId: "acc_buyer", now });
    expect(list.items[0]?.returnEnding).toEqual(expected);
  });

  it.each([
    { status: "requested", label_status: "pending" },
    { status: "ready-to-ship", label_status: "ready" },
    { status: "in-transit", label_status: "ready" },
    { status: "delivered", label_status: "ready" },
  ])("leaves a return that is still open as it was: $status, $label_status", async (shipping) => {
    expect((await buyer(shipping)).returnEnding).toBeNull();
  });

  it("asks support once the time to report the problem again is over", async () => {
    const late = await buyer({ order_delivered_at: "2026-06-01 00:00:00+00" });
    expect(late.returnEnding?.nextStep).toEqual({ kind: "ask-support", flowType: "refund-status" });
  });

  it("never leaves the buyer waiting for a label or for support under an approved refund", async () => {
    const remedy = createRemedyExecution({
      factSchemaVersion: 1,
      supportRequestId: "sup_1",
      remedyId: "rmd_1",
      coverageId: null,
      remedy: { kind: "full-refund", amount: "25.00", currencyCode: "usd" },
      allocation: {
        sellerFundedAmount: "25.00",
        platformFundedAmount: "0.00",
        currencyCode: "usd",
        fundingKind: "seller-funded",
      },
      returnDirective: "return-to-seller",
      refundTrigger: "delivered",
      reasonCode: "customer-protection",
      idempotencyKey: "rmd_1:authorized",
      causationId: null,
      policyVersion: "v1",
      occurredAt: "2026-07-02T00:00:00.000Z",
    });
    const detail = await buyer({}, { status: "resolved", remedy });
    expect(detail.customerRemedyStatus).toMatchObject({ state: "return-ended", nextAction: null });
    expect(detail.returnEnding?.nextStep).toEqual({ kind: "ask-support", flowType: "refund-status" });
  });

  it("tells the seller why, and no next step", async () => {
    const detail = await getAccountSupportRequest(caseDb({}), "sup_1", "acc_seller", now);
    expect(detail?.returnEnding).toEqual({ reason: "not-shipped", shipByDeadlineAt: shipBy, nextStep: null });
  });

  it("keeps what the reads decide with away from both sides", async () => {
    const newer = { support_request_id: "sup_2", display_reference: "SUP-2" };
    for (const account of ["acc_buyer", "acc_seller"]) {
      const detail = await getAccountSupportRequest(caseDb({ newer_request: newer }), "sup_1", account, now);
      expect(detail?.return_shipping).not.toHaveProperty("order_delivered_at");
      expect(detail?.return_shipping).not.toHaveProperty("newer_request");
    }
    expect((await buyer({ newer_request: newer })).returnEnding?.nextStep).toEqual({
      kind: "newer-request",
      supportRequestId: "sup_2",
      displayReference: "SUP-2",
    });
  });

  it("gives support the same reason, what the buyer reads, and what support can do", async () => {
    const support = (await getSupportOperationsRequest(caseDb({}, { status: "resolved" }), "sup_1", now))!;
    expect(support.returnEnding).toEqual({
      reason: "not-shipped",
      shipByDeadlineAt: shipBy,
      nextStep: { kind: "ask-support", flowType: "refund-status" },
      supportAction: "propose-refund",
    });
    const closed = (await getSupportOperationsRequest(caseDb({}), "sup_1", now))!;
    expect(closed.returnEnding).toMatchObject({ supportAction: "none", nextStep: { kind: "report-again" } });
    const open = caseDb({ status: "requested", label_status: "pending" });
    expect((await getSupportOperationsRequest(open, "sup_1", now))?.returnEnding).toBeNull();
  });
});
