import { accounts, id } from "./callers";
import { ago, day, hour } from "./times";

type Row = Readonly<Record<string, unknown>>;

/** What people wrote of a case, which no log may hold. */
export const caseWords = "Carte abîmée 🐉 'corner' \\ \"back\"";
export const caseId = (n: number) => id("sup", n);
const { owner, stranger, platform } = accounts;
const at = (before: number) => ago(before).replace("456Z", "Z");

/** The same numbers in every run. */
function picker(seed: number) {
  let state = seed;
  const next = (below: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fff_ffff;
    return Math.floor((state / 0x8000_0000) * below);
  };
  return <One>(those: readonly One[]) => those[next(those.length)]!;
}

export const flows = [
  "product-not-received",
  "product-not-as-described",
  "product-damaged",
  "wrong-product-received",
  "missing-products",
  "authenticity-concern",
  "return-request",
  "buyer-cancel-request",
  "seller-cannot-fulfill",
  "refund-status",
  "shipping-label-or-tracking",
  "payment-problem",
] as const;
const statuses = [
  "open",
  "waiting-on-buyer",
  "waiting-on-seller",
  "ready-for-support",
  "resolved",
  "closed",
  "closed",
  "cancelled",
] as const;
const roles = ["buyer", "seller", "support"] as const;
const accountOf = { buyer: owner, seller: stranger, support: platform } as const;

const terms = (kind: string, fundingKind: string, more: Row = {}): Row => ({
  remedyId: id("rem", 1),
  remedy: { kind, amount: "12.50", currencyCode: "USD" },
  allocation: { sellerFundedAmount: "10.00", platformFundedAmount: "2.50", currencyCode: "USD", fundingKind },
  returnDirective: "return-to-seller",
  refundTrigger: "return-delivered",
  ...more,
});
const effect = (name: string, status: string): Row => ({
  effect: name,
  required: true,
  status,
  facts: [],
  waiver: null,
});
const labels = effect("return-label-available", "satisfied");
const carried = effect("carrier-accepted", "satisfied");
const remedies: readonly (Row | null)[] = [
  null,
  null,
  null,
  null,
  ...[
    [{ status: "completed", completedAt: at(day), refundReleasedAt: at(2 * day) }, []],
    [{}, []],
    [{ returnDirective: "no-return", refundTrigger: "immediate" }, []],
    [{ refundReleasedAt: at(day) }, [effect("refund-completion", "pending")]],
    [{}, [labels, effect("carrier-accepted", "pending")]],
    [{}, [labels, carried, effect("return-delivered", "pending")]],
    [{}, [labels, carried, effect("return-delivered", "satisfied"), effect("facility-intake", "pending")]],
    [{}, [labels, carried, effect("return-delivered", "waived"), effect("facility-intake", "satisfied")]],
    [{}, [effect("refund-completion", "satisfied"), effect("settlement-reconciliation", "pending")]],
    [{ status: "action-required" }, [effect("refund-completion", "failed-retryable")]],
    [{ status: "action-required" }, [labels, effect("carrier-accepted", "failed-terminal")]],
    [{ status: "action-required" }, [effect("settlement-reconciliation", "failed-terminal"), labels]],
    [{ status: "action-required" }, [effect("coverage-reservation", "failed-retryable")]],
    [{}, [labels, effect("operator-release", "pending")]],
  ].map(([change, effects], n) => ({
    ...terms(n % 3 ? "partial-refund" : "full-refund", ["seller-funded", "platform-funded", "split"][n % 3]!),
    coverageId: n % 3 ? id("cov", n) : null,
    status: "in-progress",
    refundReleasedAt: null,
    completedAt: null,
    refundId: null,
    ...change,
    effects,
  })),
];
const approval = (status: string, reservationStatus: string, reservationExpiresAt: string | null): Row => ({
  terms: terms("full-refund", reservationStatus === "not-required" ? "seller-funded" : "split"),
  proposedByAccountId: platform,
  proposalRationale: caseWords,
  status,
  reservationStatus,
  reservationReasonCode: null,
  reservationExpiresAt,
  approvals: [],
  auditTrail: [],
});
const approvals: readonly (Row | null)[] = [
  null,
  null,
  null,
  null,
  approval("reservation-pending", "pending", at(-day)),
  approval("reservation-rejected", "rejected", at(-day)),
  approval("approval-pending", "not-required", null),
  approval("approval-pending", "reserved", at(-day)),
  approval("approval-pending", "reserved", at(hour)),
  approval("approved", "reserved", at(day)),
  approval("approved", "reserved", null),
  approval("authorized", "reserved", at(day)),
  approval("correction-requested", "reserved", at(hour)),
  approval("correction-requested", "rejected", at(day)),
];
const resolution = (resolutionType: string, refundAmount: string | null, role: string | null, more: Row = {}): Row => ({
  resolutionType,
  refundAmount,
  summary: caseWords,
  resolvedAt: at(day),
  resolvedByRole: role,
  resolvedByAccountId: role && accountOf[role as keyof typeof accountOf],
  ...more,
});
const finding = (flow: string, suffix: string, responsibility: string, type: string): Row => ({
  responsibility,
  evidenceBasis: { type, reference: "support-policy.parity.v1", more: caseWords },
  responsibilityReasonCode: `${flow}.${suffix}`,
});
const resolutions = (flow: string): readonly (Row | null)[] => [
  null,
  null,
  resolution("return-for-refund", null, "seller"),
  resolution("return-for-refund", "12.50", null, { responsibility: "seller" }),
  resolution(
    "full-refund",
    "12.50",
    "support",
    finding(flow, "conflicting-evidence", "undetermined", "operator-finding"),
  ),
  resolution(
    "return-for-refund",
    "",
    "buyer",
    finding(flow, "accepted-resolution-without-cause-finding", "undetermined", "party-accepted-resolution"),
  ),
  resolution(
    "no-action",
    null,
    null,
    finding(flow, "seller-response-deadline-expired", "undetermined", "insufficient-evidence"),
  ),
];

const offer = (role: (typeof roles)[number], status: string, more: Row = {}): Row => ({
  offerId: id("sof", 1),
  responseId: id("srp", 1),
  offeredByAccountId: accountOf[role],
  offeredByRole: role,
  pendingWithRole: role === "seller" ? "buyer" : "seller",
  responseType: "offer-partial-refund",
  resolutionType: "partial-refund",
  refundAmount: "5.00",
  summary: caseWords,
  offeredAt: at(2 * day),
  status,
  decidedByAccountId: status === "pending" ? null : accountOf[role === "seller" ? "buyer" : "support"],
  decidedByRole: status === "pending" ? null : role === "seller" ? "buyer" : "support",
  decidedAt: status === "pending" ? null : at(day),
  decisionSummary: null,
  ...more,
});
const response = (role: (typeof roles)[number], responseType: string): Row => ({
  responseId: id("srp", 1),
  responseType,
  submittedByAccountId: accountOf[role],
  submittedByRole: role,
  summary: caseWords,
  submittedAt: at(2 * day),
  offerId: null,
});
const evidence = (role: (typeof roles)[number], evidenceType: string): Row => ({
  evidenceId: id("sev", 1),
  submittedByAccountId: accountOf[role],
  submittedByRole: role,
  evidenceType,
  summary: caseWords,
  occurredAt: null,
  submittedAt: at(3 * day),
  attachments: ["support-evidence/1", "support-evidence/2"],
});
const needed = (key: string, ownerRole: string, required: boolean, satisfiedAt: string | null): Row => ({
  key,
  label: `Label of ${key}`,
  ownerRole,
  evidenceTypes: ["photo"],
  required,
  satisfiedAt,
});
const checklists: readonly (readonly Row[])[] = [
  [],
  [needed("buyer-attestation", "buyer", true, at(day)), needed("photo", "buyer", true, null)],
  [needed("buyer-attestation", "buyer", true, at(day)), needed("seller-response", "seller", false, null)],
  [needed("delivery-evidence", "seller", true, null), needed("more", "seller", true, null)],
  [needed("reference", "support", true, null), needed("seller-first", "seller", true, null)],
  [needed("reference", "support", true, null)],
];

/** A case of the buyer `owner` with the seller `stranger`, which nobody has to look at yet. */
const request = (n: number, change: Row = {}): Row => ({
  support_request_id: caseId(n),
  display_reference: `SUP-${String(n).padStart(8, "0")}`,
  order_id: id("ord", 1_000 + n),
  buyer_account_id: owner,
  seller_account_id: stranger,
  flow_type: "product-damaged",
  status: "waiting-on-seller",
  priority: "normal",
  opened_by_account_id: owner,
  opened_by_role: "buyer",
  opened_at: ago(4 * day),
  updated_at: ago(n * hour),
  seller_response_due_at: ago(-day),
  order_return_context: [{ lineId: "line_1", itemTitle: caseWords, quantity: 2, gradedCard: null }],
  affected_line_items: '[{"lineId": "line_1", "amount": "12.50", "quantity": 1.0, "10": 1, "9": 1e2}]',
  ...change,
});

/** Placed one by one, for the order and the filters of the queue. */
const due = "2026-12-01T10:00:00";
export const placed = {
  quiet: caseId(1),
  late: caseId(2),
  ready: caseId(3),
  urgent: caseId(4),
  disputed: caseId(5),
  repair: caseId(6),
  escalated: caseId(7),
  bySupport: caseId(8),
  challenged: caseId(9),
  declined: caseId(10),
  both: caseId(11),
} as const;
export const alikeCases = ["sup_b", "sup_B", "sup_a", "sup_ä"] as const;
const placedRows: readonly Row[] = [
  request(1),
  request(2, { seller_response_due_at: due + ".5Z", support_review_due_at: due + ".05Z" }),
  request(3, { status: "ready-for-support", seller_response_due_at: null, display_reference: "SUP_%\\50" }),
  request(4, { status: "open", priority: "urgent", seller_condition_attestation_due_at: ago(-2 * day) }),
  request(5, { status: "resolved", return_refund_gate_status: "return-condition-disputed", updated_at: ago(0) }),
  request(6, { status: "closed", case_presentation: "action-required", closed_at: ago(hour) }),
  request(7, { status: "ready-for-support", escalated_by_role: "buyer", escalation_reason: caseWords }),
  request(8, { status: "ready-for-support", escalated_by_role: "support", escalation_reason: caseWords }),
  request(9, { status: "ready-for-support", responses: [response("seller", "challenge-with-evidence")] }),
  request(10, {
    status: "waiting-on-buyer",
    support_review_due_at: ago(hour),
    offers: [offer("seller", "pending"), offer("seller", "declined")],
  }),
  // One account on both sides, which nobody can open.
  request(11, { seller_account_id: owner, priority: "urgent" }),
  ...alikeCases.map((one, n) =>
    request(20 + n, {
      support_request_id: one,
      display_reference: `ALIKE-${n}`,
      // Within one millisecond of each other, and stored to the microsecond.
      seller_response_due_at: `${due}.000${4 - n}Z`,
      support_review_due_at: `${due}.000${n + 1}Z`,
      updated_at: due + "Z",
    }),
  ),
];

/** Those the owner bought are the first half of them. */
export const drawn = 480;
export const drawnId = (n: number) => caseId(1_000 + n);
const pick = picker(20_261_228);
const drawnRows: readonly Row[] = Array.from({ length: drawn }, (_, n) => {
  const [buyer, seller] = n < drawn / 2 ? [owner, stranger] : [stranger, owner];
  const flow = pick(flows);
  const openedBy = pick(["buyer", "buyer", "buyer", "seller", "support"] as const);
  const escalatedBy = pick([null, null, ...roles]);
  const accountOfRole = { buyer, seller, support: platform };
  const status = pick(statuses);
  const pending = pick([
    null,
    null,
    offer("seller", "pending"),
    offer("support", "pending"),
    offer("buyer", "pending"),
  ]);
  const time = (...those: readonly number[]) => pick([null, ...those.map((one) => ago(one))]);
  return request(1_000 + n, {
    order_id: id("ord", 2_000 + pick(Array.from({ length: 160 }, (_, one) => one)) + (n < drawn / 2 ? 0 : 200)),
    buyer_account_id: buyer,
    seller_account_id: seller,
    flow_type: flow,
    status,
    priority: pick(["normal", "normal", "urgent"]),
    opened_by_role: openedBy,
    opened_by_account_id: accountOfRole[openedBy],
    opened_at: ago(pick([3, 5, 8, 13, 21, 34]) * day + pick([0, 1, 2, 3, 4, 5]) * hour),
    updated_at: ago(pick(Array.from({ length: 90 }, (_, one) => one)) * hour),
    seller_response_due_at: time(-3 * day, 2 * day, 3 * day),
    support_review_due_at: time(-2 * day, day, 3 * day),
    seller_condition_attestation_due_at: time(-day, day),
    return_investigation: pick([null, null, { reason: "seller-condition-discrepancy", convertedAt: at(day) }]),
    checklist: pick(checklists),
    evidence: pick([
      [],
      [evidence("buyer", "photo"), evidence("support", "support-note"), evidence("support", "carrier-claim")],
      [evidence("seller", "support-note"), evidence("support", "support-note")],
    ]),
    responses: pick([
      [],
      [response("seller", "provide-tracking"), response("support", "request-support-review")],
      [response("seller", "challenge-with-evidence")],
    ]),
    offers: pick([[], [offer("seller", "accepted")], [offer("seller", "declined"), offer("support", "accepted")]]),
    pending_offer: pending,
    resolution: pick(resolutions(flow)),
    closed_at: time(day),
    cancellation_reason: status === "cancelled" ? caseWords : null,
    escalated_at: escalatedBy && ago(2 * day),
    escalated_by_role: escalatedBy,
    escalated_by_account_id: escalatedBy && accountOfRole[escalatedBy],
    escalation_reason: escalatedBy && caseWords,
    return_refund_gate_status: pick([
      null,
      "awaiting-return-delivery",
      "awaiting-return-delivery",
      "awaiting-return-delivery",
      "awaiting-return-inspection",
      "return-condition-disputed",
      "return-refund-released",
      "return-refund-declined",
    ]),
    return_delivered_at: time(day),
    return_refund_release_due_at: time(-day, day),
    return_condition_disputed_at: time(hour),
    remedy: pick(remedies),
    remedy_approval: pick(approvals),
    case_presentation: pick([
      "decision-pending",
      "decision-pending",
      "decision-made",
      "remedy-in-progress",
      "action-required",
      "remedy-completed",
    ]),
    closure_eligible: pick([true, false]),
    closure_blocking_reasons: pick([[], ["return-delivered:pending"]]),
    next_remedy_action: pick([null, "wait:return-delivered"]),
    remedy_repair_guidance: pick([[], [caseWords]]),
  });
});

/** Returns that ended without the item, of cases that were closed without a refund. */
const endedRows = [
  ["cancelled", "ready"],
  ["expired", "voided"],
  ["expired", "pending"],
  ["requested", "failed"],
  ["requested", "voided"],
  ["ready-to-ship", "voided"],
].flatMap(([status, label_status], one) =>
  [null, ago(5 * day), ago(30 * day - hour), ago(30 * day + hour)].flatMap((delivered_at, two) =>
    // A problem of an item, one that has no end, and one no buyer reports.
    ["product-damaged", "refund-status", "shipping-label-or-tracking"].map((flow_type, three) => {
      const n = 500 + 12 * one + 3 * two + three;
      return {
        request: request(n, {
          flow_type,
          status: "closed",
          closed_at: ago(hour),
          return_refund_gate_status: "awaiting-return-delivery",
          updated_at: ago(day),
        }),
        shipped: { shipment_id: id("shp", 100_000 + n), order_id: id("ord", 1_000 + n), delivered_at },
        returned: { status, label_status, ship_by_deadline_at: ago((n % 2 ? 1 : -1) * day) },
      };
    }),
  ),
);
export const ended = endedRows.length;
export const caseRows: readonly Row[] = [...placedRows, ...endedRows.map(({ request: one }) => one), ...drawnRows];
/** How many of them the owner bought and sold, and how many the stranger did. */
export const held = {
  owner: { purchases: placedRows.length + ended + drawn / 2, sales: 1 + drawn / 2 },
  stranger: { purchases: drawn / 2, sales: placedRows.length - 1 + ended + drawn / 2 },
} as const;

const drawnReturns: readonly Row[] = drawnRows
  .filter(() => pick([true, true, true, false]))
  .map(({ support_request_id }) => ({
    support_request_id,
    status: pick([
      "requested",
      "requested",
      "ready-to-ship",
      "in-transit",
      "delivered",
      "expired",
      "expired",
      "cancelled",
    ]),
    label_status: pick(["pending", "ready", "failed", "voided", "voided", "not-required"]),
    cost_payer: pick(["buyer", "seller"]),
    tracking_identifier: pick([null, "1Z999"]),
    label_document_url: pick([null, "https://labels.example.test/label.pdf"]),
    postage_amount_cents: pick([null, 425]),
    postage_currency: "USD",
    failure_reason: pick([
      null,
      null,
      "carrier-refused",
      "label-purchase-unconfirmed",
      "unused-label-refund-refused",
      "unused-label-account-changed",
    ]),
    ship_by_deadline_at: ago(pick([-2, 3]) * day),
  }));
export const returnRows: readonly Row[] = [
  ...drawnReturns,
  ...endedRows.map(({ request: one, returned }) => ({
    support_request_id: one.support_request_id,
    cost_payer: "seller",
    ...returned,
  })),
].map((one, n) => ({
  ...one,
  return_shipment_id: id("rsh", n + 1),
  return_by_deadline_at: ago(-9 * day),
  updated_at: ago(day),
}));

/** No, one or two shipments of each order, delivered on both sides of the time a buyer has to report a problem. */
const drawnShipments: readonly Row[] = [...new Set(drawnRows.map(({ order_id }) => order_id))].flatMap((order, n) =>
  Array.from({ length: pick([0, 1, 1, 2]) }, (_, one) => ({
    shipment_id: id("shp", 10 * n + one + 1),
    order_id: order,
    delivered_at: pick([null, ago(5 * day), ago(30 * day - hour), ago(30 * day + hour), "2026-12-05T00:00:00Z"]),
  })),
);
export const shipmentRows: readonly Row[] = [...drawnShipments, ...endedRows.map(({ shipped }) => shipped)].map(
  (one) => ({
    ...one,
    buyer_account_id: owner,
    seller_account_id: stranger,
    status: "delivered",
    created_at: ago(40 * day),
    updated_at: ago(day),
  }),
);

/** What became of the payments of some of the orders: disputes that hold the seller's time, and some that never did. */
const drawnOrders = [...new Set(drawnRows.map(({ order_id }) => order_id as string))].sort();
export const disputeRows: readonly Row[] = drawnOrders.flatMap((order, n) => {
  const dispute = (one: number, state: string, since: number | null, until: number | null): Row => ({
    order_id: order,
    provider_dispute_id: `dp_${n}_${one}`,
    state,
    disputed_at: since === null ? null : ago(since),
    reported_at: ago(hour),
    ended_at: until === null ? null : ago(until),
  });
  const all: readonly (readonly Row[])[] = [
    [],
    [dispute(1, "open", 2 * day, null)],
    [dispute(1, "lost", 6 * day, 4 * day)],
    [dispute(1, "won", 40 * day, day)],
    [dispute(1, "inquiry", null, null)],
    // Two that overlap count their time once, and one that ended before it began not at all.
    [dispute(1, "won", 4 * day, 2 * day), dispute(2, "won", 3 * day, day), dispute(3, "won", day, 2 * day)],
  ];
  return all[n % all.length]!;
});
/** The orders of those, of which some were cancelled. */
export const orderRows: readonly Row[] = drawnOrders
  .filter((_, n) => n % 5 !== 0)
  .map((order, n) => ({
    order_id: order,
    buyer_account_id: owner,
    seller_account_id: stranger,
    status: n % 4 ? "ready-for-fulfillment" : "cancelled",
    created_at: ago(40 * day),
    updated_at: ago(day),
    cancelled_at: n % 4 ? null : ago(day + hour),
  }));
