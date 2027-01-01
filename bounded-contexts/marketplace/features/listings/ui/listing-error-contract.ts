import { t } from "@chase-sets/localization";
import { authoredTextRecoveryCopy } from "../../reviews/ui/authored-text-recovery";

export const listingErrorContract = {
  "unknown-field": {
    status: 400,
    code: "listing_request_unknown_field",
    copy: "marketplace.features.listings.api.route.error.unknownField",
  },
  "price-currency-invalid": {
    status: 400,
    code: "listing_price_currency_invalid",
    copy: "marketplace.features.listings.api.route.error.priceCurrencyInvalid",
  },
  "availability-reason-invalid": {
    status: 400,
    code: "listing_availability_reason_invalid",
    copy: "marketplace.features.listings.api.route.error.availabilityReasonInvalid",
  },
  "away-window-reason-required": {
    status: 400,
    code: "away_window_reason_required",
    copy: "marketplace.features.listings.api.route.error.awayWindowReasonRequired",
  },
  "away-window-instant-required": {
    status: 400,
    code: "away_window_instant_required",
    copy: "marketplace.features.listings.api.route.error.awayWindowInstantRequired",
  },
  "order-capacity-invalid": {
    status: 400,
    code: "order_capacity_invalid",
    copy: "marketplace.features.listings.api.route.error.orderCapacityInvalid",
  },
  "photo-multipart-required": {
    status: 400,
    code: "listing_photo_multipart_required",
    copy: "marketplace.features.listings.api.route.error.photoMultipartRequired",
  },
  "photo-replacement-required": {
    status: 400,
    code: "listing_photo_replacement_required",
    copy: "marketplace.features.listings.api.route.error.photoReplacementRequired",
  },
  "id-invalid": {
    status: 400,
    code: "listing_request_id_invalid",
    copy: "marketplace.features.listings.api.route.error.idInvalid",
  },
  "query-invalid": {
    status: 400,
    code: "invalid_query",
    copy: "marketplace.features.listings.api.route.error.queryInvalid",
  },
  "inventory-snapshot-invalid": {
    status: 400,
    code: "listing_inventory_snapshot_invalid",
    copy: "marketplace.features.listings.api.route.error.inventorySnapshotInvalid",
  },
  "listing-not-found": {
    status: 404,
    code: "listing_not_found",
    copy: "marketplace.features.listings.api.route.error.listingNotFound",
  },
  "inventory-item-not-found": {
    status: 400,
    code: "inventory_item_not_found",
    copy: "marketplace.features.listings.api.route.error.inventoryItemNotFound",
  },
  "shipping-measure-missing": {
    status: 409,
    code: "listing_shipping_measure_missing",
    copy: "marketplace.features.listings.api.route.error.shippingMeasureMissing",
  },
  "ship-from-address-missing": {
    status: 409,
    code: "listing_ship_from_address_missing",
    copy: "marketplace.features.listings.api.route.error.shipFromAddressMissing",
  },
  "certification-number-required": {
    status: 409,
    code: "listing_certification_number_required",
    copy: "marketplace.features.listings.api.route.error.certificationNumberRequired",
  },
  "certification-number-invalid": {
    status: 400,
    code: "listing_certification_number_invalid",
    copy: "marketplace.features.listings.api.route.error.certificationNumberInvalid",
  },
  "quantity-exceeds-stock": {
    status: 400,
    code: "listing_quantity_exceeds_stock",
    copy: "marketplace.features.listings.api.route.error.quantityExceedsStock",
  },
  "item-details-loading": {
    status: 409,
    code: "listing_item_details_loading",
    copy: "marketplace.features.listings.api.route.error.itemDetailsLoading",
  },
  "quantity-sold": {
    status: 409,
    code: "listing_quantity_sold",
    copy: "marketplace.features.listings.api.route.error.quantitySold",
  },
  "listed-elsewhere": {
    status: 409,
    code: "listing_listed_elsewhere",
    copy: "marketplace.features.listings.api.route.error.listedElsewhere",
  },
  "command-rejected": {
    status: 400,
    code: "listing_command_rejected",
    copy: "marketplace.features.listings.api.route.error.commandRejected",
  },
  "bulk-price-update-invalid": {
    status: 400,
    code: "bulk_price_update_invalid",
    copy: "marketplace.features.listings.api.route.error.bulkPriceUpdateInvalid",
  },
  "evidence-invalid": {
    status: 400,
    code: "listing_evidence_invalid",
    copy: "marketplace.features.listings.api.route.error.evidenceInvalid",
  },
  "photo-view-gone": {
    status: 409,
    code: "listing_photo_view_gone",
    copy: "marketplace.features.listings.api.route.error.photoViewGone",
  },
  "photo-view-taken": {
    status: 400,
    code: "listing_photo_view_taken",
    copy: "marketplace.features.listings.api.route.error.photoViewTaken",
  },
  "photo-view-same-picture": {
    status: 400,
    code: "listing_photo_view_same_picture",
    copy: "marketplace.features.listings.api.route.error.photoViewSamePicture",
  },
  "outside-listing-unavailable": {
    status: 503,
    code: "listing_outside_check_unavailable",
    copy: "marketplace.features.listings.api.route.error.outsideListingUnavailable",
  },
  "photos-busy": {
    status: 503,
    code: "listing_photos_busy",
    copy: "marketplace.features.listings.api.route.error.photosBusy",
  },
  "photos-too-slow": {
    status: 503,
    code: "listing_photos_too_slow",
    copy: "marketplace.features.listings.api.route.error.photosTooSlow",
  },
  "listing-gate-policy-invalid": {
    status: 400,
    code: "listing_gate_policy_invalid",
    copy: "marketplace.features.listings.api.listingGatePolicyRoute.error.invalid",
  },
  "evidence-incomplete": {
    status: 409,
    code: "listing_evidence_incomplete",
    copy: "marketplace.features.listings.api.route.error.evidenceIncomplete",
  },
  "fee-quote-stale": {
    status: 409,
    code: "fee_quote_stale",
    copy: "marketplace.features.listings.api.route.error.feeQuoteStale",
  },
  "price-below-fee": {
    status: 400,
    code: "listing_price_below_fee",
    copy: "marketplace.features.listings.api.route.error.priceBelowFee",
  },
  "changed-meanwhile": {
    status: 409,
    code: "listing_changed",
    copy: "marketplace.features.listings.api.route.error.changedMeanwhile",
  },
  "attempt-invalid": {
    status: 400,
    code: "invalid_attempt",
    copy: "marketplace.listingRecovery.attemptInvalid",
  },
  "attempt-conflict": {
    status: 409,
    code: "attempt_conflict",
    copy: "marketplace.listingRecovery.attemptConflict",
  },
  "attempt-history-incomplete": {
    status: 409,
    code: "history_incomplete",
    copy: "marketplace.listingRecovery.ambiguous",
  },
  "text-control-character": {
    status: 400,
    code: "text_control_character",
    copy: authoredTextRecoveryCopy.text_control_character,
  },
  "text-direction-override": {
    status: 400,
    code: "text_direction_override",
    copy: authoredTextRecoveryCopy.text_direction_override,
  },
  "text-unsafe-link": {
    status: 400,
    code: "text_unsafe_link",
    copy: authoredTextRecoveryCopy.text_unsafe_link,
  },
  "text-duplicate-link": {
    status: 400,
    code: "text_duplicate_link",
    copy: authoredTextRecoveryCopy.text_duplicate_link,
  },
} as const;

export type ListingErrorCode = keyof typeof listingErrorContract;

export function listingErrorFeedback(status: number | null, code: string | null): string | null {
  const entry = Object.values(listingErrorContract).find((entry) => entry.status === status && entry.code === code);
  return entry ? t(entry.copy) : null;
}
