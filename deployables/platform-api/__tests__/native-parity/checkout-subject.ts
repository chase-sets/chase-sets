import type { Subject } from "./bench";
import { carrierKey } from "./carrier";
import { seedCheckoutEntry } from "./checkout-entry-fixtures";
import { seedCheckout } from "./checkout-fixtures";
import { inventory } from "./inventory-subject";
import { seedMarketplace } from "./marketplace-fixtures";
import { marketplace } from "./marketplace-subject";
import { ordering } from "./ordering-subject";

export const checkout: Subject = {
  context: "checkout",
  prefix: "marketplace",
  // What it follows, and whose policies say what buying costs. Some are only followed by those.
  others: [
    "marketplace",
    "settlement",
    "catalog",
    "ordering",
    "inventory",
    "payments",
    "commercial-terms",
    "fulfillment",
    "pricing",
    "channels",
  ],
  grants: {
    // Whether offers can be made, which a confirmation asks Marketplace.
    control: marketplace.grants.control!,
    checkout: [
      `SELECT ON checkout_sell_list_line_pages, checkout_sell_list_confirmation_pages,
        checkout_sell_payout_readiness_pages, checkout_ship_from_addresses`,
      `SELECT ON checkout_sell_offer_pages, checkout_marketplace_seller_options, checkout_seller_accounts,
        checkout_buyer_offer_standing`,
      "SELECT ON checkout_supply_items, checkout_supply_locations, checkout_supply_holds",
      "SELECT ON checkout_session_pages, checkout_payment_summary_pages, checkout_payment_affordance_pages",
      "SELECT ON checkout_cart_line_pages, checkout_cart_claims, checkout_catalog_item_pictures, checkout_catalog_items",
      `SELECT ON event_projection_blocked_streams, event_projection_group_generations,
        event_projection_group_revisions, event_projection_poison_events, event_projection_recovery_markers,
        event_store_events, event_subscription_applications, event_subscription_checkpoints`,
      "SELECT, INSERT, UPDATE ON event_store_streams",
      "INSERT ON event_store_events",
      "DELETE ON checkout_sell_list_line_pages",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
    ],
    // What the code of others works out for it, over their own databases.
    ordering: ordering.grants.ordering,
    "commercial-terms": ["SELECT ON commercial_terms_account_pages, platform_policy_documents"],
    identity: ["SELECT ON event_store_events"],
    inventory: inventory.grants.inventory,
    fulfillment: [
      "SELECT ON fulfillment_account_pages, event_store_events",
      "INSERT ON event_store_events",
      "SELECT, INSERT, UPDATE ON event_store_streams",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
    ],
    settlement: ["SELECT ON settlement_account_risk_sources"],
    pricing: marketplace.grants.pricing!,
    // Only a sale of a list asks there, as Marketplace does.
    channels: [],
    marketplace: [
      ...inventory.grants.marketplace!,
      `SELECT ON marketplace_account_pages, marketplace_listing_pages, marketplace_offer_pages,
        marketplace_offer_seller_declines, marketplace_buyer_offer_policy_pages,
        marketplace_buyer_offer_policy_memberships, marketplace_managed_offer_audit,
        marketplace_seller_listing_availability_pages, marketplace_supply_items, marketplace_supply_holds,
        event_store_streams`,
    ],
  },
  seed: seedCheckout,
};

/** The same, with offers and listings as Marketplace has them. The spec puts what Checkout has heard beside them. */
export const checkoutReview: Subject = {
  ...checkout,
  seed: seedMarketplace,
};

/** The same, where Marketplace takes the steps of a sale. */
export const checkoutConfirm: Subject = {
  ...checkoutReview,
  // What an account may accept is counted by the host, in a sale of its list and offer by offer.
  native: "checkout,marketplace",
  grants: {
    ...checkout.grants,
    ...marketplace.grants,
    checkout: checkout.grants.checkout!,
    inventory: [...inventory.grants.inventory!, ...marketplace.grants.inventory!],
    ordering: [...ordering.grants.ordering!, ...marketplace.grants.ordering!],
  },
};

/** The same, with cards that Checkout, Ordering and Inventory all know. */
export const checkoutEntry: Subject = {
  ...checkout,
  seed: seedCheckoutEntry,
};

/** The same with an account at the carrier, which is asked about addresses. */
export const checkoutAddresses: Subject = {
  ...checkout,
  carrier: "test",
  seed: async (urls) => {
    const { callers, secrets } = await seedCheckout(urls);
    return { callers, secrets: [...secrets, carrierKey] };
  },
};
