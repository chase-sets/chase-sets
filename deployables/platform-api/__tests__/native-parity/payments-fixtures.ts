import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { Fixture } from "./bench";
import { accounts, id, insert, seedCallers } from "./callers";
import type { ContextUrls } from "./databases";
import { noteEvents } from "./freshness";
import { composeTypeScriptApi } from "./hosts";
import { guest, photographed } from "./ordering-fixtures";
import { ago, day, hour, minute } from "./times";

type Row = Readonly<Record<string, unknown>>;

const words = "Glurak: “Rúnir” 🐉 <b>&amp;</b> \\ \"\t'";
/** What only the buyer may see. No log holds it. */
const ownWords = "parity-own-words";
const clientSecret = "pi_parity_secret_parity";

/** How many events each context has that Payments follows. */
export const noted = { ordering: 4, fulfillment: 3, settlement: 1, "platform-operations": 2, payments: 5 } as const;

export const payment = (n: number) => id("pay", n);
export const session = (n: number) => id("cks", n);
export const orderId = (n: number) => id("ord", n);
const intent = (n: number) => `pi_parity_${n}`;

/** Payments the projection has, by what is special about each. All but the last two are the owner's. */
export const pages = {
  open: 1,
  captured: 2,
  failed: 3,
  cancelled: 4,
  refunded: 5,
  disputed: 6,
  redirected: 7,
  odd: 8,
  waiting: 9,
  blank: 10,
  ofGuest: 11,
  ofStranger: 12,
} as const;
/** Payments that only their own events tell of. */
export const streams = {
  begun: 21,
  attached: 22,
  rejected: 23,
  rejectedWithIntent: 24,
  captured: 25,
  refundedInParts: 26,
  refunded: 27,
  disputed: 28,
  failed: 29,
  cancelled: 30,
  seen: 31,
  ofGuest: 32,
  ofStranger: 33,
  won: 34,
  lost: 35,
} as const;
/** Histories that no payment has. */
export const broken = { rootTwice: 41, noRoot: 42, attachedTwice: 43, unknownEvent: 44, oddAmount: 45 } as const;

const page = (n: number, change: Row = {}) => ({
  payment_id: payment(n),
  buyer_account_id: accounts.owner,
  order_ids: [orderId(n), orderId(n + 1)],
  order_refund_caps: [{ orderId: orderId(n), amount: "10.00" }],
  amount: "15.5",
  processor_amount: "15.5",
  marketplace_sales_fee_amount: "1.25",
  marketplace_checkout_fee_amount: "0.75",
  marketplace_checkout_fee_policy_version: "marketplace-checkout-fee-v1",
  marketplace_checkout_fee_quote_fingerprint: "ab".repeat(32),
  payment_method_category: "card",
  seller_net_amount: "13.5",
  seller_payout_amount: "13.5",
  seller_payouts: [{ orderId: orderId(n), sellerAccountId: accounts.stranger, amount: "13.50" }],
  currency_code: "usd",
  processor_name: "stripe",
  processor_payment_reference: intent(n),
  processor_client_secret: clientSecret,
  processor_redirect_url: "https://pay.example.test/3ds",
  processor_status: "requires_action",
  three_d_secure_request: "any",
  liability_shift_status: "shifted",
  source_context: "checkout",
  source_reference_id: session(n),
  status: "pending-confirmation",
  created_at: ago((20 + n) * day),
  updated_at: ago(n * hour),
  ...change,
});
const pageRows: readonly Row[] = [
  page(pages.open),
  page(pages.captured, { status: "captured", captured_at: ago(2 * day), saved_checkout_instrument_id: id("sci", 1) }),
  page(pages.failed, {
    status: "failed",
    failure_code: "card_declined",
    failure_message: words,
    failed_at: ago(day),
    processor_payment_reference: null,
    processor_payment_kind: null,
  }),
  page(pages.cancelled, { status: "cancelled", cancelled_at: ago(day) }),
  page(pages.refunded, {
    status: "partially-refunded",
    captured_at: ago(3 * day),
    refunded_at: ago(day),
    refunded_amount: "3.5",
    order_refunded_amounts: [{ orderId: orderId(5), amount: "3.50" }],
  }),
  page(pages.disputed, { status: "disputed", captured_at: ago(3 * day), disputed_at: ago(day) }),
  page(pages.redirected, { processor_client_secret: null }),
  page(pages.odd, {
    order_ids: '["one", 2, null, ["three"]]',
    order_refund_caps:
      '[{"orderId":"one","amount":"1.00","more":1.0},{"orderId":"two","amount":2},{"amount":"1.00"},null,"x"]',
    order_refunded_amounts: "{}",
    amount: "9999999999.99",
    balance_credit_amount: "-0.5",
    source_context: "agent",
    processor_client_secret: "",
    currency_code: "USD",
    // A time before 1970, whose milliseconds are rounded down.
    created_at: "1969-12-31T23:59:59.999900Z",
  }),
  page(pages.waiting, {
    status: "provider-pending",
    processor_status: "provider-pending",
    processor_payment_reference: null,
    processor_client_secret: null,
    processor_redirect_url: null,
  }),
  page(pages.blank, {
    processor_payment_reference: null,
    order_ids: [],
    order_refund_caps: "null",
    source_context: null,
  }),
  page(pages.ofGuest, { buyer_account_id: guest }),
  page(pages.ofStranger, { buyer_account_id: accounts.stranger }),
];

const facts = (n: number, change: Row = {}) => ({
  paymentId: payment(n),
  buyerAccountId: accounts.owner,
  orderIds: [orderId(n), orderId(n + 100)],
  orderRefundCaps: [
    { orderId: orderId(n), amount: "10.00" },
    { orderId: orderId(n + 100), amount: "5.50" },
  ],
  amount: "15.50",
  balanceCreditAmount: "0.00",
  processorAmount: "15.50",
  marketplaceSalesFeeAmount: "1.25",
  marketplaceCheckoutFeeAmount: "0.75",
  marketplaceCheckoutFeePolicyVersion: "marketplace-checkout-fee-v1",
  sellerNetAmount: "13.50",
  sellerPayoutAmount: "13.50",
  sellerPayouts: [],
  currencyCode: "usd",
  processorName: "stripe",
  sourceContext: "checkout",
  sourceReferenceId: session(n),
  createdAt: "2026-12-01T10:00:00.000Z",
  ...change,
});
const provider = (n: number) => ({
  processorPaymentKind: "payment-intent",
  processorPaymentReference: intent(n),
  processorClientSecret: clientSecret,
  processorRedirectUrl: "https://pay.example.test/3ds",
  processorStatus: "requires_action",
});
type Event = readonly [type: string, payload: Row];
const recorded = (n: number, change?: Row): Event => ["payments.payment.creation-recorded.v1", facts(n, change)];
const created = (n: number, change?: Row): Event => [
  "payments.payment-created",
  { ...facts(n), ...provider(n), ...change },
];
const attached = (n: number): Event => [
  "payments.payment.provider-session-attached.v1",
  { paymentId: payment(n), ...provider(n), attachedAt: "2026-12-01T10:01:00.000Z" },
];
const rejected = (n: number, reference: string | null): Event => [
  "payments.payment.provider-rejected.v1",
  { paymentId: payment(n), processorPaymentReference: reference, rejectedAt: "2026-12-01T10:01:00.000Z" },
];
const captured: Event = [
  "payments.payment-captured",
  { processorStatus: "succeeded", capturedAt: "2026-12-01T10:02:00.000Z" },
];
const failed: Event = [
  "payments.payment-failed",
  {
    processorStatus: "requires_payment_method",
    failureCode: "card_declined",
    failureMessage: words,
    failedAt: "2026-12-01T10:01:30.000Z",
  },
];
const refund = (n: number, amount: string, refundedAmount: string, orders: Row): Event => [
  "payments.payment-refunded",
  {
    refundId: id("rfd", n),
    orderIds: [orderId(n)],
    amount,
    refundedAmount,
    processorStatus: "succeeded",
    refundedAt: "2026-12-01T10:03:00.000Z",
    ...orders,
  },
];
/** What is said of a dispute at a minute past ten. */
const disputed = (n: number, minute: number, report: Row): Event => [
  "payments.payment-disputed",
  {
    paymentId: payment(n),
    amount: "15.50",
    processorStatus: "disputed",
    disputeStatus: "needs_response",
    disputeMessage: "Fraudulent.",
    disputedAt: `2026-12-01T10:${String(minute).padStart(2, "0")}:00.000Z`,
    ...report,
  },
];
/** The reports of two disputes, the outcome of the first before its last report. */
const lostOne = (n: number): readonly Event[] => [
  disputed(n, 4, { providerDisputeId: "dp_1", disputeLifecycleState: "created" }),
  disputed(n, 9, { providerDisputeId: "dp_1", disputeLifecycleState: "lost" }),
  disputed(n, 6, { providerDisputeId: "dp_1", disputeLifecycleState: "updated" }),
  disputed(n, 12, { providerDisputeId: "dp_2", disputeLifecycleState: "won" }),
];
/** What happens around a payment without changing what its buyer reads. */
const unseen: readonly Event[] = [
  ["payments.payment-authorized", { processorStatus: "requires_capture", authorizedAt: "2026-12-01T10:01:00.000Z" }],
  ["payments.payment-refund-requested", { refundId: id("rfd", 1), orderIds: [], amount: "1.00" }],
  ["payments.payment-fraud-warning-received", { earlyFraudWarningId: "issfr_1" }],
  ["payments.payment-fraud-review-opened", { providerReviewId: "prv_1", openedAt: "2026-12-01T10:01:00.000Z" }],
  ["payments.payment-fraud-review-closed", { providerReviewId: "prv_1", closedAt: "2026-12-01T10:01:00.000Z" }],
  ["payments.payment-dispute-evidence-unavailable", { providerDisputeId: "dp_1", reason: "none" }],
  [
    "payments.payment-dispute-evidence-submitted",
    { providerDisputeId: "dp_1", submittedAt: "2026-12-01T10:01:00.000Z" },
  ],
  ["payments.payment-liability-shift-recorded", { liabilityShiftStatus: "shifted" }],
];
const histories: readonly (readonly [n: number, events: readonly Event[]])[] = [
  [streams.begun, [recorded(streams.begun)]],
  // The creation told again changes nothing.
  [streams.attached, [recorded(streams.attached), attached(streams.attached), created(streams.attached)]],
  [streams.rejected, [recorded(streams.rejected), rejected(streams.rejected, null)]],
  [streams.rejectedWithIntent, [recorded(streams.rejectedWithIntent), rejected(streams.rejectedWithIntent, "pi_x")]],
  [streams.captured, [created(streams.captured), failed, captured]],
  [
    streams.refundedInParts,
    [
      created(streams.refundedInParts, { orderRefundCaps: undefined }),
      captured,
      refund(1, "1.00", "1.00", { orderRefundAmounts: [{ orderId: orderId(2), amount: "1.00" }] }),
      refund(2, "2.25", "3.25", {
        orderRefundAmounts: [
          { orderId: orderId(1), amount: "2.00" },
          { orderId: orderId(2), amount: "0.25" },
        ],
      }),
    ],
  ],
  [
    streams.refunded,
    [
      created(streams.refunded),
      captured,
      refund(3, "15.50", "15.50", { refundedOrderAmounts: [{ orderId: orderId(1), amount: "15.50" }] }),
    ],
  ],
  // The projection says that it is disputed, and its events how that stands.
  [pages.disputed, [created(pages.disputed), captured, ...lostOne(pages.disputed)]],
  [
    streams.disputed,
    [
      created(streams.disputed),
      captured,
      ...lostOne(streams.disputed),
      disputed(streams.disputed, 13, { providerDisputeId: "dp_1", disputeLifecycleState: "updated" }),
    ],
  ],
  // As reports were before they said how far a dispute is, or which.
  [
    streams.won,
    [
      created(streams.won),
      captured,
      disputed(streams.won, 4, { disputeMessage: "warning_needs_response" }),
      disputed(streams.won, 5, { disputeMessage: "warning_closed" }),
      disputed(streams.won, 5, { disputeMessage: "warning_under_review" }),
    ],
  ],
  [streams.lost, [created(streams.lost), captured, disputed(streams.lost, 4, { disputeMessage: "lost" })]],
  [streams.failed, [created(streams.failed), failed]],
  [
    streams.cancelled,
    [created(streams.cancelled), ["payments.payment-cancelled", { cancelledAt: "2026-12-01T10:05:00.000Z" }]],
  ],
  [streams.seen, [created(streams.seen), ...unseen]],
  [streams.ofGuest, [recorded(streams.ofGuest, { buyerAccountId: guest }), attached(streams.ofGuest)]],
  [streams.ofStranger, [created(streams.ofStranger, { buyerAccountId: accounts.stranger })]],
  [broken.rootTwice, [created(broken.rootTwice), created(broken.rootTwice)]],
  [broken.noRoot, [attached(broken.noRoot)]],
  [
    broken.attachedTwice,
    [recorded(broken.attachedTwice), attached(broken.attachedTwice), attached(broken.attachedTwice)],
  ],
  [broken.unknownEvent, [created(broken.unknownEvent), ["payments.payment-parity-noted", {}]]],
  [broken.oddAmount, [created(broken.oddAmount, { orderRefundCaps: [{ orderId: orderId(1), amount: "1.001" }] })]],
];

const operation = (n: number, key: string, change: Row = {}) => ({
  operation_key: key,
  provider_name: "stripe",
  operation_kind: "create-payment-intent",
  account_id: accounts.owner,
  provider_object_reference: null,
  idempotency_key: `key-${n}`,
  created_at: ago((20 + n) * day),
  ...change,
});
const operations: readonly Row[] = [
  operation(1, `payment:${payment(pages.open)}:create`),
  operation(2, "refund:parity", { operation_kind: "refund", provider_object_reference: intent(pages.refunded) }),
  operation(3, `payment:${payment(pages.captured)}:create`, { provider_object_reference: intent(pages.captured) }),
  operation(4, "customer:parity"),
  operation(5, `payment:${payment(pages.captured)}:other-account`, { account_id: accounts.stranger }),
];
const providerEvent = (n: number, of: string, change: Row = {}) => ({
  provider_event_id: `evt_parity_${n}`,
  provider_name: "stripe",
  event_kind: "payment_intent.succeeded",
  provider_object_reference: of,
  received_at: ago(2 * day - n * minute),
  ...change,
});
const providerEvents: readonly Row[] = [
  providerEvent(1, intent(pages.open)),
  providerEvent(2, payment(pages.open)),
  // At the same time as the one before.
  providerEvent(3, intent(pages.open), {
    received_at: ago(2 * day - 2 * minute),
    event_kind: "payment_intent.created",
  }),
  providerEvent(4, intent(pages.open), { provider_name: "other" }),
  providerEvent(5, payment(pages.blank)),
  // More than are told.
  ...Array.from({ length: 30 }, (_, n) => providerEvent(100 + n, intent(pages.captured))),
];

/** Checkout sessions whose payment is only reserved, by what is known of it. */
export const reserved = {
  unknown: 51,
  begun: streams.begun,
  attached: streams.attached,
  rejected: streams.rejected,
  failedAsRecorded: streams.failed,
  failedBefore: 52,
  ofStranger: streams.ofStranger,
  ofGuest: streams.ofGuest,
  broken: broken.rootTwice,
} as const;
const reservation = (n: number, change: Row = {}) => ({
  payment_id: payment(n),
  buyer_account_id: accounts.owner,
  order_set_key: `orders-${n}`,
  source_context: "checkout",
  source_reference_id: session(n),
  status: "active",
  created_at: ago(day),
  updated_at: ago(day),
  ...change,
});
const reservations: readonly Row[] = [
  reservation(reserved.unknown),
  reservation(reserved.begun),
  reservation(reserved.attached),
  reservation(reserved.rejected, { status: "failed" }),
  reservation(reserved.failedAsRecorded, { status: "failed" }),
  reservation(reserved.failedBefore, { status: "released" }),
  reservation(reserved.ofStranger, { buyer_account_id: accounts.stranger }),
  reservation(reserved.ofGuest, { buyer_account_id: guest }),
  reservation(reserved.broken),
];
/** Sessions whose payment Stripe never had, by what became of the one that is named after it. */
export const followed = {
  recorded: 81,
  begun: 83,
  rejected: 85,
  recordedThird: 87,
  ofStranger: 90,
  withPage: 92,
  /** Stripe has something of this one, so none follows it. */
  withIntent: streams.rejectedWithIntent,
} as const;
/** The payment named after `after`, in the checkout of `first`. */
const following = (n: number, after: number, first: number, change: Row = {}) =>
  reservation(n, { source_reference_id: `${session(first)}:after:${payment(after)}`, ...change });
const followedReservations: readonly Row[] = [
  ...[81, 83, 85, 87, 90, followed.withIntent].map((n) => reservation(n, { status: "failed" })),
  following(82, 81, 81),
  following(84, 83, 83),
  following(86, 85, 85, { status: "failed" }),
  following(88, 87, 87, { status: "failed" }),
  following(89, 88, 87),
  following(91, 90, 90, { buyer_account_id: accounts.stranger }),
  following(94, followed.withIntent, followed.withIntent),
];
const followedPages: readonly Row[] = [
  page(followed.withPage, {
    status: "failed",
    failure_code: "payment_creation_rejected",
    processor_payment_reference: null,
    processor_client_secret: null,
    processor_redirect_url: null,
  }),
  page(93, { source_reference_id: `${session(92)}:after:${payment(92)}` }),
];
const followedHistories: readonly (readonly [n: number, events: readonly Event[]])[] = [
  ...[81, 83, 85, 86, 87, 88, 90, 92].map((n) => [n, [recorded(n), rejected(n, null)]] as const),
  ...[82, 89, 93, 94].map((n) => [n, [recorded(n), attached(n)]] as const),
  [84, [recorded(84)]],
  [91, [recorded(91, { buyerAccountId: accounts.stranger }), attached(91)]],
];

const recordedFirst = (n: number, protocol: string | null) => ({
  operation_key: `payment:${payment(n)}:create`,
  provider_name: "stripe",
  operation_kind: "create-payment-intent",
  idempotency_key: `create-${n}`,
  status: "failed",
  creation_protocol: protocol,
  created_at: ago(day),
  updated_at: ago(day),
});

/** Orders to pay, by what is special about each. */
export const inputs = {
  pictured: 1,
  plain: 2,
  odd: 3,
  ofGuest: 4,
  ofStranger: 5,
  unread: 6,
  waiting: 7,
  paid: 8,
  free: 9,
  negative: 10,
  largest: 11,
  largestToo: 12,
} as const;
export const input = (n: number, change: Row = {}) => ({
  order_id: orderId(n),
  buyer_account_id: accounts.owner,
  buyer_email: `${ownWords}@example.test`,
  seller_account_id: accounts.stranger,
  sales_tax_amount: "1.01",
  total_amount: "17.97",
  marketplace_sales_fee_amount: "1.25",
  marketplace_checkout_fee_amount: "0.75",
  seller_net_amount: "11.25",
  shipping_overage_amount: "4.36",
  terms_resolved_at: ago(day),
  status: "pending-payment",
  created_at: ago(day),
  updated_at: ago(day),
  shipping_destination_snapshot: { name: ownWords, line1: "1 Main St", countryCode: "US" },
  ...change,
});
const inputRows: readonly Row[] = [
  input(inputs.pictured, {
    listing_evidence_snapshots: [
      { lineId: id("oln", 1), itemTitle: "Charizard", listingEvidenceSnapshot: photographed(id("lst", 1)) },
      { listingEvidenceSnapshot: photographed(id("lst", 2)) },
      { lineId: 7, itemTitle: true, listingEvidenceSnapshot: photographed(id("lst", 3)) },
      { lineId: id("oln", 4), itemTitle: words, listingEvidenceSnapshot: { evidence: [] } },
      { lineId: id("oln", 5), listingEvidenceSnapshot: null },
      null,
      "line",
    ],
  }),
  input(inputs.plain, { buyer_email: null, shipping_destination_snapshot: null }),
  input(inputs.odd, {
    total_amount: "9999999999.99",
    sales_tax_amount: "0",
    seller_account_id: "",
    status: words,
    shipping_destination_snapshot: '{"whole":1.0,"small":1e-7,"large":1e21,"exact":12345678901234567890,"minus":-0.0}',
    listing_evidence_snapshots: "{}",
  }),
  input(inputs.ofGuest, { buyer_account_id: guest }),
  input(inputs.ofStranger, { buyer_account_id: accounts.stranger }),
  input(inputs.unread, { listing_evidence_snapshots: [{ listingEvidenceSnapshot: { evidence: 1 } }] }),
  input(inputs.waiting, { status: "pending-reservation" }),
  input(inputs.paid, { status: "paid" }),
  input(inputs.free, { total_amount: "0" }),
  input(inputs.negative, { total_amount: "-1" }),
  input(inputs.largest, { total_amount: "9999999999.99" }),
  input(inputs.largestToo, { total_amount: "9999999999.99" }),
];

/** Payments that a checkout was tried again with, by the orders and the method they were for. */
export const retried = { failed: 61, cancelled: 62, open: 63, failedAlone: 64, begun: 65, unknown: 66 } as const;
export const retriedByStranger = 67;
/** What names a retry before any has failed. */
export const retryOf = (orders: readonly number[], method = "card", credit = "0.00") =>
  [accounts.owner, orders.map(orderId).sort().join(), "usd", credit, method].join(":");
const again = (n: number, reference: string) => ({
  source_context: "checkout-recovery",
  source_reference_id: reference,
  payment_id: payment(n),
});
const cancelled: Event = ["payments.payment-cancelled", { cancelledAt: "2026-12-01T10:05:00.000Z" }];
const retries: readonly (readonly [n: number, events: readonly Event[]])[] = [
  [retried.failed, [created(retried.failed), failed]],
  [retried.cancelled, [created(retried.cancelled), cancelled]],
  [retried.open, [recorded(retried.open), attached(retried.open)]],
  [retried.failedAlone, [created(retried.failedAlone), failed]],
  [retried.begun, [recorded(retried.begun)]],
  [retriedByStranger, [created(retriedByStranger, { buyerAccountId: accounts.stranger })]],
];
const firstRetry = retryOf([inputs.pictured]);
const retryPages: readonly Row[] = [
  page(retried.failed, again(retried.failed, firstRetry)),
  page(retried.cancelled, again(retried.cancelled, `${firstRetry}:after:${payment(retried.failed)}`)),
  page(retried.failedAlone, again(retried.failedAlone, retryOf([inputs.plain]))),
  // Its events are missing.
  page(retried.unknown, again(retried.unknown, retryOf([inputs.plain], "bank-account"))),
];
const retryReservations: readonly Row[] = [
  reservation(retried.open, again(retried.open, `${firstRetry}:after:${payment(retried.cancelled)}`)),
  reservation(retried.begun, again(retried.begun, retryOf([inputs.plain, inputs.pictured]))),
  reservation(retriedByStranger, {
    ...again(retriedByStranger, retryOf([inputs.plain], "platform-credit")),
    buyer_account_id: accounts.stranger,
  }),
  reservation(broken.noRoot, again(broken.noRoot, retryOf([inputs.plain], "card", "7.00"))),
];

export const method = (n: number, change: Row = {}) => ({
  instrument_id: id("sci", n),
  account_id: accounts.owner,
  payment_method_category: "card",
  provider: "stripe",
  provider_customer_reference: "cus_parity",
  provider_reference: `pm_parity_${n}`,
  provider_fingerprint: "parity-fingerprint",
  display_label: `Visa ${n}`,
  confirmation_experience: "trusted-payment-step",
  readiness: "ready",
  consent_id: id("cns", n),
  consent_text: ownWords,
  created_at: ago(day),
  updated_at: ago(n * hour),
  ...change,
});
const methods: readonly Row[] = [
  method(1),
  method(2, { is_default: true, display_label: words, allow_redisplay: "always" }),
  method(3, { readiness: "removed", removed_at: ago(hour) }),
  method(4, { readiness: "setup-required" }),
  method(5, { provider_customer_reference: null }),
  method(6, { provider_customer_reference: "  " }),
  method(7, { provider_reference: "\ufeff " }),
  // Of the same time as the first.
  method(8, { updated_at: ago(hour), payment_method_category: "bank-account" }),
  method(9, { account_id: accounts.stranger }),
  method(10, { account_id: guest }),
];
/** How many of the owner's methods checkout offers, and how many there are. */
export const offered = { atCheckout: 3, inAll: 8 } as const;

const funding = (n: number, state: Row, account: string = accounts.owner) => ({
  funding_id: id("wfp", n),
  account_id: account,
  processor_payment_reference: `pi_funding_${n}`,
  status: "captured",
  last_stream_version: 3,
  state: {
    quote: {
      requestedAmount: "20.00",
      feeAmount: "0.88",
      grossAmount: "20.88",
      currencyCode: "usd",
      paymentMethodCategory: "card",
      quoteFingerprint: "cd".repeat(32),
      quotedAt: "2026-12-01T09:59:00.000Z",
      savedInstrumentId: null,
    },
    status: "captured",
    refundedAmount: "0.00",
    capturedAt: "2026-12-01T10:00:00.000Z",
    submissionClaimed: false,
    processorPaymentReference: `pi_funding_${n}`,
    refundAttention: [],
    refunds: {},
    ...state,
  },
});
const refundOf = (n: number, change: Row = {}) => ({
  refundId: id("wfr", n),
  amount: "5.00",
  status: "succeeded",
  exception: null,
  updatedAt: "2026-12-02T10:00:00.000Z",
  processorRefundReference: "re_parity",
  ...change,
});
/** More of them than one answer holds. */
export const fundings = 104;
const fundingRows: readonly Row[] = [
  ...Array.from({ length: fundings - 3 }, (_, n) => funding(n + 1, {})),
  funding(201, {
    refundedAmount: "5.00",
    refundAttention: [
      {
        reason: "reservation-after-refusal",
        reservation: { refundId: id("wfr", 1), accountId: accounts.owner, amount: "5.00" },
        at: "2026-12-02T11:00:00.000Z",
        acknowledgement: { by: "operator_parity", reason: "seen", at: "2026-12-02T12:00:00.000Z" },
      },
      {
        reason: words,
        observation: {
          refundId: null,
          processorRefundReference: "re_parity",
          amount: "5.00",
          currencyCode: "usd",
          status: "failed",
          evidenceId: "evidence_parity",
          at: "2026-12-02T13:00:00.000Z",
        },
      },
    ],
    // JSON keeps the shorter name first.
    refunds: { second: refundOf(2, { exception: "authority-refused", status: "refused" }), one: refundOf(1) },
  }),
  funding(202, { status: "quoted", capturedAt: null, refundAttention: null, processorPaymentReference: null }),
  funding(203, {
    quote: { fundingId: "from the quote", status: "from the quote" },
    submissionClaimed: true,
    processorPaymentReference: null,
    refunds: { a: { refundId: "r" } },
  }),
  funding(301, {}, accounts.stranger),
];

/** Fundings that their own events tell of, by what is special about each. No page has them. */
export const funded = {
  quoted: 401,
  captured: 402,
  refunded: 403,
  disputed: 404,
  ofStranger: 405,
  refundedTwice: 406,
} as const;
/** Histories that no funding has. */
export const unfunded = { noQuote: 411, unknownEvent: 412, oddRefund: 413 } as const;
const quoted = (n: number, account: string = accounts.owner): Event => [
  "payments.wallet-funding-quoted",
  {
    fundingId: id("wfp", n),
    accountId: account,
    requestedAmount: "20.00",
    feeAmount: "0.88",
    grossAmount: "20.88",
    currencyCode: "usd",
    quoteFingerprint: "cd".repeat(32),
    quotedAt: "2026-12-01T09:59:00.000Z",
    savedInstrumentId: null,
  },
];
const claimed: Event = ["payments.wallet-funding-submission-claimed", { at: "2026-12-01T09:59:30.000Z" }];
const begun: Event = [
  "payments.wallet-funding-created",
  { processorPaymentReference: "pi_funding_events", processorRedirectUrl: null },
];
const paid: Event = ["payments.wallet-funding-captured", { occurredAt: "2026-12-01T10:00:00.000Z" }];
const paidBack = (refundAmount: string): Event => [
  "payments.wallet-funding-refunded",
  { refundId: id("wfr", 9), refundAmount },
];
const operated = (n: number, change: Row): Event => [
  "payments.wallet-funding-refund-operation-recorded",
  {
    refundId: id("wfr", n),
    fundingId: id("wfp", funded.refundedTwice),
    accountId: accounts.owner,
    amount: "2.50",
    currencyCode: "usd",
    status: "submitted",
    reservationId: "reservation_parity",
    processorRefundReference: null,
    providerIdempotencyKey: "refund_key_parity",
    processorStatus: "unknown",
    outcomeEvidenceId: null,
    updatedAt: "2026-12-02T11:00:00.000Z",
    exception: "provider-outcome-unknown",
    ...change,
  },
];
const fundingHistories: readonly (readonly [n: number, events: readonly Event[]])[] = [
  [funded.quoted, [quoted(funded.quoted)]],
  [funded.captured, [quoted(funded.captured), claimed, begun, paid]],
  [
    funded.refunded,
    [
      quoted(funded.refunded),
      claimed,
      begun,
      paid,
      [
        "payments.wallet-funding-refund-attention-recorded",
        {
          reason: "reservation-after-refusal",
          reservation: { refundId: id("wfr", 9), accountId: accounts.owner, amount: "5.00" },
          at: "2026-12-02T11:00:00.000Z",
        },
      ],
      paidBack("5.00"),
      paidBack("2.50"),
      ["payments.wallet-funding-refund-failed", { refundId: id("wfr", 9), refundAmount: "2.50" }],
    ],
  ],
  [
    funded.disputed,
    [
      quoted(funded.disputed),
      begun,
      paid,
      ["payments.wallet-funding-dispute-recorded", { disputeId: "dp_1", lifecycle: "opened" }],
      ["payments.wallet-funding-fraud-warning-recorded", { warningId: "issfr_1" }],
    ],
  ],
  // The one that began first stays first, whatever its id and however often it is recorded.
  [
    funded.refundedTwice,
    [
      quoted(funded.refundedTwice),
      claimed,
      begun,
      paid,
      operated(8, {}),
      operated(7, { status: "intent", exception: "authority-refused", amount: "1.25" }),
      operated(8, {
        status: "succeeded",
        processorRefundReference: "re_parity",
        processorStatus: "succeeded",
        outcomeEvidenceId: "evidence_parity",
        updatedAt: "2026-12-02T12:00:00.000Z",
        exception: null,
      }),
    ],
  ],
  [funded.ofStranger, [quoted(funded.ofStranger, accounts.stranger), claimed]],
  [unfunded.noQuote, [paid]],
  [unfunded.unknownEvent, [quoted(unfunded.unknownEvent), ["payments.wallet-funding-parity-noted", {}]]],
  [unfunded.oddRefund, [quoted(unfunded.oddRefund), paid, paidBack("much")]],
];

const contextOf = {
  tenantId: "tnt_identity",
  audit: { performedByUserId: id("usr", 1), forAccountId: accounts.owner },
} as unknown as EventStoreContext;

async function seedTables(db: PgTransactionalPool) {
  const tables: readonly (readonly [string, readonly Row[]])[] = [
    ["payments_payment_pages", [...pageRows, ...followedPages, ...retryPages]],
    ["payments_provider_idempotency_keys", operations],
    ["payments_provider_webhook_events", providerEvents],
    ["payments_payment_creation_reservations", [...reservations, ...followedReservations, ...retryReservations]],
    [
      "payments_provider_operations",
      [
        ...[81, 83, 85, 86, 87, 88, 90, followed.withIntent].map((n) => recordedFirst(n, "record-before-send")),
        recordedFirst(reserved.rejected, "record-before-send"),
        recordedFirst(reserved.failedAsRecorded, "record-before-send"),
        recordedFirst(reserved.failedBefore, null),
      ],
    ],
    ["payments_order_inputs", inputRows],
    ["payments_saved_checkout_instruments", methods],
    ["payments_wallet_funding_pages", fundingRows],
  ];
  for (const [table, rows] of tables) for (const row of rows) await insert(db, table, row);
}

export async function seedPayments(urls: ContextUrls): Promise<Fixture> {
  const api = composeTypeScriptApi(urls);
  try {
    const { callers, tokens } = await seedCallers(api.pools.auth, api.pools.identity);
    await seedTables(api.pools.payments);
    for (const source of Object.keys(noted) as (keyof typeof noted)[])
      await noteEvents(api.pools[source], source, noted[source]);
    const store = createPostgresEventStore({ pool: api.pools.payments });
    const ofPayments = [...histories, ...followedHistories, ...retries].map(
      ([n, all]) => [`payments.payment-${payment(n)}`, all] as const,
    );
    const ofFundings = fundingHistories.map(([n, all]) => [`payments.wallet-funding-${id("wfp", n)}`, all] as const);
    for (const [streamId, events] of [...ofPayments, ...ofFundings])
      await store.appendToStream({
        streamId,
        expectedVersion: "no_stream",
        context: contextOf,
        events: events.map(([eventType, payload]) => ({
          eventType,
          payload: JSON.parse(JSON.stringify(payload)) as Record<string, never>,
        })),
      });
    return { callers, secrets: [...tokens, ownWords, clientSecret, "pm_parity_", "cus_parity", "Rúnir"] };
  } finally {
    await api.close();
  }
}
