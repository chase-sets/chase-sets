import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { AddressSnapshot } from "@chase-sets/primitives/address-snapshot";
import type { VersionSelectedOptionEntry } from "../domain/common";
import {
  toPublicListingEvidenceSnapshotGallery,
  type ListingEvidenceSnapshot,
  type ListingPhotoDelivery,
  type MarketplaceListingPublicGalleryImage,
} from "../../../support/request-support/listing-evidence";

export type OrderingOrderLineRow = Readonly<{
  line_id: string;
  listing_id: string;
  inventory_item_id: string;
  catalog_catalog_item_id: string;
  product_id: string;
  item_title: string;
  item_subtitle: string | null;
  selected_options: readonly VersionSelectedOptionEntry[];
  product_summary: string | null;
  card_variant: string | null;
  unit_price_amount: string;
  quantity: number;
  line_total_amount: string;
  marketplace_sales_fee_percentage_bps: number;
  marketplace_sales_fee_fixed_amount: string;
  marketplace_sales_fee_cap_amount: string | null;
  marketplace_sales_fee_unit_amount: string;
  marketplace_sales_fee_total_amount: string;
  seller_net_unit_amount: string;
  seller_net_total_amount: string;
  listing_evidence_gallery: readonly MarketplaceListingPublicGalleryImage[];
}>;

export type OrderingOrderHoldRow = Readonly<{
  hold_id: string;
  inventory_item_id: string;
  seller_account_id: string;
  quantity: number;
  status: string;
  created_at: string;
  released_at: string | null;
}>;

export type OrderingOrderRefundTimelineRow = Readonly<{
  refund_id: string;
  amount: string | null;
  currency_code: string;
  status: "requested" | "issued" | "failed";
  requested_at: string;
  issued_at: string | null;
  failed_at: string | null;
}>;

export type OrderingOrderSupportMoneyRow = Readonly<{
  support_request_id: string;
  status: string;
  resolution_type: string | null;
  refund_amount: string | null;
  active_hold: boolean;
  opened_at: string;
  resolved_at: string | null;
  released_at: string | null;
}>;

export type OrderingOrderMoneyTimeline = Readonly<{
  refunds: readonly OrderingOrderRefundTimelineRow[];
  support_cases: readonly OrderingOrderSupportMoneyRow[];
  refunded_amount: string;
  currency_code: string;
}>;

export type OrderingOrderListRow = Readonly<{
  order_id: string;
  display_reference: string;
  source_type: string;
  source_reference_id: string | null;
  buyer_account_id: string;
  buyer_display_name: string | null;
  seller_account_id: string;
  seller_display_name: string | null;
  shipping_option: string;
  item_subtotal_amount: string;
  shipping_base_amount: string;
  shipping_discount_amount: string;
  shipping_allowance_amount: string;
  shipping_overage_amount: string;
  protection_amount: string;
  protection_allowance_amount: string;
  protection_overage_amount: string;
  shipping_charge_amount: string;
  sales_tax_amount: string;
  taxable_amount: string;
  tax_jurisdiction_country: string;
  tax_jurisdiction_state: string | null;
  tax_rate_bps: number;
  tax_provider_name: string;
  tax_provider_quote_reference: string | null;
  tax_quoted_at: string;
  total_amount: string;
  marketplace_sales_fee_amount: string;
  seller_net_amount: string;
  seller_item_net_amount: string;
  seller_payout_amount: string;
  shipping_allowance_percentage_bps: number;
  terms_schedule_id: string | null;
  terms_agreement_id: string | null;
  terms_resolved_at: string;
  shipping_destination_snapshot: AddressSnapshot;
  shipping_origin_snapshot: AddressSnapshot;
  status: string;
  pending_payment_at: string | null;
  payment_deadline_at: string | null;
  payment_deadline_policy: string | null;
  created_at: string;
  updated_at: string;
  cancelled_at: string | null;
  cancellation_reason: string | null;
  ready_for_fulfillment_at: string | null;
  self_service_cancellation_available: boolean;
  cancellation_unavailable_reason:
    | "payment-pending"
    | "payment-unresolved"
    | "fulfillment-pending"
    | "fulfillment-started"
    | "shipment-cancelled"
    | "already-cancelled"
    | null;
  /** The bank dispute of the order's payment: an open one before a lost one, and won only when every one was won. */
  payment_dispute_state: "inquiry" | "open" | "won" | "lost" | null;
  payment_dispute_opened_at: string | null;
  /** When the last dispute ended. Null while one is open. */
  payment_dispute_ended_at: string | null;
  line_count: number;
  total_quantity: number;
  item_titles: readonly string[];
}>;

export type OrderingOrderDetailRow = OrderingOrderListRow &
  Readonly<{
    lines: readonly OrderingOrderLineRow[];
    inventory_holds: readonly OrderingOrderHoldRow[];
    money_timeline: OrderingOrderMoneyTimeline;
  }>;

/** What only the seller is answered about an order: its fees and earnings, their terms, and where it ships from. */
const sellerOrderFields = [
  "shipping_allowance_amount",
  "shipping_allowance_percentage_bps",
  "protection_allowance_amount",
  "marketplace_sales_fee_amount",
  "seller_net_amount",
  "seller_item_net_amount",
  "seller_payout_amount",
  "terms_schedule_id",
  "terms_agreement_id",
  "terms_resolved_at",
  "shipping_origin_snapshot",
] as const satisfies readonly (keyof OrderingOrderListRow)[];

type SellerOrderLineField =
  | "inventory_item_id"
  | "marketplace_sales_fee_percentage_bps"
  | "marketplace_sales_fee_fixed_amount"
  | "marketplace_sales_fee_cap_amount"
  | "marketplace_sales_fee_unit_amount"
  | "marketplace_sales_fee_total_amount"
  | "seller_net_unit_amount"
  | "seller_net_total_amount";

export type OrderingPurchaseListRow = Omit<OrderingOrderListRow, (typeof sellerOrderFields)[number]>;

export type OrderingPurchaseLineRow = Omit<OrderingOrderLineRow, SellerOrderLineField>;

/** The order's refunds and support cases as its buyer reads them. */
export type OrderingPurchaseMoneyTimeline = Omit<OrderingOrderMoneyTimeline, "support_cases"> &
  Readonly<{ support_cases: readonly Omit<OrderingOrderSupportMoneyRow, "active_hold" | "released_at">[] }>;

export type OrderingPurchaseDetailRow = OrderingPurchaseListRow &
  Readonly<{
    lines: readonly OrderingPurchaseLineRow[];
    money_timeline: OrderingPurchaseMoneyTimeline;
    /** The latest payment started for this order. It may still be unconfirmed, or have failed. */
    payment_id: string | null;
  }>;

export type OrderingAcceptedOfferOrderRow = Readonly<{
  offer_id: string;
  order_id: string;
}>;

type BaseOrderPageRow = Readonly<{
  order_id: string;
  display_reference: string;
  source_type: string;
  source_reference_id: string | null;
  buyer_account_id: string;
  buyer_display_name: string | null;
  seller_account_id: string;
  seller_display_name: string | null;
  shipping_option: string;
  item_subtotal_amount: string;
  shipping_base_amount: string;
  shipping_discount_amount: string;
  shipping_allowance_amount: string;
  shipping_overage_amount: string;
  protection_amount: string;
  protection_allowance_amount: string;
  protection_overage_amount: string;
  shipping_charge_amount: string;
  sales_tax_amount: string;
  taxable_amount: string;
  tax_jurisdiction_country: string;
  tax_jurisdiction_state: string | null;
  tax_rate_bps: number;
  tax_provider_name: string;
  tax_provider_quote_reference: string | null;
  tax_quoted_at: string;
  total_amount: string;
  marketplace_sales_fee_amount: string;
  seller_net_amount: string;
  seller_item_net_amount: string;
  seller_payout_amount: string;
  shipping_allowance_percentage_bps: number;
  terms_schedule_id: string | null;
  terms_agreement_id: string | null;
  terms_resolved_at: string;
  shipping_destination_snapshot: AddressSnapshot;
  shipping_origin_snapshot: AddressSnapshot;
  status: string;
  pending_payment_at: string | null;
  payment_deadline_at: string | null;
  payment_deadline_policy: string | null;
  created_at: string;
  updated_at: string;
  cancelled_at: string | null;
  cancellation_reason: string | null;
  ready_for_fulfillment_at: string | null;
  self_service_cancellation_available: boolean;
  cancellation_unavailable_reason:
    | "payment-pending"
    | "payment-unresolved"
    | "fulfillment-pending"
    | "fulfillment-started"
    | "shipment-cancelled"
    | "already-cancelled"
    | null;
  /** The bank dispute of the order's payment: an open one before a lost one, and won only when every one was won. */
  payment_dispute_state: "inquiry" | "open" | "won" | "lost" | null;
  payment_dispute_opened_at: string | null;
  /** When the last dispute ended. Null while one is open. */
  payment_dispute_ended_at: string | null;
  line_count: number;
  total_quantity: number;
  item_titles: readonly string[];
}>;

type OrderLinePageRow = Readonly<{
  line_id: string;
  listing_id: string;
  inventory_item_id: string;
  catalog_catalog_item_id: string;
  product_id: string;
  item_title: string;
  item_subtitle: string | null;
  selected_options: unknown;
  product_summary: string | null;
  card_variant: string | null;
  unit_price_amount: string;
  quantity: number;
  line_total_amount: string;
  marketplace_sales_fee_percentage_bps: number;
  marketplace_sales_fee_fixed_amount: string;
  marketplace_sales_fee_cap_amount: string | null;
  marketplace_sales_fee_unit_amount: string;
  marketplace_sales_fee_total_amount: string;
  seller_net_unit_amount: string;
  seller_net_total_amount: string;
  listing_evidence_snapshot: ListingEvidenceSnapshot | null;
}>;

const baseOrderSelect = `
  SELECT
    page.order_id,
    page.display_reference,
    page.source_type,
    page.source_reference_id,
    page.buyer_account_id,
    buyer.display_name AS buyer_display_name,
    page.seller_account_id,
    seller.display_name AS seller_display_name,
    page.shipping_option,
    page.item_subtotal_amount::text AS item_subtotal_amount,
    page.shipping_base_amount::text AS shipping_base_amount,
    page.shipping_discount_amount::text AS shipping_discount_amount,
    page.shipping_allowance_amount::text AS shipping_allowance_amount,
    page.shipping_overage_amount::text AS shipping_overage_amount,
    page.protection_amount::text AS protection_amount,
    page.protection_allowance_amount::text AS protection_allowance_amount,
    page.protection_overage_amount::text AS protection_overage_amount,
    page.shipping_charge_amount::text AS shipping_charge_amount,
    page.sales_tax_amount::text AS sales_tax_amount,
    page.taxable_amount::text AS taxable_amount,
    page.tax_jurisdiction_country,
    page.tax_jurisdiction_state,
    page.tax_rate_bps,
    page.tax_provider_name,
    page.tax_provider_quote_reference,
    page.tax_quoted_at,
    page.total_amount::text AS total_amount,
    page.marketplace_sales_fee_amount::text AS marketplace_sales_fee_amount,
    page.seller_net_amount::text AS seller_net_amount,
    page.seller_item_net_amount::text AS seller_item_net_amount,
    page.seller_payout_amount::text AS seller_payout_amount,
    page.shipping_allowance_percentage_bps,
    page.terms_schedule_id,
    page.terms_agreement_id,
    page.terms_resolved_at,
    page.shipping_destination_snapshot,
    page.shipping_origin_snapshot,
    page.status,
    page.pending_payment_at,
    COALESCE(payment_deadline.payment_deadline_at, page.payment_deadline_at) AS payment_deadline_at,
    COALESCE(payment_deadline.payment_deadline_policy, page.payment_deadline_policy) AS payment_deadline_policy,
    page.created_at,
    page.updated_at,
    page.cancelled_at,
    page.cancellation_reason,
    page.ready_for_fulfillment_at,
    CASE
      WHEN page.status IN ('pending-payment', 'pending-reservation')
        AND payment_deadline.payment_id IS NOT NULL
        AND payment_deadline.terminal_failure_at IS NULL
      THEN false
      WHEN page.status IN ('pending-payment', 'pending-reservation') THEN true
      WHEN page.status = 'ready-for-fulfillment'
        AND fulfillment.shipment_status = 'awaiting-package'
        AND fulfillment.package_status = 'awaiting-package'
        AND fulfillment.package_prepared_at IS NULL
        AND fulfillment.cancelled_at IS NULL
      THEN true
      ELSE false
    END AS self_service_cancellation_available,
    CASE
      WHEN page.status = 'cancelled' THEN 'already-cancelled'
      WHEN page.status IN ('pending-payment', 'pending-reservation')
        AND payment_deadline.payment_id IS NOT NULL
        AND payment_deadline.terminal_failure_at IS NULL
      THEN 'payment-unresolved'
      WHEN page.status IN ('pending-payment', 'pending-reservation') THEN NULL
      WHEN page.status = 'ready-for-fulfillment'
        AND fulfillment.shipment_status = 'awaiting-package'
        AND fulfillment.package_status = 'awaiting-package'
        AND fulfillment.package_prepared_at IS NULL
        AND fulfillment.cancelled_at IS NULL
      THEN NULL
      WHEN page.status = 'ready-for-fulfillment' AND fulfillment.order_id IS NULL THEN 'fulfillment-pending'
      WHEN page.status = 'ready-for-fulfillment' AND fulfillment.cancelled_at IS NOT NULL THEN 'shipment-cancelled'
      WHEN page.status = 'ready-for-fulfillment' THEN 'fulfillment-started'
      ELSE 'payment-pending'
    END AS cancellation_unavailable_reason,
    dispute.state AS payment_dispute_state,
    dispute.opened_at AS payment_dispute_opened_at,
    dispute.ended_at AS payment_dispute_ended_at,
    COALESCE(line_stats.line_count, 0) AS line_count,
    COALESCE(line_stats.total_quantity, 0) AS total_quantity,
    COALESCE(line_stats.item_titles, ARRAY[]::text[]) AS item_titles
  FROM ordering_order_pages AS page
  LEFT JOIN ordering_account_pages AS buyer
    ON buyer.account_id = page.buyer_account_id
  LEFT JOIN ordering_account_pages AS seller
    ON seller.account_id = page.seller_account_id
  LEFT JOIN LATERAL (
    SELECT
      COUNT(*)::integer AS line_count,
      COALESCE(SUM(quantity), 0)::integer AS total_quantity,
      COALESCE(array_agg(item_title ORDER BY line_index ASC), ARRAY[]::text[]) AS item_titles
    FROM ordering_order_line_pages AS line
    WHERE line.order_id = page.order_id
  ) AS line_stats
    ON true
  LEFT JOIN ordering_fulfillment_cancellation_inputs AS fulfillment
    ON fulfillment.order_id = page.order_id
  LEFT JOIN ordering_payment_deadline_inputs AS payment_deadline
    ON payment_deadline.order_id = page.order_id
  LEFT JOIN LATERAL (
    SELECT
      CASE
        WHEN bool_or(reported.state = 'open') THEN 'open'
        WHEN bool_or(reported.state = 'lost') THEN 'lost'
        WHEN bool_or(reported.state = 'inquiry') THEN 'inquiry'
        WHEN bool_or(reported.state = 'won') THEN 'won'
      END AS state,
      MIN(reported.opened_at) AS opened_at,
      CASE
        WHEN bool_or(reported.state = 'open') THEN NULL
        WHEN bool_or(reported.state = 'lost') OR NOT bool_or(reported.state = 'inquiry') THEN MAX(reported.ended_at)
      END AS ended_at
    FROM ordering_order_payment_disputes AS reported
    WHERE reported.order_id = page.order_id
  ) AS dispute
    ON true
`;

type PurchaseLinePageRow = Omit<OrderLinePageRow, SellerOrderLineField>;

/** The order as its buyer reads it. */
function buyerOrder(row: BaseOrderPageRow): OrderingPurchaseListRow {
  const purchase: { -readonly [Field in keyof BaseOrderPageRow]?: BaseOrderPageRow[Field] } = { ...row };
  for (const field of sellerOrderFields) {
    delete purchase[field];
  }
  return purchase as OrderingPurchaseListRow;
}

function mapOrderLine<Row extends PurchaseLinePageRow>(row: Row, photoDelivery: ListingPhotoDelivery | undefined) {
  const { listing_evidence_snapshot, ...safeRow } = row;
  return {
    ...safeRow,
    selected_options: Array.isArray(row.selected_options) ? (row.selected_options as VersionSelectedOptionEntry[]) : [],
    listing_evidence_gallery: toPublicListingEvidenceSnapshotGallery(listing_evidence_snapshot, {
      delivery: photoDelivery,
      listingId: row.listing_id,
    }),
  };
}

async function getOrderMoneyTimeline(db: PgQueryable, orderId: string): Promise<OrderingOrderMoneyTimeline> {
  const [refundsResult, supportCasesResult, totalResult] = await Promise.all([
    db.query<OrderingOrderRefundTimelineRow>(
      `SELECT
         refund_id,
         amount::text AS amount,
         currency_code,
         status,
         requested_at,
         issued_at,
         failed_at
       FROM ordering_order_refund_timeline_pages
       WHERE order_id = $1
       ORDER BY requested_at ASC, refund_id ASC`,
      [orderId],
    ),
    db.query<OrderingOrderSupportMoneyRow>(
      `SELECT
         support_case.support_request_id,
         support_case.status,
         support_case.resolution_type,
         support_case.refund_amount::text AS refund_amount,
         support_case.active_hold AND reconciliation.support_request_id IS NULL AS active_hold,
         support_case.opened_at,
         support_case.resolved_at,
         COALESCE(reconciliation.reconciled_at, support_case.released_at) AS released_at
       FROM ordering_order_support_money_pages AS support_case
       LEFT JOIN ordering_order_hold_reconciliations AS reconciliation
         ON reconciliation.support_request_id = support_case.support_request_id
       WHERE support_case.order_id = $1
       ORDER BY support_case.opened_at ASC, support_case.support_request_id ASC`,
      [orderId],
    ),
    db.query<{ refunded_amount: string; currency_code: string }>(
      `SELECT refunded_amount::text AS refunded_amount, currency_code
       FROM ordering_order_refund_totals
       WHERE order_id = $1`,
      [orderId],
    ),
  ]);
  const total = totalResult.rows[0];
  const currency = total?.currency_code ?? refundsResult.rows[0]?.currency_code ?? "USD";

  return {
    refunds: refundsResult.rows,
    support_cases: supportCasesResult.rows,
    refunded_amount: total?.refunded_amount ?? "0.00",
    currency_code: currency,
  };
}

function buyerMoneyTimeline(timeline: OrderingOrderMoneyTimeline): OrderingPurchaseMoneyTimeline {
  return {
    ...timeline,
    support_cases: timeline.support_cases.map(
      ({ active_hold: _held, released_at: _released, ...supportCase }) => supportCase,
    ),
  };
}

export async function listPurchases(
  db: PgQueryable,
  params: Readonly<{ buyerAccountId: string; limit?: number; offset?: number }>,
): Promise<{ items: OrderingPurchaseListRow[]; total: number }> {
  const limit = Math.max(1, Math.min(params.limit ?? 50, 250));
  const offset = Math.max(0, params.offset ?? 0);

  const [countResult, itemsResult] = await Promise.all([
    db.query<{ count: string }>(
      `SELECT COUNT(*) AS count
       FROM ordering_order_pages
       WHERE buyer_account_id = $1`,
      [params.buyerAccountId],
    ),
    db.query<BaseOrderPageRow>(
      `${baseOrderSelect}
       WHERE page.buyer_account_id = $1
       ORDER BY page.updated_at DESC, page.order_id DESC
       LIMIT $2 OFFSET $3`,
      [params.buyerAccountId, limit, offset],
    ),
  ]);

  return {
    items: itemsResult.rows.map(buyerOrder),
    total: Number(countResult.rows[0]?.count ?? 0),
  };
}

async function summarizeOrderList(
  db: PgQueryable,
  column: "buyer_account_id" | "seller_account_id",
  accountId: string,
): Promise<{ total_quantity: number; pending_count: number }> {
  const result = await db.query<{ total_quantity: string; pending_count: string }>(
    `SELECT
       COALESCE(
         (SELECT SUM(line.quantity)
          FROM ordering_order_line_pages AS line
          JOIN ordering_order_pages AS page ON page.order_id = line.order_id
          WHERE page.${column} = $1),
         0
       ) AS total_quantity,
       COUNT(*) FILTER (WHERE status LIKE 'pending%') AS pending_count
     FROM ordering_order_pages
     WHERE ${column} = $1`,
    [accountId],
  );
  const row = result.rows[0];

  return {
    total_quantity: Number(row?.total_quantity ?? 0),
    pending_count: Number(row?.pending_count ?? 0),
  };
}

export async function getPurchaseListSummary(db: PgQueryable, buyerAccountId: string) {
  return summarizeOrderList(db, "buyer_account_id", buyerAccountId);
}

export async function getSaleListSummary(db: PgQueryable, sellerAccountId: string) {
  return summarizeOrderList(db, "seller_account_id", sellerAccountId);
}

export async function getPurchase(
  db: PgQueryable,
  orderId: string,
  buyerAccountId: string,
  /** Where Listing photos are served from now; without it the order's photo galleries are empty. */
  photoDelivery?: ListingPhotoDelivery,
): Promise<OrderingPurchaseDetailRow | null> {
  const result = await db.query<BaseOrderPageRow>(
    `${baseOrderSelect}
     WHERE page.order_id = $1
       AND page.buyer_account_id = $2`,
    [orderId, buyerAccountId],
  );
  const row = result.rows[0];
  if (!row) {
    return null;
  }

  const [linesResult, moneyTimeline, paymentResult] = await Promise.all([
    db.query<PurchaseLinePageRow>(
      `SELECT
         line_id,
         listing_id,
         catalog_catalog_item_id,
         product_id,
         item_title,
         item_subtitle,
         selected_options,
         product_summary,
         card_variant,
         unit_price_amount::text AS unit_price_amount,
         quantity,
         line_total_amount::text AS line_total_amount,
         listing_evidence_snapshot
       FROM ordering_order_line_pages
       WHERE order_id = $1
       ORDER BY line_index ASC, line_id ASC`,
      [orderId],
    ),
    getOrderMoneyTimeline(db, orderId),
    db.query<{ payment_id: string | null }>(
      `SELECT payment_id
       FROM ordering_payment_deadline_inputs
       WHERE order_id = $1`,
      [orderId],
    ),
  ]);

  return {
    ...buyerOrder(row),
    lines: linesResult.rows.map((line) => mapOrderLine(line, photoDelivery)),
    money_timeline: buyerMoneyTimeline(moneyTimeline),
    payment_id: paymentResult.rows[0]?.payment_id ?? null,
  };
}

/**
 * The order each of the buyer's accepted offers became.
 *
 * Offers accepted together share one source reference, so the offer is matched
 * to the order holding its own Listing and product. An offer that matches no
 * order yet, or more than one, is left out.
 */
export async function listAcceptedOfferOrders(
  db: PgQueryable,
  params: Readonly<{ buyerAccountId: string; offerIds: readonly string[] }>,
): Promise<OrderingAcceptedOfferOrderRow[]> {
  if (params.offerIds.length === 0) {
    return [];
  }

  const result = await db.query<OrderingAcceptedOfferOrderRow>(
    `SELECT
       accepted.offer_id,
       MIN(page.order_id) AS order_id
     FROM ordering_offer_acceptance_inputs AS accepted
     JOIN ordering_order_pages AS page
       ON page.buyer_account_id = accepted.buyer_account_id
       AND page.seller_account_id = accepted.seller_account_id
       AND page.source_type = 'offer-acceptance'
       AND page.source_reference_id IN (accepted.offer_id, accepted.acceptance_batch_id)
     WHERE accepted.buyer_account_id = $1
       AND accepted.offer_id = ANY($2::text[])
       AND EXISTS (
         SELECT 1
         FROM ordering_order_line_pages AS line
         WHERE line.order_id = page.order_id
           AND line.listing_id = accepted.listing_id
           AND line.product_id = accepted.product_id
       )
     GROUP BY accepted.offer_id
     HAVING COUNT(*) = 1
     ORDER BY accepted.offer_id ASC`,
    [params.buyerAccountId, params.offerIds],
  );

  return result.rows;
}

export async function listSales(
  db: PgQueryable,
  params: Readonly<{ sellerAccountId: string; limit?: number; offset?: number }>,
): Promise<{ items: OrderingOrderListRow[]; total: number }> {
  const limit = Math.max(1, Math.min(params.limit ?? 50, 250));
  const offset = Math.max(0, params.offset ?? 0);

  const [countResult, itemsResult] = await Promise.all([
    db.query<{ count: string }>(
      `SELECT COUNT(*) AS count
       FROM ordering_order_pages
       WHERE seller_account_id = $1`,
      [params.sellerAccountId],
    ),
    db.query<BaseOrderPageRow>(
      `${baseOrderSelect}
       WHERE page.seller_account_id = $1
       ORDER BY page.updated_at DESC, page.order_id DESC
       LIMIT $2 OFFSET $3`,
      [params.sellerAccountId, limit, offset],
    ),
  ]);

  return {
    items: itemsResult.rows,
    total: Number(countResult.rows[0]?.count ?? 0),
  };
}

export async function getSale(
  db: PgQueryable,
  orderId: string,
  sellerAccountId: string,
  /** Where Listing photos are served from now; without it the order's photo galleries are empty. */
  photoDelivery?: ListingPhotoDelivery,
): Promise<OrderingOrderDetailRow | null> {
  const result = await db.query<BaseOrderPageRow>(
    `${baseOrderSelect}
     WHERE page.order_id = $1
       AND page.seller_account_id = $2`,
    [orderId, sellerAccountId],
  );
  const row = result.rows[0];
  if (!row) {
    return null;
  }

  const [linesResult, holdsResult, moneyTimeline] = await Promise.all([
    db.query<OrderLinePageRow>(
      `SELECT
         line_id,
         listing_id,
         inventory_item_id,
         catalog_catalog_item_id,
         product_id,
         item_title,
         item_subtitle,
         selected_options,
         product_summary,
         card_variant,
         unit_price_amount::text AS unit_price_amount,
         quantity,
         line_total_amount::text AS line_total_amount,
         marketplace_sales_fee_percentage_bps,
         marketplace_sales_fee_fixed_amount::text AS marketplace_sales_fee_fixed_amount,
         marketplace_sales_fee_cap_amount::text AS marketplace_sales_fee_cap_amount,
         marketplace_sales_fee_unit_amount::text AS marketplace_sales_fee_unit_amount,
         marketplace_sales_fee_total_amount::text AS marketplace_sales_fee_total_amount,
         seller_net_unit_amount::text AS seller_net_unit_amount,
         seller_net_total_amount::text AS seller_net_total_amount,
         listing_evidence_snapshot
       FROM ordering_order_line_pages
       WHERE order_id = $1
       ORDER BY line_index ASC, line_id ASC`,
      [orderId],
    ),
    db.query<OrderingOrderHoldRow>(
      `SELECT
         hold_id,
         inventory_item_id,
         seller_account_id,
         quantity,
         status,
         created_at,
         released_at
       FROM ordering_order_hold_pages
       WHERE order_id = $1
       ORDER BY created_at ASC, hold_id ASC`,
      [orderId],
    ),
    getOrderMoneyTimeline(db, orderId),
  ]);

  return {
    ...row,
    lines: linesResult.rows.map((line) => mapOrderLine(line, photoDelivery)),
    inventory_holds: holdsResult.rows,
    money_timeline: moneyTimeline,
  };
}

/**
 * Which of these recorded Offers the order page already shows an order for.
 *
 * An order line does not name its Offer, and other Offers of the same buyer on the same Listing can be
 * ordered under the same batch id. The line keeps the evidence snapshot made when its Offer was accepted,
 * so the moment of that snapshot tells them apart. An Offer without one is never taken for ordered.
 */
export async function listOrderedAcceptedOffers(
  db: PgQueryable,
  offerIds: readonly string[],
): Promise<ReadonlySet<string>> {
  const result = await db.query<{ offer_id: string }>(
    `SELECT accepted.offer_id
     FROM ordering_offer_acceptance_inputs AS accepted
     WHERE accepted.offer_id = ANY($1::text[])
       AND EXISTS (
         SELECT 1
         FROM ordering_order_pages AS page
         JOIN ordering_order_line_pages AS line
           ON line.order_id = page.order_id
         WHERE page.source_type = 'offer-acceptance'
           AND page.source_reference_id IN (accepted.offer_id, accepted.acceptance_batch_id)
           AND page.seller_account_id = accepted.seller_account_id
           AND page.buyer_account_id = accepted.buyer_account_id
           AND line.listing_id = accepted.listing_id
           AND line.listing_evidence_snapshot->>'createdAt' = accepted.listing_evidence_snapshot->>'createdAt'
       )`,
    [offerIds],
  );

  return new Set(result.rows.map((row) => row.offer_id));
}

export async function listOrderIdsForSource(
  db: PgQueryable,
  sourceType: "cart-checkout" | "offer-acceptance" | "buy-now",
  sourceReferenceId: string,
): Promise<string[]> {
  const result = await db.query<{ order_id: string }>(
    `SELECT order_id
     FROM ordering_order_pages
     WHERE source_type = $1
       AND source_reference_id = $2
     ORDER BY order_id ASC`,
    [sourceType, sourceReferenceId],
  );

  return result.rows.map((row) => row.order_id);
}

type PaymentDeadlineCursor = Readonly<{
  order_id: string;
  payment_deadline_at: string;
}>;

export type PaymentDeadlineCancellationCandidate = PaymentDeadlineCursor &
  Readonly<{
    buyer_account_id: string;
    payment_id: string | null;
    /** Ordering received a capture for the order and has not applied it yet. */
    capture_received: boolean;
  }>;

const pastDeadlineCandidateSelect = `SELECT
       page.order_id,
       page.buyer_account_id,
       payment_deadline.payment_id,
       COALESCE(payment_deadline.payment_deadline_at, page.payment_deadline_at)::text AS payment_deadline_at,
       EXISTS (
         SELECT 1 FROM ordering_payment_capture_inputs AS capture
         WHERE capture.buyer_account_id = page.buyer_account_id AND capture.order_ids ? page.order_id
       ) AS capture_received
     FROM ordering_order_pages AS page
     LEFT JOIN ordering_payment_deadline_inputs AS payment_deadline
       ON payment_deadline.order_id = page.order_id
     WHERE page.status = 'pending-payment'
       AND COALESCE(payment_deadline.payment_deadline_at, page.payment_deadline_at) <= $1::timestamptz`;

export async function listPendingPaymentOrdersPastDeadline(
  db: PgQueryable,
  params: Readonly<{ now: string; limit?: number; after?: PaymentDeadlineCursor | null }>,
): Promise<
  Readonly<{ candidates: readonly PaymentDeadlineCancellationCandidate[]; nextCursor: PaymentDeadlineCursor | null }>
> {
  const limit = Math.max(1, Math.min(params.limit ?? 100, 500));
  const result = await db.query<PaymentDeadlineCancellationCandidate>(
    `${pastDeadlineCandidateSelect}
       AND ($3::timestamptz IS NULL OR
            (COALESCE(payment_deadline.payment_deadline_at, page.payment_deadline_at), page.order_id)
              > ($3::timestamptz, $4::text))
     ORDER BY COALESCE(payment_deadline.payment_deadline_at, page.payment_deadline_at), page.order_id
     LIMIT $2`,
    [params.now, limit + 1, params.after?.payment_deadline_at ?? null, params.after?.order_id ?? null],
  );

  const candidates = result.rows.slice(0, limit);
  const last = candidates.at(-1);
  const nextCursor =
    result.rows.length > limit && last
      ? { order_id: last.order_id, payment_deadline_at: last.payment_deadline_at }
      : null;
  return { candidates, nextCursor };
}

/** The same order as it is now, or null once it left pending payment or is no longer past its deadline. */
export async function getPendingPaymentOrderPastDeadline(
  db: PgQueryable,
  params: Readonly<{ now: string; orderId: string }>,
): Promise<PaymentDeadlineCancellationCandidate | null> {
  const result = await db.query<PaymentDeadlineCancellationCandidate>(
    `${pastDeadlineCandidateSelect}
       AND page.order_id = $2`,
    [params.now, params.orderId],
  );
  return result.rows[0] ?? null;
}

export type OrderPastPaymentDeadline = Readonly<{
  order_id: string;
  display_reference: string;
  payment_deadline_at: string;
}>;

/** Unpaid orders whose stock is still reserved after their payment deadline, oldest deadline first. */
export async function listOrdersPastPaymentDeadline(
  db: PgQueryable,
  params: Readonly<{ deadlineBefore: string; limit: number }>,
): Promise<Readonly<{ items: readonly OrderPastPaymentDeadline[]; total: number | "unknown" }>> {
  const result = await db.query<{ order_id: string; display_reference: string; payment_deadline_at: Date | string }>(
    `SELECT
       page.order_id,
       page.display_reference,
       COALESCE(payment_deadline.payment_deadline_at, page.payment_deadline_at) AS payment_deadline_at
     FROM ordering_order_pages AS page
     LEFT JOIN ordering_payment_deadline_inputs AS payment_deadline
       ON payment_deadline.order_id = page.order_id
     WHERE page.status = 'pending-payment'
       AND COALESCE(payment_deadline.payment_deadline_at, page.payment_deadline_at) <= $1::timestamptz
     ORDER BY COALESCE(payment_deadline.payment_deadline_at, page.payment_deadline_at), page.order_id
     LIMIT $2`,
    [params.deadlineBefore, params.limit + 1],
  );
  return {
    items: result.rows
      .slice(0, params.limit)
      .map((row) => ({ ...row, payment_deadline_at: new Date(row.payment_deadline_at).toISOString() })),
    total: result.rows.length > params.limit ? "unknown" : result.rows.length,
  };
}

export type OrderHeldAfterLostDispute = Readonly<{
  order_id: string;
  display_reference: string;
  dispute_lost_at: string;
}>;

/**
 * Paid orders that have not left the seller although their payment was lost in a dispute and none is open, oldest
 * outcome first. Their seller can't ship them, and what was not cancelled by itself waits for a decision.
 */
export async function listOrdersHeldAfterLostDispute(
  db: PgQueryable,
  params: Readonly<{ lostBefore: string; limit: number }>,
): Promise<Readonly<{ items: readonly OrderHeldAfterLostDispute[]; total: number | "unknown" }>> {
  const result = await db.query<{ order_id: string; display_reference: string; dispute_lost_at: Date | string }>(
    `SELECT page.order_id, page.display_reference, dispute.lost_at AS dispute_lost_at
     FROM (
       SELECT order_id, MIN(COALESCE(ended_at, reported_at)) FILTER (WHERE state = 'lost') AS lost_at
       FROM ordering_order_payment_disputes
       GROUP BY order_id
       HAVING bool_or(state = 'lost') AND NOT bool_or(state = 'open')
     ) AS dispute
     JOIN ordering_order_pages AS page ON page.order_id = dispute.order_id
     LEFT JOIN ordering_fulfillment_cancellation_inputs AS shipment ON shipment.order_id = dispute.order_id
     WHERE page.status = 'ready-for-fulfillment'
       AND shipment.shipment_status IS DISTINCT FROM 'dispatched'
       AND dispute.lost_at <= $1::timestamptz
     ORDER BY dispute.lost_at, page.order_id
     LIMIT $2`,
    [params.lostBefore, params.limit + 1],
  );
  return {
    items: result.rows
      .slice(0, params.limit)
      .map((row) => ({ ...row, dispute_lost_at: new Date(row.dispute_lost_at).toISOString() })),
    total: result.rows.length > params.limit ? "unknown" : result.rows.length,
  };
}
