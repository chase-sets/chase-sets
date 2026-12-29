import { createCheckpointKey, projectionGroupRowsIncompleteSql } from "@chase-sets/bounded-context-runtime";
import type { PgQueryable } from "@chase-sets/event-core-postgres";

const accountRiskProjectionName = "payments-account-risk-source-projection";
export const accountRiskCheckpointKeys = ["settlement", "payments"].map((sourceContextName) =>
  createCheckpointKey({ projectionName: accountRiskProjectionName, sourceContextName, subscriptionVersion: 1 }),
);

export type PaymentDetailRow = Readonly<{
  payment_id: string;
  buyer_account_id: string;
  order_ids: readonly string[];
  order_refund_caps: readonly {
    orderId: string;
    amount: string;
  }[];
  amount: string;
  balance_credit_amount: string;
  processor_amount: string;
  marketplace_sales_fee_amount: string;
  marketplace_checkout_fee_amount: string;
  marketplace_checkout_fee_policy_version: string | null;
  marketplace_checkout_fee_quote_fingerprint: string | null;
  payment_method_category: string | null;
  saved_checkout_instrument_id: string | null;
  seller_net_amount: string;
  seller_payout_amount: string;
  seller_payouts: readonly {
    orderId: string;
    sellerAccountId: string;
    sellerItemNetAmount: string;
    shippingAllowanceAmount: string;
    sellerShippingPayoutAmount: string;
    sellerPayoutAmount: string;
  }[];
  currency_code: string;
  processor_name: string;
  processor_payment_kind: "checkout-session" | "payment-intent" | "balance-credit" | null;
  processor_payment_reference: string | null;
  processor_client_secret: string | null;
  processor_redirect_url: string | null;
  processor_status: string;
  three_d_secure_request: "automatic" | "any" | null;
  three_d_secure_reason_codes: readonly string[];
  liability_shift_status: string | null;
  liability_shift_authentication_result: string | null;
  liability_shift_radar_risk_level: string | null;
  liability_shift_recorded_at: string | null;
  source_context: string | null;
  source_reference_id: string | null;
  status: string;
  failure_code: string | null;
  failure_message: string | null;
  created_at: string;
  updated_at: string;
  captured_at: string | null;
  failed_at: string | null;
  cancelled_at: string | null;
  refunded_at: string | null;
  refunded_amount: string;
  order_refunded_amounts: readonly {
    orderId: string;
    amount: string;
  }[];
  disputed_at: string | null;
}>;

export type PaymentProviderEventRow = Readonly<{
  provider_event_id: string;
  provider_name: string;
  event_kind: string;
  provider_object_reference: string | null;
  received_at: string;
}>;

export type PaymentAccountRiskSourceRow = Readonly<{
  account_id: string;
  /** The source is being rebuilt, so the other values can be missing facts already recorded. */
  source_incomplete: boolean;
  manual_payout_review: boolean;
  stripe_fraud_flag: boolean;
  stripe_fraud_flagged_at: string | null;
  stripe_fraud_signal_count: number;
  stripe_review_open_count: number;
  updated_at: string | null;
}>;

export type SavedCheckoutInstrumentRow = Readonly<{
  instrument_id: string;
  account_id: string;
  agent_grant_id: string | null;
  payment_method_category: "card" | "bank-account" | "platform-credit";
  provider: string;
  provider_customer_reference: string | null;
  provider_reference: string;
  provider_fingerprint?: string | null;
  display_label: string;
  confirmation_experience: "trusted-payment-step" | "off-session-token";
  is_default: boolean;
  readiness: "ready" | "setup-required" | "removed";
  allow_redisplay: "always" | "limited" | "unspecified";
  consent_id: string | null;
  consent_text: string | null;
  removed_at: string | null;
  created_at: string;
  updated_at: string;
}>;

export type ProviderCustomerRow = Readonly<{
  account_id: string;
  provider: string;
  provider_customer_reference: string;
  display_name: string | null;
  email: string | null;
  created_at: string;
  updated_at: string;
}>;

export type SavedCheckoutSetupSessionRow = Readonly<{
  setup_reference_id: string;
  account_id: string;
  agent_grant_id: string | null;
  provider: string;
  provider_customer_reference: string;
  processor_setup_reference: string;
  processor_client_secret: string | null;
  processor_redirect_url: string | null;
  processor_status: string;
  consent_id: string;
  consent_text: string;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}>;

export type PaymentProviderIdempotencyKeyRow = Readonly<{
  operation_key: string;
  provider_name: string;
  operation_kind: string;
  account_id: string | null;
  provider_object_reference: string | null;
  idempotency_key: string;
  created_at: string;
}>;

export type PaymentCreationReservationRow = Readonly<{
  payment_id: string;
  buyer_account_id: string;
  order_set_key: string;
  order_ids: readonly string[];
  source_context: string | null;
  source_reference_id: string | null;
  status: "active" | "failed" | "released";
  created_at: string;
  updated_at: string;
}>;

type PaymentCreationReservationRawRow = Omit<PaymentCreationReservationRow, "order_ids"> &
  Readonly<{ order_ids: unknown }>;

export type PaymentCreationReservationResult = Readonly<
  | { outcome: "reserved"; reservation: PaymentCreationReservationRow }
  | { outcome: "same-source"; reservation: PaymentCreationReservationRow }
  | { outcome: "source-conflict"; reservation: PaymentCreationReservationRow }
  | { outcome: "same-order-set"; reservation: PaymentCreationReservationRow }
>;

export type PaymentProviderOperationRow = Readonly<{
  operation_key: string;
  provider_name: string;
  operation_kind: string;
  account_id: string | null;
  payment_id: string | null;
  idempotency_key: string;
  status: "pending" | "succeeded" | "failed";
  provider_object_reference: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}>;

type PaymentPageRow = Omit<
  PaymentDetailRow,
  "order_ids" | "order_refund_caps" | "seller_payouts" | "order_refunded_amounts" | "three_d_secure_reason_codes"
> &
  Readonly<{
    order_ids: unknown;
    order_refund_caps: unknown;
    seller_payouts: unknown;
    order_refunded_amounts: unknown;
    three_d_secure_reason_codes: unknown;
  }>;

function mapOrderMoneyAmounts(value: unknown): PaymentDetailRow["order_refund_caps"] {
  return Array.isArray(value)
    ? value.filter(
        (entry): entry is PaymentDetailRow["order_refund_caps"][number] =>
          Boolean(entry) &&
          typeof entry === "object" &&
          typeof (entry as { orderId?: unknown }).orderId === "string" &&
          typeof (entry as { amount?: unknown }).amount === "string",
      )
    : [];
}

function mapPaymentRow(row: PaymentPageRow): PaymentDetailRow {
  return {
    ...row,
    amount: String(row.amount),
    refunded_amount: String(row.refunded_amount),
    order_ids: Array.isArray(row.order_ids)
      ? row.order_ids.filter((value): value is string => typeof value === "string")
      : [],
    order_refund_caps: mapOrderMoneyAmounts(row.order_refund_caps),
    seller_payouts: Array.isArray(row.seller_payouts)
      ? row.seller_payouts.filter(
          (value): value is PaymentDetailRow["seller_payouts"][number] =>
            Boolean(value) &&
            typeof value === "object" &&
            typeof (value as { orderId?: unknown }).orderId === "string" &&
            typeof (value as { sellerAccountId?: unknown }).sellerAccountId === "string",
        )
      : [],
    order_refunded_amounts: mapOrderMoneyAmounts(row.order_refunded_amounts),
    three_d_secure_reason_codes: Array.isArray(row.three_d_secure_reason_codes)
      ? row.three_d_secure_reason_codes.filter((value): value is string => typeof value === "string")
      : [],
  };
}

function mapPaymentCreationReservationRow(row: PaymentCreationReservationRawRow): PaymentCreationReservationRow {
  return {
    ...row,
    order_ids: Array.isArray(row.order_ids)
      ? row.order_ids.filter((value): value is string => typeof value === "string")
      : [],
  };
}

export function paymentCreationOrderSetKey(orderIds: readonly string[]) {
  return JSON.stringify([...new Set(orderIds)].sort());
}

const paymentSelect = `
  SELECT
    payment_id,
    buyer_account_id,
    order_ids,
    order_refund_caps,
    amount::text AS amount,
    balance_credit_amount::text AS balance_credit_amount,
    processor_amount::text AS processor_amount,
    marketplace_sales_fee_amount::text AS marketplace_sales_fee_amount,
    marketplace_checkout_fee_amount::text AS marketplace_checkout_fee_amount,
    marketplace_checkout_fee_policy_version,
    marketplace_checkout_fee_quote_fingerprint,
    payment_method_category,
    saved_checkout_instrument_id,
    seller_net_amount::text AS seller_net_amount,
    seller_payout_amount::text AS seller_payout_amount,
    seller_payouts,
    currency_code,
    processor_name,
    processor_payment_kind,
    processor_payment_reference,
    processor_client_secret,
    processor_redirect_url,
    processor_status,
    three_d_secure_request,
    three_d_secure_reason_codes,
    liability_shift_status,
    liability_shift_authentication_result,
    liability_shift_radar_risk_level,
    liability_shift_recorded_at,
    source_context,
    source_reference_id,
    status,
    failure_code,
    failure_message,
    created_at,
    updated_at,
    captured_at,
    failed_at,
    cancelled_at,
    refunded_at,
    refunded_amount::text AS refunded_amount,
    order_refunded_amounts,
    disputed_at
  FROM payments_payment_pages
`;

export async function getPaymentAccountRiskSource(
  db: PgQueryable,
  accountId: string,
): Promise<PaymentAccountRiskSourceRow> {
  const result = await db.query<PaymentAccountRiskSourceRow>(
    `SELECT
       requested.account_id,
       ${projectionGroupRowsIncompleteSql({ targetContextName: 2, projectionName: 3, checkpointKeys: 4 })} AS source_incomplete,
       COALESCE(risk.payout_review_hold, FALSE) AS manual_payout_review,
       COALESCE(risk.stripe_fraud_flag, FALSE) AS stripe_fraud_flag,
       risk.stripe_fraud_flagged_at,
       COALESCE(risk.stripe_fraud_signal_count, 0) AS stripe_fraud_signal_count,
       COALESCE(risk.stripe_review_open_count, 0) AS stripe_review_open_count,
       risk.updated_at
     FROM (VALUES ($1::text)) AS requested(account_id)
     LEFT JOIN payments_account_risk_sources AS risk ON risk.account_id = requested.account_id`,
    [accountId, "payments", accountRiskProjectionName, accountRiskCheckpointKeys],
  );
  const row = result.rows[0];
  if (!row) throw new Error("The account risk read returned no row.");
  return row;
}

export async function getAccountPayment(
  db: PgQueryable,
  paymentId: string,
  buyerAccountId: string,
): Promise<PaymentDetailRow | null> {
  const result = await db.query<PaymentPageRow>(
    `${paymentSelect}
     WHERE payment_id = $1
       AND buyer_account_id = $2`,
    [paymentId, buyerAccountId],
  );

  const row = result.rows[0];
  return row ? mapPaymentRow(row) : null;
}

export async function getPaymentById(db: PgQueryable, paymentId: string): Promise<PaymentDetailRow | null> {
  const result = await db.query<PaymentPageRow>(
    `${paymentSelect}
     WHERE payment_id = $1`,
    [paymentId],
  );

  const row = result.rows[0];
  return row ? mapPaymentRow(row) : null;
}

/**
 * Payments of the order that were captured or that the processor could still capture, a declined one included.
 * `includeEnded` adds the cancelled ones, the ones whose creation was rejected and a declined one without a page yet.
 */
export async function listPaymentIdsForOrderDeadline(
  db: PgQueryable,
  orderId: string,
  buyerAccountId: string,
  includeEnded = false,
): Promise<string[]> {
  const result = await db.query<{ payment_id: string }>(
    `SELECT payment_id
     FROM payments_payment_creation_reservations
     WHERE (status = 'active' OR ($4::boolean AND status = 'failed'))
       AND buyer_account_id = $2 AND order_ids ? $1
     UNION
     SELECT payment.payment_id
     FROM payments_payment_orders AS link
     JOIN payments_payment_pages AS payment ON payment.payment_id = link.payment_id
     WHERE link.order_id = $1 AND payment.buyer_account_id = $2
       AND (
         $4::boolean
         OR payment.status = ANY($3::text[])
         OR (payment.status = 'failed' AND payment.failure_code IS DISTINCT FROM 'payment_creation_rejected')
       )`,
    [orderId, buyerAccountId, activePaymentStatuses, includeEnded],
  );
  return result.rows.map((row) => row.payment_id);
}

export async function getCapturedPaymentByOrderId(db: PgQueryable, orderId: string): Promise<PaymentDetailRow | null> {
  const result = await db.query<PaymentPageRow>(
    `${paymentSelect}
     WHERE status IN ('captured', 'partially-refunded')
       AND payment_id IN (
         SELECT payment_id
         FROM payments_payment_orders
         WHERE order_id = $1
       )
     ORDER BY captured_at DESC NULLS LAST, payment_id DESC
     LIMIT 1`,
    [orderId],
  );

  const row = result.rows[0];
  return row ? mapPaymentRow(row) : null;
}

/**
 * The payments of this order that can still be captured and that their payment page does not show
 * as captured. The record made when a payment is created names its orders and is written before the
 * Payment's first event, so it does not wait on any projection; it stays active for as long as the
 * payment can be captured. With the buyer known the lookup is narrowed to that buyer's payments.
 */
export async function listPaymentsOfOrderNotCapturedOnPaymentPage(
  db: PgQueryable,
  params: Readonly<{ orderId: string; buyerAccountId: string | null }>,
): Promise<string[]> {
  const result = await db.query<{ payment_id: string }>(
    `SELECT reservation.payment_id
     FROM payments_payment_creation_reservations AS reservation
     WHERE reservation.status = 'active'
       ${params.buyerAccountId === null ? "" : "AND reservation.buyer_account_id = $2"}
       AND reservation.order_ids ? $1
       AND NOT EXISTS (
         SELECT 1
         FROM payments_payment_pages AS page
         WHERE page.payment_id = reservation.payment_id
           AND page.captured_at IS NOT NULL
       )
     ORDER BY reservation.payment_id`,
    params.buyerAccountId === null ? [params.orderId] : [params.orderId, params.buyerAccountId],
  );

  return result.rows.map((row) => row.payment_id);
}

/** What Payments has read of an order: its total, who bought it, and whether its cancellation has been read. */
export type OrderPaymentInputRow = Readonly<{
  order_id: string;
  total_amount: string;
  buyer_account_id: string;
  status: string;
  cancelled_at: string | null;
}>;

const orderPaymentInputSelect = `SELECT
       order_id,
       total_amount::text AS total_amount,
       buyer_account_id,
       status,
       cancelled_at::text AS cancelled_at
     FROM payments_order_inputs`;

export async function getOrderPaymentInput(db: PgQueryable, orderId: string): Promise<OrderPaymentInputRow | null> {
  const result = await db.query<OrderPaymentInputRow>(
    `${orderPaymentInputSelect}
     WHERE order_id = $1`,
    [orderId],
  );

  return result.rows[0] ?? null;
}

export async function listOrderPaymentInputs(
  db: PgQueryable,
  orderIds: readonly string[],
): Promise<Map<string, OrderPaymentInputRow>> {
  if (orderIds.length === 0) {
    return new Map();
  }

  const result = await db.query<OrderPaymentInputRow>(
    `${orderPaymentInputSelect}
     WHERE order_id = ANY($1)`,
    [orderIds],
  );

  return new Map(result.rows.map((row) => [row.order_id, row]));
}

/** Whether Payments has read the order's cancellation. Reading the order again from its first event clears it until the cancellation is read again. */
export const orderCancellationIsRead = (input: Pick<OrderPaymentInputRow, "status" | "cancelled_at">) =>
  input.status === "cancelled" || (input.cancelled_at ?? null) !== null;

export async function findPaymentIdByProcessorReference(
  db: PgQueryable,
  processorName: string,
  processorPaymentReference: string,
): Promise<string | null> {
  const result = await db.query<{ payment_id: string }>(
    `SELECT payment_id FROM payments_payment_pages
     WHERE processor_name = $1
       AND processor_payment_reference = $2`,
    [processorName, processorPaymentReference],
  );

  return result.rows[0]?.payment_id ?? null;
}

export async function getPaymentBySource(
  db: PgQueryable,
  sourceContext: string,
  sourceReferenceId: string,
  buyerAccountId: string,
): Promise<PaymentDetailRow | null> {
  const result = await db.query<PaymentPageRow>(
    `${paymentSelect}
     WHERE source_context = $1
       AND source_reference_id = $2
       AND buyer_account_id = $3`,
    [sourceContext, sourceReferenceId, buyerAccountId],
  );

  const row = result.rows[0];
  return row ? mapPaymentRow(row) : null;
}

export const activePaymentStatuses: readonly string[] = [
  "provider-pending",
  "pending-confirmation",
  "captured",
  "partially-refunded",
  "refunded",
  "disputed",
];

export async function getActivePaymentByOrderSet(
  db: PgQueryable,
  orderIds: readonly string[],
  buyerAccountId: string,
  excludedPaymentIds: readonly string[] = [],
): Promise<PaymentDetailRow | null> {
  const result = await db.query<PaymentPageRow>(
    `WITH requested_order_ids AS (
       SELECT jsonb_array_elements_text($1::jsonb) AS order_id
     ),
     exact_payment_order_sets AS (
       SELECT payment_id
       FROM payments_payment_orders
       GROUP BY payment_id
       HAVING COUNT(*) = (SELECT COUNT(*) FROM requested_order_ids)
          AND COUNT(*) FILTER (WHERE order_id IN (SELECT order_id FROM requested_order_ids)) =
              (SELECT COUNT(*) FROM requested_order_ids)
     )
     ${paymentSelect}
     WHERE buyer_account_id = $2
       AND status = ANY($3::text[])
       AND payment_id <> ALL($4::text[])
       AND payment_id IN (SELECT payment_id FROM exact_payment_order_sets)
     ORDER BY created_at ASC, payment_id ASC
     LIMIT 1`,
    [JSON.stringify([...new Set(orderIds)]), buyerAccountId, activePaymentStatuses, excludedPaymentIds],
  );

  const row = result.rows[0];
  return row ? mapPaymentRow(row) : null;
}

/** `includeRecordedEnded` adds a reservation that has ended if its payment was recorded. */
export async function getActivePaymentCreationReservationBySource(
  db: PgQueryable,
  sourceContext: string,
  sourceReferenceId: string,
  includeRecordedEnded = false,
): Promise<PaymentCreationReservationRow | null> {
  const result = await db.query<PaymentCreationReservationRawRow>(
    `SELECT
       payment_id,
       buyer_account_id,
       order_set_key,
       order_ids,
       source_context,
       source_reference_id,
       status,
       created_at,
       updated_at
     FROM payments_payment_creation_reservations
     WHERE source_context = $1
       AND source_reference_id = $2
       AND (status = 'active' OR ($3 AND EXISTS (
         SELECT 1 FROM payments_provider_operations AS operation
         WHERE operation.operation_key = 'payment:' || payments_payment_creation_reservations.payment_id || ':create'
           AND operation.creation_protocol = 'record-before-send'
       )))
     ORDER BY created_at ASC, payment_id ASC
     LIMIT 1`,
    [sourceContext, sourceReferenceId, includeRecordedEnded],
  );

  const row = result.rows[0];
  return row ? mapPaymentCreationReservationRow(row) : null;
}

export async function getActivePaymentCreationReservationByOrderSet(
  db: PgQueryable,
  buyerAccountId: string,
  orderSetKey: string,
): Promise<PaymentCreationReservationRow | null> {
  const result = await db.query<PaymentCreationReservationRawRow>(
    `SELECT
       payment_id,
       buyer_account_id,
       order_set_key,
       order_ids,
       source_context,
       source_reference_id,
       status,
       created_at,
       updated_at
     FROM payments_payment_creation_reservations
     WHERE buyer_account_id = $1
       AND order_set_key = $2
       AND status = 'active'
     ORDER BY created_at ASC, payment_id ASC
     LIMIT 1`,
    [buyerAccountId, orderSetKey],
  );

  const row = result.rows[0];
  return row ? mapPaymentCreationReservationRow(row) : null;
}

export async function reservePaymentCreation(
  db: PgQueryable,
  reservation: Readonly<{
    paymentId: string;
    buyerAccountId: string;
    orderIds: readonly string[];
    sourceContext?: string | null;
    sourceReferenceId?: string | null;
    createdAt?: string;
    creationProtocol?: "record-before-send";
  }>,
): Promise<PaymentCreationReservationResult> {
  const orderIds = [...new Set(reservation.orderIds)];
  const orderSetKey = paymentCreationOrderSetKey(orderIds);
  const timestamp = reservation.createdAt ?? new Date().toISOString();
  const result = await db.query<PaymentCreationReservationRawRow>(
    `INSERT INTO payments_payment_creation_reservations (
       payment_id,
       buyer_account_id,
       order_set_key,
       order_ids,
       source_context,
       source_reference_id,
       status,
       creation_protocol,
       created_at,
       updated_at
     ) VALUES ($1, $2, $3, $4::jsonb, $5, $6, 'active', $8, $7, $7)
     ON CONFLICT DO NOTHING
     RETURNING
       payment_id,
       buyer_account_id,
       order_set_key,
       order_ids,
       source_context,
       source_reference_id,
       status,
       created_at,
       updated_at`,
    [
      reservation.paymentId,
      reservation.buyerAccountId,
      orderSetKey,
      JSON.stringify(orderIds),
      reservation.sourceContext ?? null,
      reservation.sourceReferenceId ?? null,
      timestamp,
      reservation.creationProtocol ?? null,
    ],
  );

  const inserted = result.rows[0];
  if (inserted) {
    return { outcome: "reserved", reservation: mapPaymentCreationReservationRow(inserted) };
  }

  if (reservation.sourceContext && reservation.sourceReferenceId) {
    const existingSource = await getActivePaymentCreationReservationBySource(
      db,
      reservation.sourceContext,
      reservation.sourceReferenceId,
    );
    if (existingSource) {
      return {
        outcome: existingSource.buyer_account_id === reservation.buyerAccountId ? "same-source" : "source-conflict",
        reservation: existingSource,
      };
    }
  }

  const existingOrderSet = await getActivePaymentCreationReservationByOrderSet(
    db,
    reservation.buyerAccountId,
    orderSetKey,
  );
  if (existingOrderSet) {
    return { outcome: "same-order-set", reservation: existingOrderSet };
  }

  throw new Error("Payment creation reservation conflict could not be resolved.");
}

export async function markPaymentCreationReservationInactive(
  db: PgQueryable,
  params: Readonly<{ paymentId: string; status: "failed" | "released"; updatedAt?: string }>,
) {
  await db.query(
    `UPDATE payments_payment_creation_reservations
     SET status = $2,
         updated_at = $3
     WHERE payment_id = $1
       AND status = 'active'`,
    [params.paymentId, params.status, params.updatedAt ?? new Date().toISOString()],
  );
}

/**
 * A payment captured after it failed holds its orders again, so another payment for them finds it. Answers false,
 * without a change, when another payment holds one of them. Record the capture only after true.
 */
export async function restorePaymentCreationReservation(
  db: PgQueryable,
  params: Readonly<{ paymentId: string; updatedAt: string }>,
): Promise<boolean> {
  const others = await db.query(
    `SELECT other.payment_id
     FROM payments_payment_creation_reservations AS reservation
     JOIN payments_payment_creation_reservations AS other
       ON (other.buyer_account_id = reservation.buyer_account_id
           AND other.order_ids ?| ARRAY(SELECT jsonb_array_elements_text(reservation.order_ids)))
       OR (other.source_context = reservation.source_context
           AND other.source_reference_id = reservation.source_reference_id)
     WHERE reservation.payment_id = $1 AND other.payment_id <> $1 AND other.status = 'active'
     LIMIT 1`,
    [params.paymentId],
  );
  if (others.rows.length > 0) return false;
  await db.query(
    `UPDATE payments_payment_creation_reservations
     SET status = 'active',
         updated_at = $2
     WHERE payment_id = $1 AND status = 'failed'`,
    [params.paymentId, params.updatedAt],
  );
  return true;
}

export async function listPaymentCreationReservationsForSweep(
  db: PgQueryable,
  params: Readonly<{ staleBefore: string; limit?: number }>,
): Promise<string[]> {
  const limit = Math.max(1, Math.min(params.limit ?? 100, 500));
  const hasNoPaymentStream = `NOT EXISTS (
    SELECT 1 FROM event_store_streams AS stream
    WHERE stream.stream_id = 'payments.payment-' || reservation.payment_id AND stream.current_version > 0
  )`;
  const result = await db.query<{ payment_id: string }>(
    `SELECT payment_id FROM (
       (SELECT reservation.payment_id, reservation.created_at AS eligible_at
        FROM payments_payment_creation_reservations AS reservation
        WHERE creation_protocol IS NOT NULL AND status = 'active' AND created_at < $1
          AND ${hasNoPaymentStream}
        ORDER BY created_at, payment_id LIMIT $2)
       UNION ALL
       (SELECT reservation.payment_id, reservation.updated_at AS eligible_at
        FROM payments_payment_creation_reservations AS reservation
        WHERE creation_protocol IS NOT NULL AND status = 'failed' AND release_pending IS TRUE
          AND ${hasNoPaymentStream}
        ORDER BY updated_at, payment_id LIMIT $2)
     ) AS candidates
     ORDER BY eligible_at, payment_id LIMIT $2`,
    [params.staleBefore, limit],
  );
  return result.rows.map((row) => row.payment_id);
}

/** Call inside the same transaction as the marked creation or sweep decision. */
export async function lockMarkedPaymentCreationReservation(db: PgQueryable, paymentId: string) {
  const result = await db.query<
    Pick<PaymentCreationReservationRow, "status" | "buyer_account_id" | "created_at"> & {
      release_pending: boolean | null;
    }
  >(
    `SELECT status, buyer_account_id, created_at, release_pending
     FROM payments_payment_creation_reservations
     WHERE payment_id = $1 AND creation_protocol IS NOT NULL
     FOR UPDATE`,
    [paymentId],
  );
  return result.rows[0] ?? null;
}

export async function recordReservationHoldIntent(
  db: PgQueryable,
  params: Readonly<{ paymentId: string; intendedAt?: string }>,
): Promise<boolean> {
  // UPDATE takes the same row lock and rechecks active status after any concurrent sweep commits.
  const result = await db.query(
    `UPDATE payments_payment_creation_reservations
     SET hold_intent_at = COALESCE(hold_intent_at, $2)
     WHERE payment_id = $1 AND status = 'active' AND creation_protocol IS NOT NULL
     RETURNING payment_id`,
    [params.paymentId, params.intendedAt ?? new Date().toISOString()],
  );
  return result.rows.length > 0;
}

/** The caller holds the reservation lock and has verified that the Payment stream is empty. */
export async function failMarkedPaymentCreationReservation(db: PgQueryable, paymentId: string) {
  const result = await db.query<{ release_pending: boolean | null }>(
    `UPDATE payments_payment_creation_reservations
     SET status = 'failed', release_pending = CASE WHEN hold_intent_at IS NOT NULL THEN TRUE END, updated_at = now()
     WHERE payment_id = $1 AND status = 'active' AND creation_protocol IS NOT NULL
     RETURNING release_pending`,
    [paymentId],
  );
  return result.rows[0]?.release_pending === true;
}

export async function recordReservationHoldCleanup(
  db: PgQueryable,
  params: Readonly<{ paymentId: string; acknowledged: boolean }>,
): Promise<number | null> {
  const result = await db.query<{ release_failures: number }>(
    `UPDATE payments_payment_creation_reservations
     SET release_pending = CASE WHEN $2 THEN NULL ELSE TRUE END,
         release_failures = CASE WHEN $2 THEN release_failures ELSE LEAST(release_failures + 1, 3) END,
         updated_at = now()
     WHERE payment_id = $1 AND status = 'failed' AND creation_protocol IS NOT NULL AND release_pending IS TRUE
     RETURNING release_failures`,
    [params.paymentId, params.acknowledged],
  );
  return result.rows[0]?.release_failures ?? null;
}

export async function listSavedCheckoutInstruments(
  db: PgQueryable,
  accountId: string,
): Promise<SavedCheckoutInstrumentRow[]> {
  const result = await db.query<SavedCheckoutInstrumentRow>(
    `SELECT
       instrument_id,
       account_id,
       agent_grant_id,
       payment_method_category,
       provider,
       provider_customer_reference,
       provider_reference,
       provider_fingerprint,
       display_label,
       confirmation_experience,
       is_default,
       readiness,
       allow_redisplay,
       consent_id,
       consent_text,
       removed_at,
       created_at,
       updated_at
     FROM payments_saved_checkout_instruments
     WHERE account_id = $1
     ORDER BY is_default DESC, readiness ASC, updated_at DESC, instrument_id ASC`,
    [accountId],
  );

  return result.rows;
}

export async function getSavedCheckoutInstrument(
  db: PgQueryable,
  params: Readonly<{ accountId: string; instrumentId: string }>,
): Promise<SavedCheckoutInstrumentRow | null> {
  const result = await db.query<SavedCheckoutInstrumentRow>(
    `SELECT
       instrument_id,
       account_id,
       agent_grant_id,
       payment_method_category,
       provider,
       provider_customer_reference,
       provider_reference,
       provider_fingerprint,
       display_label,
       confirmation_experience,
       is_default,
       readiness,
       allow_redisplay,
       consent_id,
       consent_text,
       removed_at,
       created_at,
       updated_at
     FROM payments_saved_checkout_instruments
     WHERE account_id = $1
       AND instrument_id = $2`,
    [params.accountId, params.instrumentId],
  );

  return result.rows[0] ?? null;
}

export async function getSavedCheckoutInstrumentByProviderReference(
  db: PgQueryable,
  params: Readonly<{ provider: string; providerReference: string }>,
): Promise<SavedCheckoutInstrumentRow | null> {
  const result = await db.query<SavedCheckoutInstrumentRow>(
    `SELECT
       instrument_id,
       account_id,
       agent_grant_id,
       payment_method_category,
       provider,
       provider_customer_reference,
       provider_reference,
       provider_fingerprint,
       display_label,
       confirmation_experience,
       is_default,
       readiness,
       allow_redisplay,
       consent_id,
       consent_text,
       removed_at,
       created_at,
       updated_at
     FROM payments_saved_checkout_instruments
     WHERE provider = $1
       AND provider_reference = $2`,
    [params.provider, params.providerReference],
  );

  return result.rows[0] ?? null;
}

export async function listSavedCheckoutInstrumentsForAgentGrant(
  db: PgQueryable,
  params: Readonly<{ accountId: string; agentGrantId: string; revokedAt?: string; afterInstrumentId?: string }>,
): Promise<SavedCheckoutInstrumentRow[]> {
  const result = await db.query<SavedCheckoutInstrumentRow>(
    `SELECT
       instrument_id,
       account_id,
       agent_grant_id,
       payment_method_category,
       provider,
       provider_customer_reference,
       provider_reference,
       provider_fingerprint,
       display_label,
       confirmation_experience,
       is_default,
       readiness,
       allow_redisplay,
       consent_id,
       consent_text,
       removed_at,
       created_at,
       updated_at
     FROM payments_saved_checkout_instruments
     WHERE account_id = $1
       AND agent_grant_id = $2
       ${
         params.revokedAt
           ? `AND (readiness <> 'removed' OR removed_at = $3::timestamptz OR (removed_at IS NULL AND is_default))
       AND instrument_id > $4 ORDER BY instrument_id ASC LIMIT 500`
           : "AND readiness <> 'removed' ORDER BY updated_at ASC, instrument_id ASC"
       }`,
    params.revokedAt
      ? [params.accountId, params.agentGrantId, params.revokedAt, params.afterInstrumentId ?? ""]
      : [params.accountId, params.agentGrantId],
  );

  return result.rows;
}

export async function removeSavedCheckoutInstrumentForAgentGrant(
  db: PgQueryable,
  params: Readonly<{ accountId: string; agentGrantId: string; instrumentId: string; revokedAt: string }>,
): Promise<boolean> {
  const result = await db.query(
    `WITH removed AS (
       UPDATE payments_saved_checkout_instruments
       SET readiness = 'removed', is_default = false,
           removed_at = COALESCE(removed_at, $3::timestamptz), updated_at = $3::timestamptz
       WHERE account_id = $1 AND instrument_id = $2 AND agent_grant_id = $4
         AND (readiness <> 'removed' OR removed_at = $3::timestamptz OR (removed_at IS NULL AND is_default))
       RETURNING instrument_id
     ), audited AS (
       INSERT INTO payments_saved_checkout_instrument_audit
         (audit_id, instrument_id, account_id, action, reason, performed_by_account_id, created_at)
       SELECT $5, instrument_id, $1, 'agent-grant-revoked', $4, $1, $3::timestamptz FROM removed
       ON CONFLICT (audit_id) DO NOTHING
     ) SELECT instrument_id FROM removed`,
    [
      params.accountId,
      params.instrumentId,
      params.revokedAt,
      params.agentGrantId,
      `audit_agent_grant_revoked_${params.agentGrantId}_${params.instrumentId}`,
    ],
  );
  return result.rows.length === 1;
}

export async function recordRevokedAgentGrant(
  db: PgQueryable,
  params: Readonly<{ accountId: string; agentGrantId: string; revokedAt: string }>,
) {
  await db.query(
    `INSERT INTO payments_revoked_agent_grants (
       account_id,
       agent_grant_id,
       revoked_at
     ) VALUES ($1, $2, $3)
     ON CONFLICT (account_id, agent_grant_id) DO UPDATE
     SET revoked_at = LEAST(payments_revoked_agent_grants.revoked_at, EXCLUDED.revoked_at)`,
    [params.accountId, params.agentGrantId, params.revokedAt],
  );
}

/**
 * Names the grant on the account's methods that its setups saved, when the row names none. A method
 * belongs to the agent of its latest setup that had one, found by the consent the row or its audit
 * keeps. Run it with the account's lock, before listing the grant's methods.
 */
export async function assignSavedCheckoutInstrumentsToSetupGrant(
  db: PgQueryable,
  params: Readonly<{ accountId: string; agentGrantId: string }>,
) {
  await db.query(
    `UPDATE payments_saved_checkout_instruments AS instrument
     SET agent_grant_id = $2
     WHERE instrument.account_id = $1
       AND instrument.agent_grant_id IS NULL
       AND instrument.readiness <> 'removed'
       AND $2 = (
         SELECT setup.agent_grant_id
         FROM payments_saved_checkout_setup_sessions AS setup
         WHERE setup.account_id = $1
           AND setup.agent_grant_id IS NOT NULL
           AND (
             setup.consent_id = instrument.consent_id
             OR EXISTS (
               SELECT 1
               FROM payments_saved_checkout_instrument_audit AS audit
               WHERE audit.account_id = $1
                 AND audit.instrument_id = instrument.instrument_id
                 AND audit.action IN ('setup-completed', 'setup-webhook-saved')
                 AND audit.reason = setup.consent_id
             )
           )
         ORDER BY setup.completed_at DESC NULLS LAST, setup.created_at DESC, setup.setup_reference_id DESC
         LIMIT 1
       )`,
    [params.accountId, params.agentGrantId],
  );
}

export async function getRevokedAgentGrant(
  db: PgQueryable,
  params: Readonly<{ accountId: string; agentGrantId: string }>,
): Promise<Readonly<{ account_id: string; agent_grant_id: string; revoked_at: string }> | null> {
  const result = await db.query<{ account_id: string; agent_grant_id: string; revoked_at: string }>(
    `SELECT account_id, agent_grant_id, revoked_at
     FROM payments_revoked_agent_grants
     WHERE account_id = $1
       AND agent_grant_id = $2`,
    [params.accountId, params.agentGrantId],
  );

  return result.rows[0] ?? null;
}

export async function getProviderCustomer(
  db: PgQueryable,
  params: Readonly<{ accountId: string; provider: string }>,
): Promise<ProviderCustomerRow | null> {
  const result = await db.query<ProviderCustomerRow>(
    `SELECT
       account_id,
       provider,
       provider_customer_reference,
       display_name,
       email,
       created_at,
       updated_at
     FROM payments_provider_customers
     WHERE account_id = $1
       AND provider = $2`,
    [params.accountId, params.provider],
  );

  return result.rows[0] ?? null;
}

export async function upsertProviderCustomer(
  db: PgQueryable,
  customer: Readonly<{
    accountId: string;
    provider: string;
    providerCustomerReference: string;
    displayName?: string | null;
    email?: string | null;
    timestamp?: string;
  }>,
): Promise<ProviderCustomerRow> {
  const timestamp = customer.timestamp ?? new Date().toISOString();
  const result = await db.query<ProviderCustomerRow>(
    `INSERT INTO payments_provider_customers (
       account_id,
       provider,
       provider_customer_reference,
       display_name,
       email,
       created_at,
       updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $6)
     ON CONFLICT (account_id, provider) DO UPDATE
     SET provider_customer_reference = EXCLUDED.provider_customer_reference,
         display_name = COALESCE(EXCLUDED.display_name, payments_provider_customers.display_name),
         email = COALESCE(EXCLUDED.email, payments_provider_customers.email),
         updated_at = EXCLUDED.updated_at
     RETURNING
       account_id,
       provider,
       provider_customer_reference,
       display_name,
       email,
       created_at,
       updated_at`,
    [
      customer.accountId,
      customer.provider,
      customer.providerCustomerReference,
      customer.displayName ?? null,
      customer.email ?? null,
      timestamp,
    ],
  );

  return result.rows[0]!;
}

export async function upsertSavedCheckoutInstrument(
  db: PgQueryable,
  instrument: Readonly<{
    instrumentId: string;
    accountId: string;
    agentGrantId?: string | null;
    paymentMethodCategory: "card" | "bank-account" | "platform-credit";
    provider: string;
    providerCustomerReference?: string | null;
    providerReference: string;
    providerFingerprint?: string | null;
    displayLabel: string;
    confirmationExperience: "trusted-payment-step" | "off-session-token";
    readiness: "ready" | "setup-required" | "removed";
    allowRedisplay?: "always" | "limited" | "unspecified";
    consentId?: string | null;
    consentText?: string | null;
    isDefault?: boolean;
    removedAt?: string | null;
    timestamp?: string;
  }>,
): Promise<SavedCheckoutInstrumentRow> {
  const timestamp = instrument.timestamp ?? new Date().toISOString();
  const result = await db.query<SavedCheckoutInstrumentRow>(
    `WITH cleared_default AS (
       UPDATE payments_saved_checkout_instruments
       SET is_default = false,
           updated_at = $17
       WHERE account_id = $2
          AND $15 = true
     )
     INSERT INTO payments_saved_checkout_instruments (
       instrument_id,
       account_id,
       agent_grant_id,
       payment_method_category,
       provider,
       provider_customer_reference,
       provider_reference,
       provider_fingerprint,
       display_label,
       confirmation_experience,
       readiness,
       allow_redisplay,
       consent_id,
       consent_text,
       is_default,
       removed_at,
       created_at,
       updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $17)
     ON CONFLICT (provider, provider_reference) DO UPDATE
     SET account_id = EXCLUDED.account_id,
         agent_grant_id = EXCLUDED.agent_grant_id,
         payment_method_category = EXCLUDED.payment_method_category,
         provider_customer_reference = EXCLUDED.provider_customer_reference,
         provider_fingerprint = EXCLUDED.provider_fingerprint,
         display_label = EXCLUDED.display_label,
         confirmation_experience = EXCLUDED.confirmation_experience,
         readiness = EXCLUDED.readiness,
         allow_redisplay = EXCLUDED.allow_redisplay,
         consent_id = COALESCE(EXCLUDED.consent_id, payments_saved_checkout_instruments.consent_id),
         consent_text = COALESCE(EXCLUDED.consent_text, payments_saved_checkout_instruments.consent_text),
         is_default = EXCLUDED.is_default,
         removed_at = EXCLUDED.removed_at,
         updated_at = EXCLUDED.updated_at
     RETURNING
       instrument_id,
       account_id,
       agent_grant_id,
       payment_method_category,
       provider,
       provider_customer_reference,
       provider_reference,
       provider_fingerprint,
       display_label,
       confirmation_experience,
       is_default,
       readiness,
       allow_redisplay,
       consent_id,
       consent_text,
       removed_at,
       created_at,
       updated_at`,
    [
      instrument.instrumentId,
      instrument.accountId,
      instrument.agentGrantId ?? null,
      instrument.paymentMethodCategory,
      instrument.provider,
      instrument.providerCustomerReference ?? null,
      instrument.providerReference,
      instrument.providerFingerprint ?? null,
      instrument.displayLabel,
      instrument.confirmationExperience,
      instrument.readiness,
      instrument.allowRedisplay ?? "unspecified",
      instrument.consentId ?? null,
      instrument.consentText ?? null,
      Boolean(instrument.isDefault),
      instrument.removedAt ?? null,
      timestamp,
    ],
  );

  return result.rows[0]!;
}

export async function setSavedCheckoutInstrumentDefault(
  db: PgQueryable,
  params: Readonly<{ accountId: string; instrumentId: string; timestamp?: string }>,
) {
  const timestamp = params.timestamp ?? new Date().toISOString();
  await db.query(
    `UPDATE payments_saved_checkout_instruments
     SET is_default = instrument_id = $2,
         updated_at = $3
     WHERE account_id = $1
       AND readiness <> 'removed'`,
    [params.accountId, params.instrumentId, timestamp],
  );
}

export async function markSavedCheckoutInstrumentRemoved(
  db: PgQueryable,
  params: Readonly<{ accountId: string; instrumentId: string; timestamp?: string }>,
) {
  const timestamp = params.timestamp ?? new Date().toISOString();
  await db.query(
    `UPDATE payments_saved_checkout_instruments
     SET readiness = 'removed',
         is_default = false,
         removed_at = $3,
         updated_at = $3
     WHERE account_id = $1
       AND instrument_id = $2`,
    [params.accountId, params.instrumentId, timestamp],
  );
}

export async function recordSavedCheckoutInstrumentAudit(
  db: PgQueryable,
  audit: Readonly<{
    auditId: string;
    instrumentId: string;
    accountId: string;
    action: string;
    reason?: string | null;
    performedByAccountId?: string | null;
    createdAt?: string;
  }>,
) {
  await db.query(
    `INSERT INTO payments_saved_checkout_instrument_audit (
       audit_id,
       instrument_id,
       account_id,
       action,
       reason,
       performed_by_account_id,
       created_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (audit_id) DO NOTHING`,
    [
      audit.auditId,
      audit.instrumentId,
      audit.accountId,
      audit.action,
      audit.reason ?? null,
      audit.performedByAccountId ?? null,
      audit.createdAt ?? new Date().toISOString(),
    ],
  );
}

export async function recordSavedCheckoutSetupSession(
  db: PgQueryable,
  session: Readonly<{
    setupReferenceId: string;
    accountId: string;
    agentGrantId?: string | null;
    provider: string;
    providerCustomerReference: string;
    processorSetupReference: string;
    processorClientSecret?: string | null;
    processorRedirectUrl?: string | null;
    processorStatus: string;
    consentId: string;
    consentText: string;
    timestamp?: string;
  }>,
): Promise<SavedCheckoutSetupSessionRow> {
  const timestamp = session.timestamp ?? new Date().toISOString();
  const result = await db.query<SavedCheckoutSetupSessionRow>(
    `INSERT INTO payments_saved_checkout_setup_sessions (
       setup_reference_id,
       account_id,
       agent_grant_id,
       provider,
       provider_customer_reference,
       processor_setup_reference,
       processor_client_secret,
       processor_redirect_url,
       processor_status,
       consent_id,
       consent_text,
       created_at,
       updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12)
     ON CONFLICT (setup_reference_id) DO UPDATE
     SET processor_setup_reference = EXCLUDED.processor_setup_reference,
         processor_client_secret = EXCLUDED.processor_client_secret,
         processor_redirect_url = EXCLUDED.processor_redirect_url,
         processor_status = EXCLUDED.processor_status,
         agent_grant_id = EXCLUDED.agent_grant_id,
         updated_at = EXCLUDED.updated_at
     RETURNING *`,
    [
      session.setupReferenceId,
      session.accountId,
      session.agentGrantId ?? null,
      session.provider,
      session.providerCustomerReference,
      session.processorSetupReference,
      session.processorClientSecret ?? null,
      session.processorRedirectUrl ?? null,
      session.processorStatus,
      session.consentId,
      session.consentText,
      timestamp,
    ],
  );

  return result.rows[0]!;
}

export async function getSavedCheckoutSetupSessionByProcessorReference(
  db: PgQueryable,
  processorSetupReference: string,
): Promise<SavedCheckoutSetupSessionRow | null> {
  const result = await db.query<SavedCheckoutSetupSessionRow>(
    `SELECT *
     FROM payments_saved_checkout_setup_sessions
     WHERE processor_setup_reference = $1`,
    [processorSetupReference],
  );

  return result.rows[0] ?? null;
}

export async function getSavedCheckoutSetupSessionBySetupReference(
  db: PgQueryable,
  setupReferenceId: string,
): Promise<SavedCheckoutSetupSessionRow | null> {
  const result = await db.query<SavedCheckoutSetupSessionRow>(
    `SELECT *
     FROM payments_saved_checkout_setup_sessions
     WHERE setup_reference_id = $1`,
    [setupReferenceId],
  );

  return result.rows[0] ?? null;
}

export async function completeSavedCheckoutSetupSession(
  db: PgQueryable,
  params: Readonly<{ processorSetupReference: string; processorStatus: string; completedAt?: string }>,
) {
  const timestamp = params.completedAt ?? new Date().toISOString();
  await db.query(
    `UPDATE payments_saved_checkout_setup_sessions
     SET processor_status = $2,
         completed_at = COALESCE(completed_at, $3),
         updated_at = $3
     WHERE processor_setup_reference = $1`,
    [params.processorSetupReference, params.processorStatus, timestamp],
  );
}

export async function listPaymentProviderEvents(
  db: PgQueryable,
  params: Readonly<{
    providerName: string;
    providerObjectReference: string | null;
    internalPaymentId?: string | null;
    limit?: number;
  }>,
): Promise<PaymentProviderEventRow[]> {
  const limit = Math.max(1, Math.min(params.limit ?? 25, 100));
  const result = await db.query<PaymentProviderEventRow>(
    `SELECT
       provider_event_id,
       provider_name,
       event_kind,
       provider_object_reference,
       received_at
     FROM payments_provider_webhook_events
     WHERE provider_name = $1
       AND (
         provider_object_reference = $2
         OR provider_object_reference = $3
       )
     ORDER BY received_at ASC, provider_event_id ASC
     LIMIT $4`,
    [
      params.providerName,
      params.providerObjectReference,
      params.internalPaymentId ?? params.providerObjectReference,
      limit,
    ],
  );

  return result.rows;
}

export async function recordPaymentProviderIdempotencyKey(
  db: PgQueryable,
  entry: Readonly<{
    operationKey: string;
    providerName: string;
    operationKind: string;
    accountId?: string | null;
    providerObjectReference?: string | null;
    idempotencyKey: string;
    createdAt?: string;
  }>,
) {
  await db.query(
    `INSERT INTO payments_provider_idempotency_keys (
       operation_key,
       provider_name,
       operation_kind,
       account_id,
       provider_object_reference,
       idempotency_key,
       created_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (operation_key) DO UPDATE
     SET provider_name = EXCLUDED.provider_name,
         operation_kind = EXCLUDED.operation_kind,
         account_id = EXCLUDED.account_id,
         provider_object_reference = EXCLUDED.provider_object_reference,
         idempotency_key = EXCLUDED.idempotency_key`,
    [
      entry.operationKey,
      entry.providerName,
      entry.operationKind,
      entry.accountId ?? null,
      entry.providerObjectReference ?? null,
      entry.idempotencyKey,
      entry.createdAt ?? new Date().toISOString(),
    ],
  );
}

export async function recordPaymentProviderOperationPending(
  db: PgQueryable,
  operation: Readonly<{
    operationKey: string;
    providerName: string;
    operationKind: string;
    accountId?: string | null;
    paymentId?: string | null;
    idempotencyKey: string;
    createdAt?: string;
    creationProtocol?: "record-before-send";
  }>,
) {
  const timestamp = operation.createdAt ?? new Date().toISOString();
  await db.query(
    `INSERT INTO payments_provider_operations (
       operation_key,
       provider_name,
       operation_kind,
       account_id,
       payment_id,
       idempotency_key,
       status,
       created_at,
       updated_at,
       creation_protocol
     ) VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7, $7, $8)
     ON CONFLICT (operation_key) DO UPDATE
     SET provider_name = EXCLUDED.provider_name,
         operation_kind = EXCLUDED.operation_kind,
         account_id = EXCLUDED.account_id,
         payment_id = EXCLUDED.payment_id,
         idempotency_key = EXCLUDED.idempotency_key,
         updated_at = EXCLUDED.updated_at`,
    [
      operation.operationKey,
      operation.providerName,
      operation.operationKind,
      operation.accountId ?? null,
      operation.paymentId ?? null,
      operation.idempotencyKey,
      timestamp,
      operation.creationProtocol ?? null,
    ],
  );
}

/**
 * Provider operations that are recorded in the transaction that decides them and submitted only
 * after it commits. Reconciliation claims each one before it submits it again.
 */
export const webhookProviderOperationKinds = ["early-fraud-refund", "revoked-grant-detach", "refund-effect"] as const;

export type PaymentCreationClaim = Readonly<{
  operation_key: string;
  payment_id: string;
  owner_id: string;
  claim_expires_at: string | Date;
  inline_dispatched_at: string | Date | null;
  creation_replay_blocked_at: string | Date | null;
  idempotency_key: string;
  provider_name: string;
  operation_kind: string;
}>;

export async function recordRequestPaymentCreationClaim(db: PgQueryable, operationKey: string, ownerId: string) {
  await db.query(
    `INSERT INTO payments_work_claims (work_kind, entity_id, owner_id, claim_expires_at, attempts, updated_at)
     VALUES ('payment-creation', $1, $2, clock_timestamp() + interval '60 seconds', 1, clock_timestamp())`,
    [operationKey, ownerId],
  );
}

export async function claimPaymentCreations(
  db: PgQueryable,
  ownerId: string,
  limit?: number,
  ttlMs = 120_000,
  excludedOperationKeys: readonly string[] = [],
) {
  const result = await db.query<Pick<PaymentCreationClaim, "operation_key" | "payment_id">>(
    `WITH candidates AS (
       SELECT operation.operation_key
       FROM payments_provider_operations AS operation
       JOIN payments_work_claims AS claim ON claim.entity_id = operation.operation_key
         AND claim.work_kind = 'payment-creation'
       WHERE operation.creation_protocol = 'record-before-send' AND operation.status = 'pending'
         AND claim.claim_expires_at <= clock_timestamp()
         AND operation.operation_key <> ALL($4::text[])
       ORDER BY claim.claim_expires_at, operation.operation_key
       LIMIT $2 FOR UPDATE OF claim SKIP LOCKED
     ), claimed AS (
       UPDATE payments_work_claims AS claim
       SET owner_id = $1, claim_expires_at = clock_timestamp() + $3::double precision * interval '1 millisecond',
           attempts = attempts + 1, updated_at = clock_timestamp()
       FROM candidates WHERE claim.work_kind = 'payment-creation' AND claim.entity_id = candidates.operation_key
       RETURNING claim.entity_id
     )
     SELECT operation_key, payment_id FROM payments_provider_operations
     WHERE operation_key IN (SELECT entity_id FROM claimed)`,
    [ownerId, Math.max(1, Math.min(limit ?? 100, 500)), ttlMs, excludedOperationKeys],
  );
  return result.rows;
}

export async function lockPaymentCreationClaim(db: PgQueryable, operationKey: string, ownerId: string) {
  const result = await db.query<PaymentCreationClaim>(
    `SELECT operation.operation_key, operation.payment_id, operation.idempotency_key, operation.provider_name,
            operation.operation_kind, operation.inline_dispatched_at, operation.creation_replay_blocked_at,
            claim.owner_id, claim.claim_expires_at
     FROM payments_provider_operations AS operation
     JOIN payments_work_claims AS claim ON claim.entity_id = operation.operation_key
       AND claim.work_kind = 'payment-creation'
     WHERE operation.operation_key = $1 AND claim.owner_id = $2 AND claim.claim_expires_at > clock_timestamp()
       AND operation.creation_protocol = 'record-before-send' AND operation.status = 'pending'
     FOR UPDATE OF claim`,
    [operationKey, ownerId],
  );
  return result.rows[0] ?? null;
}

export async function markInlinePaymentDispatched(db: PgQueryable, operationKey: string) {
  const result = await db.query(
    `UPDATE payments_provider_operations SET inline_dispatched_at = clock_timestamp()
     WHERE operation_key = $1 AND status = 'pending' AND inline_dispatched_at IS NULL RETURNING operation_key`,
    [operationKey],
  );
  return result.rows.length === 1;
}

export async function blockPaymentCreationReplay(
  db: PgQueryable,
  attempt: Readonly<{ operationKey: string; paymentId: string; wireKey: string }>,
) {
  await db.query(
    `UPDATE payments_provider_operations SET creation_replay_blocked_at = clock_timestamp()
     WHERE operation_key = $1 AND payment_id = $2 AND idempotency_key = $3
       AND creation_protocol = 'record-before-send' AND status = 'pending' AND creation_replay_blocked_at IS NULL`,
    [attempt.operationKey, attempt.paymentId, attempt.wireKey],
  );
}

export async function finishPaymentCreationRun(
  db: PgQueryable,
  operationKey: string,
  outcome: "succeeded" | "failed" | "retry",
  reference: string | null,
) {
  const result = await db.query<{ creation_failures: number }>(
    `UPDATE payments_provider_operations SET
       status = CASE WHEN $2 = 'retry' THEN status ELSE $2 END,
       provider_object_reference = $3,
       creation_failures = CASE WHEN $2 = 'retry' THEN LEAST(3, creation_failures + 1) ELSE creation_failures END,
       completed_at = CASE WHEN $2 = 'retry' THEN NULL ELSE clock_timestamp() END,
       updated_at = clock_timestamp()
     WHERE operation_key = $1 AND status = 'pending' RETURNING creation_failures`,
    [operationKey, outcome, reference],
  );
  await db.query(
    `UPDATE payments_work_claims SET claim_expires_at = clock_timestamp()
     WHERE work_kind = 'payment-creation' AND entity_id = $1`,
    [operationKey],
  );
  return result.rows[0]?.creation_failures ?? 0;
}

/**
 * Marks an operation that only a release able to submit it may select. A release from before the
 * operation's kind existed reads only unmarked operations, so it leaves these alone.
 */
export const RESERVE_BEFORE_SEND_PROTOCOL = "reserve-before-send";

export async function enqueueWebhookProviderOperation(
  db: PgQueryable,
  operation: Readonly<{
    key: string;
    kind: (typeof webhookProviderOperationKinds)[number];
    providerName: string;
    accountId: string;
    paymentId?: string;
    targetReference: string;
    creationProtocol?: typeof RESERVE_BEFORE_SEND_PROTOCOL;
  }>,
) {
  await db.query(
    `INSERT INTO payments_provider_operations (
       operation_key, provider_name, operation_kind, account_id, payment_id, idempotency_key,
       provider_object_reference, status, created_at, updated_at, creation_protocol
     ) VALUES ($1, $2, $3, $4, $5, $1, $6, 'pending', now(), now(), $7)
     ON CONFLICT (operation_key) DO NOTHING`,
    [
      operation.key,
      operation.providerName,
      operation.kind,
      operation.accountId,
      operation.paymentId ?? null,
      operation.targetReference,
      operation.creationProtocol ?? null,
    ],
  );
  return operation.key;
}

export async function getPaymentProviderOperationStatus(
  db: PgQueryable,
  operationKey: string,
): Promise<PaymentProviderOperationRow["status"] | null> {
  const result = await db.query<Pick<PaymentProviderOperationRow, "status">>(
    `SELECT status FROM payments_provider_operations WHERE operation_key = $1`,
    [operationKey],
  );
  return result.rows[0]?.status ?? null;
}

export async function recordPaymentProviderOperationSucceeded(
  db: PgQueryable,
  operation: Readonly<{
    operationKey: string;
    providerObjectReference: string;
    completedAt?: string;
  }>,
) {
  const timestamp = operation.completedAt ?? new Date().toISOString();
  // An operation that is reserved before it is sent ends once; a late answer does not reopen it.
  await db.query(
    `UPDATE payments_provider_operations
     SET status = 'succeeded',
         provider_object_reference = $2,
         error_message = NULL,
         completed_at = $3,
         updated_at = $3
     WHERE operation_key = $1
       AND (status = 'pending' OR operation_kind <> ALL($4::text[]))`,
    [operation.operationKey, operation.providerObjectReference, timestamp, webhookProviderOperationKinds],
  );
}

/**
 * Puts off the next submission of a reserved operation after one that did not complete: five
 * minutes at first, doubling each time, an hour at most. It also moves the operation behind the
 * ones that have waited longer.
 */
export async function deferWebhookProviderOperationRetry(
  db: PgQueryable,
  operation: Readonly<{ operationKey: string; errorMessage: string }>,
) {
  await db.query(
    `UPDATE payments_work_claims
     SET claim_expires_at = now() + LEAST(
           interval '60 minutes',
           interval '5 minutes' * power(2, LEAST(GREATEST(attempts, 1), 8) - 1)
         ),
         last_error = $2,
         updated_at = now()
     WHERE work_kind = 'payment-webhook-effect'
       AND entity_id = $1`,
    [operation.operationKey, operation.errorMessage.slice(0, 500)],
  );
  await db.query(
    `UPDATE payments_provider_operations
     SET updated_at = now()
     WHERE operation_key = $1
       AND status = 'pending'`,
    [operation.operationKey],
  );
}

/** Hands back operations a reconciliation pass claimed and could not reach, without counting an attempt. */
export async function releaseProviderOperationClaims(
  db: PgQueryable,
  claims: Readonly<{ operationKeys: readonly string[]; ownerId: string }>,
) {
  if (claims.operationKeys.length === 0) return;
  await db.query(
    `UPDATE payments_work_claims
     SET claim_expires_at = now(),
         attempts = GREATEST(attempts - 1, 0),
         updated_at = now()
     WHERE entity_id = ANY($1::text[])
       AND owner_id = $2
       AND work_kind IN ('payment-webhook-effect', 'payment-provider-operation-reconciliation')`,
    [claims.operationKeys, claims.ownerId],
  );
}

const refundEffectOperationColumns = `operation_key, provider_name, operation_kind, account_id, payment_id, idempotency_key,
            status, provider_object_reference, error_message, created_at, updated_at, completed_at`;

/** The provider operation that submits a refund reserved by a refund effect. `lock` holds its row for the transaction. */
export async function getRefundEffectOperation(
  db: PgQueryable,
  operationKey: string,
  options: Readonly<{ lock?: boolean }> = {},
): Promise<PaymentProviderOperationRow | null> {
  const result = await db.query<PaymentProviderOperationRow>(
    `SELECT ${refundEffectOperationColumns}
     FROM payments_provider_operations
     WHERE operation_key = $1
       AND operation_kind = 'refund-effect'${options.lock ? "\n     FOR UPDATE" : ""}`,
    [operationKey],
  );
  return result.rows[0] ?? null;
}

/** One parked refund, or the parked refunds a capped list left out, as a reconciliation pass reports it. */
export type ParkedRefundAttention = Readonly<{
  payment_id: string | null;
  operation_key: string | null;
  reason: string;
}>;

/**
 * Refunds that stopped being submitted and wait for an operator, oldest first. The list is capped;
 * `unlisted` says how many more are waiting when it was cut short, so none goes unreported.
 */
export async function listParkedRefundEffectOperations(
  db: PgQueryable,
  limit = 100,
): Promise<Readonly<{ listed: readonly ParkedRefundAttention[]; unlisted: ParkedRefundAttention | null }>> {
  const result = await db.query<
    Pick<PaymentProviderOperationRow, "operation_key" | "payment_id" | "error_message"> & { total: number | string }
  >(
    `SELECT operation_key, payment_id, error_message, count(*) OVER () AS total
     FROM payments_provider_operations
     WHERE status = 'failed'
       AND operation_kind = 'refund-effect'
     ORDER BY updated_at ASC, operation_key ASC
     LIMIT $1`,
    [Math.max(1, Math.min(limit, 500))],
  );
  const more = Number(result.rows[0]?.total ?? 0) - result.rows.length;
  return {
    listed: result.rows.map((row) => ({
      payment_id: row.payment_id,
      operation_key: row.operation_key,
      reason: row.error_message ?? "Refund is parked until an operator resumes it.",
    })),
    unlisted:
      more > 0
        ? {
            payment_id: null,
            operation_key: null,
            reason: `${more} more parked ${more === 1 ? "refund is" : "refunds are"} waiting for an operator and ${more === 1 ? "is" : "are"} not listed here.`,
          }
        : null,
  };
}

/** A refund that was handed to the payment processor and is not recorded as issued yet. */
export type UnconfirmedRefundEffectOperation = Readonly<{
  operation_key: string;
  refund_id: string;
  payment_id: string;
  amount: string;
  currency_code: string;
  processor_payment_reference: string | null;
  completed_at: string;
}>;

/**
 * Refunds handed to the processor at least `olderThanMs` ago whose completion is still not recorded
 * here, least recently checked first. `more` says how many were left for a later pass.
 */
export async function listUnconfirmedRefundEffectOperations(
  db: PgQueryable,
  options: Readonly<{ olderThanMs: number; limit: number }>,
): Promise<Readonly<{ operations: readonly UnconfirmedRefundEffectOperation[]; more: number }>> {
  const result = await db.query<UnconfirmedRefundEffectOperation & { total: number | string }>(
    `SELECT operation.operation_key,
            refund.refund_id,
            refund.payment_id,
            refund.amount::text AS amount,
            refund.currency_code,
            payment.processor_payment_reference,
            operation.completed_at,
            count(*) OVER () AS total
     FROM payments_provider_operations operation
     JOIN payments_refund_pages refund
       ON operation.operation_key = 'payments:refund:' || refund.refund_id
     LEFT JOIN payments_payment_pages payment
       ON payment.payment_id = refund.payment_id
     WHERE operation.operation_kind = 'refund-effect'
       AND operation.status = 'succeeded'
       AND operation.completed_at <= now() - ($1::double precision * interval '1 millisecond')
       AND refund.status = 'requested'
     ORDER BY operation.updated_at ASC, operation.operation_key ASC
     LIMIT $2`,
    [options.olderThanMs, Math.max(1, Math.min(options.limit, 100))],
  );
  return {
    operations: result.rows.map(({ total: _total, ...operation }) => operation),
    more: Number(result.rows[0]?.total ?? 0) - result.rows.length,
  };
}

/** Notes that a refund handed to the processor was just checked there, so the ones not checked yet come first next time. */
export async function markRefundEffectOperationChecked(db: PgQueryable, operationKey: string) {
  await db.query(
    `UPDATE payments_provider_operations
     SET updated_at = now()
     WHERE operation_key = $1
       AND operation_kind = 'refund-effect'
       AND status = 'succeeded'`,
    [operationKey],
  );
}

/**
 * Parks a refund's provider operation after the processor accepted the refund and then failed it.
 * The operation points at the payment again, so a resumed submission is sent against the payment.
 */
export async function parkSubmittedRefundEffectOperation(
  db: PgQueryable,
  operation: Readonly<{ operationKey: string; targetReference: string; errorMessage: string; parkedAt: string }>,
) {
  await db.query(
    `UPDATE payments_provider_operations
     SET status = 'failed',
         provider_object_reference = $2,
         error_message = $3,
         completed_at = $4,
         updated_at = $4
     WHERE operation_key = $1
       AND operation_kind = 'refund-effect'
       AND status = 'succeeded'`,
    [operation.operationKey, operation.targetReference, operation.errorMessage, operation.parkedAt],
  );
}

/** Ends a refund's provider operation, pending or parked, once the processor is known to hold the refund. */
export async function completeRefundEffectOperation(
  db: PgQueryable,
  operation: Readonly<{ operationKey: string; providerObjectReference: string; completedAt: string }>,
) {
  await db.query(
    `UPDATE payments_provider_operations
     SET status = 'succeeded',
         provider_object_reference = $2,
         error_message = NULL,
         completed_at = $3,
         updated_at = $3
     WHERE operation_key = $1
       AND operation_kind = 'refund-effect'
       AND status IN ('pending', 'failed')`,
    [operation.operationKey, operation.providerObjectReference, operation.completedAt],
  );
}

/**
 * Puts a parked refund's provider operation back in line for submission under the given processor
 * idempotency key, due at once and with its retry delay starting over. Returns false when it was not parked.
 */
export async function reopenParkedRefundEffectOperation(
  db: PgQueryable,
  operation: Readonly<{ operationKey: string; idempotencyKey: string; reopenedAt: string }>,
): Promise<boolean> {
  const result = await db.query(
    `UPDATE payments_provider_operations
     SET status = 'pending',
         idempotency_key = $2,
         error_message = NULL,
         completed_at = NULL,
         updated_at = $3
     WHERE operation_key = $1
       AND operation_kind = 'refund-effect'
       AND status = 'failed'
     RETURNING operation_key`,
    [operation.operationKey, operation.idempotencyKey, operation.reopenedAt],
  );
  if (result.rows.length === 0) return false;
  await db.query(
    `UPDATE payments_work_claims
     SET claim_expires_at = now(),
         attempts = 0,
         updated_at = now()
     WHERE work_kind = 'payment-webhook-effect'
       AND entity_id = $1`,
    [operation.operationKey],
  );
  return true;
}

export async function recordPaymentProviderOperationFailed(
  db: PgQueryable,
  operation: Readonly<{
    operationKey: string;
    errorMessage: string;
    completedAt?: string;
  }>,
) {
  const timestamp = operation.completedAt ?? new Date().toISOString();
  await db.query(
    `UPDATE payments_provider_operations
     SET status = 'failed',
         error_message = $2,
         completed_at = $3,
         updated_at = $3
     WHERE operation_key = $1
       AND status = 'pending'`,
    [operation.operationKey, operation.errorMessage, timestamp],
  );
}

export async function getPaymentProviderIdempotencyKey(
  db: PgQueryable,
  operationKey: string,
): Promise<PaymentProviderIdempotencyKeyRow | null> {
  const result = await db.query<PaymentProviderIdempotencyKeyRow>(
    `SELECT
       operation_key,
       provider_name,
       operation_kind,
       account_id,
       provider_object_reference,
       idempotency_key,
       created_at
     FROM payments_provider_idempotency_keys
     WHERE operation_key = $1
     LIMIT 1`,
    [operationKey],
  );

  return result.rows[0] ?? null;
}

export async function listPaymentProviderOperationsNeedingReconciliation(
  db: PgQueryable,
  params: Readonly<{ limit?: number; claimOwnerId?: string; claimTtlMs?: number; webhookOperationKey?: string }> = {},
): Promise<PaymentProviderOperationRow[]> {
  const limit = Math.max(1, Math.min(params.limit ?? 100, 500));
  if (params.claimOwnerId) {
    const result = await db.query<PaymentProviderOperationRow>(
      `WITH candidates AS (
         SELECT operation_key,
                CASE WHEN operation_kind = ANY($5::text[]) THEN 'payment-webhook-effect'
                     ELSE 'payment-provider-operation-reconciliation' END AS work_kind
         FROM payments_provider_operations AS operation
         WHERE status = 'pending'
           AND (creation_protocol IS NULL
                OR (creation_protocol = '${RESERVE_BEFORE_SEND_PROTOCOL}' AND operation_kind = ANY($5::text[])))
           AND ($4::text IS NULL OR (operation_key = $4 AND operation_kind = ANY($5::text[])))
           AND (
             (operation_kind <> ALL($5::text[]) AND updated_at < now() - INTERVAL '15 minutes')
             OR (operation_kind = ANY($5::text[]) AND NOT EXISTS (
               SELECT 1 FROM payments_work_claims AS claim
               WHERE claim.work_kind = 'payment-webhook-effect' AND claim.entity_id = operation.operation_key
                 AND claim.claim_expires_at > now()
             ))
           )
         ORDER BY updated_at ASC, operation_key ASC
         LIMIT $1
       ),
       claimed AS (
         INSERT INTO payments_work_claims (
           work_kind,
           entity_id,
           owner_id,
           claim_expires_at,
           attempts,
           updated_at
         )
         SELECT
           work_kind,
           operation_key,
           $2,
           now() + ($3::text || ' milliseconds')::interval,
           1,
           now()
         FROM candidates
         ON CONFLICT (work_kind, entity_id)
         DO UPDATE SET
           owner_id = EXCLUDED.owner_id,
           claim_expires_at = EXCLUDED.claim_expires_at,
           attempts = payments_work_claims.attempts + 1,
           updated_at = EXCLUDED.updated_at
         WHERE payments_work_claims.claim_expires_at <= now()
            OR (payments_work_claims.work_kind <> 'payment-webhook-effect'
                AND payments_work_claims.owner_id = EXCLUDED.owner_id)
         RETURNING entity_id
       )
       SELECT
         operation_key,
         provider_name,
         operation_kind,
         account_id,
         payment_id,
         idempotency_key,
         status,
         provider_object_reference,
         error_message,
         created_at,
         updated_at,
         completed_at
       FROM payments_provider_operations
       WHERE operation_key IN (SELECT entity_id FROM claimed)
       ORDER BY updated_at ASC, operation_key ASC`,
      [
        limit,
        params.claimOwnerId,
        params.claimTtlMs ?? 120_000,
        params.webhookOperationKey ?? null,
        webhookProviderOperationKinds,
      ],
    );

    return result.rows;
  }

  const result = await db.query<PaymentProviderOperationRow>(
    `SELECT
       operation_key,
       provider_name,
       operation_kind,
       account_id,
       payment_id,
       idempotency_key,
       status,
       provider_object_reference,
       error_message,
       created_at,
       updated_at,
       completed_at
     FROM payments_provider_operations
     WHERE status = 'pending'
       AND creation_protocol IS NULL
       AND operation_kind <> ALL($2::text[])
       AND updated_at < NOW() - INTERVAL '15 minutes'
     ORDER BY updated_at ASC, operation_key ASC
     LIMIT $1`,
    [limit, webhookProviderOperationKinds],
  );

  return result.rows;
}

export async function listPaymentProviderIdempotencyKeys(
  db: PgQueryable,
  params: Readonly<{ accountId: string; limit?: number }>,
): Promise<PaymentProviderIdempotencyKeyRow[]> {
  const limit = Math.max(1, Math.min(params.limit ?? 25, 100));
  const result = await db.query<PaymentProviderIdempotencyKeyRow>(
    `SELECT
       operation_key,
       provider_name,
       operation_kind,
       account_id,
       provider_object_reference,
       idempotency_key,
       created_at
     FROM payments_provider_idempotency_keys
     WHERE account_id = $1
     ORDER BY created_at DESC, operation_key DESC
     LIMIT $2`,
    [params.accountId, limit],
  );

  return result.rows;
}

// Pending and failed payments each wait in their own line, longest unchecked first. A pass takes three pending ones for
// every failed one, and either line gets the room the other leaves.
const paymentReconciliationCandidates = `candidates AS (
  SELECT payment_id
  FROM (
    SELECT page.payment_id, page.status,
           row_number() OVER (
             PARTITION BY page.status ORDER BY claim.updated_at ASC NULLS FIRST, page.updated_at, page.payment_id
           ) AS turn
    FROM payments_payment_pages AS page
    LEFT JOIN payments_work_claims AS claim
      ON claim.work_kind = 'payment-reconciliation' AND claim.entity_id = page.payment_id
    WHERE (page.status = 'pending-confirmation' AND page.updated_at < NOW() - INTERVAL '15 minutes')
       OR (page.status = 'failed' AND page.processor_payment_kind <> 'balance-credit')
  ) AS waiting
  ORDER BY CASE status WHEN 'failed' THEN turn * 3 ELSE turn END, status DESC, payment_id
  LIMIT $1
)`;

export async function listPaymentsNeedingReconciliation(
  db: PgQueryable,
  params: Readonly<{ limit?: number; claimOwnerId?: string; claimTtlMs?: number }> = {},
): Promise<PaymentDetailRow[]> {
  const limit = Math.max(1, Math.min(params.limit ?? 100, 500));
  if (params.claimOwnerId) {
    const result = await db.query<PaymentPageRow>(
      `WITH ${paymentReconciliationCandidates},
       claimed AS (
         INSERT INTO payments_work_claims (
           work_kind,
           entity_id,
           owner_id,
           claim_expires_at,
           attempts,
           updated_at
         )
         SELECT
           'payment-reconciliation',
           payment_id,
           $2,
           now() + ($3::text || ' milliseconds')::interval,
           1,
           now()
         FROM candidates
         ON CONFLICT (work_kind, entity_id)
         DO UPDATE SET
           owner_id = EXCLUDED.owner_id,
           claim_expires_at = EXCLUDED.claim_expires_at,
           attempts = payments_work_claims.attempts + 1,
           updated_at = EXCLUDED.updated_at
         WHERE payments_work_claims.claim_expires_at <= now()
            OR payments_work_claims.owner_id = EXCLUDED.owner_id
         RETURNING entity_id
       )
       ${paymentSelect}
       WHERE payment_id IN (SELECT entity_id FROM claimed)
       ORDER BY status DESC, updated_at ASC, payment_id ASC`,
      [limit, params.claimOwnerId, params.claimTtlMs ?? 120_000],
    );

    return result.rows.map(mapPaymentRow);
  }

  const result = await db.query<PaymentPageRow>(
    `WITH ${paymentReconciliationCandidates}
     ${paymentSelect}
     WHERE payment_id IN (SELECT payment_id FROM candidates)
     ORDER BY status DESC, updated_at ASC, payment_id ASC`,
    [limit],
  );

  return result.rows.map(mapPaymentRow);
}

export async function recordPaymentReconciliationRun(
  db: PgQueryable,
  run: Readonly<{
    reconciliationRunId: string;
    kind: string;
    checked: number;
    attention: number;
    status: string;
    summary?: unknown;
    startedAt: string;
    completedAt: string;
  }>,
) {
  await db.query(
    `INSERT INTO payments_reconciliation_runs (
       reconciliation_run_id,
       kind,
       checked_count,
       attention_count,
       status,
       summary,
       started_at,
       completed_at
     ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)
     ON CONFLICT (reconciliation_run_id) DO NOTHING`,
    [
      run.reconciliationRunId,
      run.kind,
      run.checked,
      run.attention,
      run.status,
      JSON.stringify(run.summary ?? {}),
      run.startedAt,
      run.completedAt,
    ],
  );
}

export type PaymentFraudSignal =
  | Readonly<{
      event_id: string;
      kind: "warning" | "review-opened" | "review-closed";
      payment_id: string;
      order_ids: readonly string[];
      received_at: string;
    }>
  /** An event that does not hold what a signal needs. Nothing it holds is passed on. */
  | Readonly<{ event_id: string; kind: "unreadable"; received_at: string | null }>;

const fraudSignalKinds: Readonly<Record<string, "warning" | "review-opened" | "review-closed">> = {
  "payments.payment-fraud-warning-received": "warning",
  "payments.payment-fraud-review-opened": "review-opened",
  "payments.payment-fraud-review-closed": "review-closed",
};

const isFilledText = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

type FraudSignalRow = Readonly<{
  event_id: string;
  event_type: string;
  payment_id: unknown;
  order_ids: unknown;
  occurred_at: Date | string | number;
  place: string | number;
}>;

function toPaymentFraudSignal(row: FraudSignalRow): PaymentFraudSignal {
  const time = new Date(row.occurred_at).getTime();
  const received_at = Number.isNaN(time) ? null : new Date(time).toISOString();
  const kind = fraudSignalKinds[row.event_type];
  const { event_id, payment_id, order_ids } = row;
  return kind && received_at && isFilledText(payment_id) && Array.isArray(order_ids) && order_ids.every(isFilledText)
    ? { event_id, kind, payment_id, order_ids, received_at }
    : { event_id, kind: "unreadable", received_at };
}

/**
 * The processor's fraud signals for staff, newest first: early fraud warnings
 * and closed reviews recorded since `receivedAfter`, and reviews opened since
 * `openReviewAfter` that have not closed. Read from Payments' own events, so a
 * projection replay cannot repeat one. The processor's texts and references and
 * the buyer are left out.
 *
 * It reads at most the newest `perKind` events of each of the three types,
 * plus one that tells whether the reading stopped inside the asked time; then
 * `complete` is false. Each type has its own bound, so many warnings cannot
 * push out a review that is still open.
 */
export async function listPaymentFraudSignals(
  db: PgQueryable,
  params: Readonly<{ receivedAfter: string; openReviewAfter: string; perKind: number }>,
): Promise<Readonly<{ items: readonly PaymentFraudSignal[]; complete: boolean }>> {
  // Each type is written into its own part, so PostgreSQL knows that it is rare and reads it by the type index
  // instead of walking the whole store backwards.
  const newestOfEachKind = Object.keys(fraudSignalKinds)
    .map(
      (eventType) => `(
       SELECT event.*, row_number() OVER (ORDER BY event.global_position DESC) AS place
       FROM event_store_events AS event
       WHERE event.event_type = '${eventType}'
       ORDER BY event.global_position DESC
       LIMIT $3::integer + 1
     )`,
    )
    .join(" UNION ALL ");
  const result = await db.query<FraudSignalRow>(
    `SELECT
       signal.event_id,
       signal.event_type,
       signal.payload -> 'paymentId' AS payment_id,
       signal.payload -> 'orderIds' AS order_ids,
       signal.occurred_at,
       signal.place
     FROM (${newestOfEachKind}) AS signal
     WHERE (
         NOT isfinite(signal.occurred_at)
         OR signal.occurred_at >= CASE signal.event_type
           WHEN 'payments.payment-fraud-review-opened' THEN $2::timestamptz
           ELSE $1::timestamptz
         END
       )
       AND (
         signal.place > $3::integer
         OR signal.event_type <> 'payments.payment-fraud-review-opened'
         OR NOT EXISTS (
           SELECT 1
           FROM event_store_events AS closed
           WHERE closed.stream_id = signal.stream_id
             AND closed.stream_version > signal.stream_version
             AND closed.event_type = 'payments.payment-fraud-review-closed'
             AND closed.payload ->> 'providerReviewId' = signal.payload ->> 'providerReviewId'
         )
       )
     ORDER BY signal.global_position DESC`,
    [params.receivedAfter, params.openReviewAfter, params.perKind],
  );
  const read = result.rows.filter((row) => Number(row.place) <= params.perKind);
  return { items: read.map(toPaymentFraudSignal), complete: read.length === result.rows.length };
}
