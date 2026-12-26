import type { AddressSnapshot } from "@chase-sets/primitives/address-snapshot";
import type { MarketplaceListingPublicGalleryImage } from "../../../support/request-support/listing-evidence";
import type { OrderingOrderDeliverySummary } from "../integrations/reputation/reputation-queries";
import type { OrderingOrderReviewOutcome } from "../integrations/reputation/reputation-queries";

export type { OrderingOrderReviewOpportunity } from "../integrations/reputation/reputation-queries";

export interface OrderingOrderProjection {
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
  protection_amount?: string;
  protection_allowance_amount?: string;
  protection_overage_amount?: string;
  shipping_charge_amount: string;
  sales_tax_amount: string;
  total_amount: string;
  marketplace_sales_fee_amount: string;
  seller_net_amount: string;
  seller_item_net_amount: string;
  seller_payout_amount: string;
  shipping_allowance_percentage_bps: number;
  taxable_amount: string;
  tax_jurisdiction_country: string | null;
  tax_jurisdiction_state: string | null;
  tax_rate_bps: number | null;
  tax_provider_name: string | null;
  tax_provider_quote_reference: string | null;
  tax_quoted_at: string | null;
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
  line_count: number;
  total_quantity: number;
  item_titles: readonly string[];
}

export interface OrderingOrderProjectionLine {
  line_id: string;
  listing_id: string;
  inventory_item_id: string;
  catalog_catalog_item_id: string;
  product_id: string;
  item_title: string;
  item_subtitle: string | null;
  selected_options: readonly { dimensionId: string; optionId: string }[];
  product_summary: string | null;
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
  listing_evidence_gallery?: readonly MarketplaceListingPublicGalleryImage[];
}

export interface OrderingOrderProjectionHold {
  hold_id: string;
  inventory_item_id: string;
  seller_account_id: string;
  quantity: number;
  status: string;
  created_at: string;
  released_at: string | null;
}

export interface OrderingOrderRefundTimelineItem {
  refund_id: string;
  amount: string | null;
  currency_code: string;
  status: "requested" | "issued" | "failed";
  requested_at: string;
  issued_at: string | null;
  failed_at: string | null;
}

export interface OrderingOrderSupportMoneyItem {
  support_request_id: string;
  status: string;
  resolution_type: string | null;
  refund_amount: string | null;
  active_hold: boolean;
  opened_at: string;
  resolved_at: string | null;
  released_at: string | null;
}

export interface OrderingOrderMoneyTimeline {
  refunds: readonly OrderingOrderRefundTimelineItem[];
  support_cases: readonly OrderingOrderSupportMoneyItem[];
  refunded_amount: string;
  currency_code: string;
}

export interface OrderingOrderProjectionDetail extends OrderingOrderProjection {
  lines: readonly OrderingOrderProjectionLine[];
  inventory_holds: readonly OrderingOrderProjectionHold[];
  money_timeline: OrderingOrderMoneyTimeline;
}

/** An order as its buyer reads it, without the seller's fees, earnings, terms, stock and ship-from address. */
export interface PurchaseListItem extends Omit<
  OrderingOrderProjection,
  | "shipping_allowance_amount"
  | "shipping_allowance_percentage_bps"
  | "protection_allowance_amount"
  | "marketplace_sales_fee_amount"
  | "seller_net_amount"
  | "seller_item_net_amount"
  | "seller_payout_amount"
  | "terms_schedule_id"
  | "terms_agreement_id"
  | "terms_resolved_at"
  | "shipping_origin_snapshot"
> {}
export interface PurchaseLine extends Omit<
  OrderingOrderProjectionLine,
  | "inventory_item_id"
  | "marketplace_sales_fee_percentage_bps"
  | "marketplace_sales_fee_fixed_amount"
  | "marketplace_sales_fee_cap_amount"
  | "marketplace_sales_fee_unit_amount"
  | "marketplace_sales_fee_total_amount"
  | "seller_net_unit_amount"
  | "seller_net_total_amount"
> {}
export interface PurchaseMoneyTimeline extends Omit<OrderingOrderMoneyTimeline, "support_cases"> {
  support_cases: readonly Omit<OrderingOrderSupportMoneyItem, "active_hold" | "released_at">[];
}
export interface PurchaseDetail extends PurchaseListItem {
  lines: readonly PurchaseLine[];
  money_timeline: PurchaseMoneyTimeline;
  /** The latest payment started for this purchase. It may still be unconfirmed, or have failed. */
  payment_id?: string | null;
  delivery_summary?: OrderingOrderDeliverySummary;
  reviewOutcome?: OrderingOrderReviewOutcome;
}
/** The order one of the buyer's accepted offers became. */
export interface AcceptedOfferOrder {
  offer_id: string;
  order_id: string;
}
export interface SaleListItem extends OrderingOrderProjection {}
export interface SaleDetail extends OrderingOrderProjectionDetail {
  reviewOutcome?: OrderingOrderReviewOutcome;
}

export interface OrderListSummary {
  total_quantity: number;
  pending_count: number;
}
