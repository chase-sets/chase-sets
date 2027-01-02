//! Marketplace screens on Corten: the seller's Inventory > Storage locations and Restock decisions
//! (pilot ports of marketplace's `/account/inventory/locations` and
//! `/account/inventory/restock-decisions`), the buyer's cart (`/account/cart`), which read and
//! write through the platform API as the signed-in account, and the public item page
//! (`/items/{slug}`) and search (`/search`, `/categories/{slug}`), and the account's orders
//! (`/account/purchases`, `/account/sales`) and shipments (`/account/shipments`,
//! `/account/sales/shipments/{id}`) and shipping addresses (`/account/shipping-addresses`), and Create listing
//! (`/account/listings/new`), the seller's listings (`/account/listings`) and each listing's page, and signing in (`/sign-in`, `/sign-in/magic`, `/account/select`, `/sign-out`). See README.md.
mod account_home;
mod accounts;
mod add_funds;
mod addresses;
mod agents;
mod api;
mod app;
mod auth;
mod batch_documents;
mod bulk_cart;
mod bulk_reprice;
mod buying;
mod card_title;
mod cart;
mod cart_attempt;
mod category_names;
mod channels;
mod check_details;
mod checkout;
mod checkout_entry;
mod checkout_start;
mod chrome;
mod clock;
mod command_center;
mod consents;
mod correct_card;
mod desk;
mod ebay;
mod ebay_gone;
mod ebay_labels;
mod ebay_matches;
mod ebay_new_listings;
mod ebay_photos;
mod ebay_stock;
mod email_verification;
mod form;
mod guest_claim;
mod imports;
mod inventory_item;
mod inventory_list;
mod invite;
mod items;
mod ledger;
mod listing;
mod listing_differences;
mod listing_new;
mod listing_recovery;
mod listings_to_fix;
mod locations;
mod market_following;
mod marketplace_attempt;
mod money;
mod notifications;
mod offer_matches;
mod order_history;
mod order_review;
mod orders;
mod packing;
mod packing_slips;
mod payment;
mod payment_methods;
mod payment_start;
mod payout_setup;
mod picks;
mod postage;
mod postage_settings;
mod pricing_health;
mod printing;
mod public_listing;
mod public_read_cache;
mod recommendations;
mod recovery;
mod register;
mod registration_consent;
mod repricing;
mod repricing_body;
mod repricing_policy;
mod restock;
mod return_label;
mod review;
mod reviews;
mod sale_earnings;
mod saving;
mod search;
mod security;
mod sell_checkout;
mod sell_list;
mod seller_listing;
mod seller_listings;
mod selling;
mod sessions;
mod sets;
mod ship_to;
mod shipments;
mod shipping_setup;
mod sign_in;
mod site;
mod sku_review;
mod stock_intake;
mod submitted_offers;
mod support;
mod support_list;
mod team;
mod text;
mod turnaround;
mod unlisted_stock;
mod uploads;
mod views;
mod watching;
mod withdraw;

#[cfg(test)]
mod route_parity;
#[cfg(test)]
mod tests;

#[tokio::main]
async fn main() -> std::io::Result<()> {
    // marketplace-web's traces, logs and metrics, under its name, when a collector is configured.
    let _telemetry = platform::telemetry::init("marketplace-web", env!("CARGO_PKG_VERSION"));
    corten::serve(app::app(app::Config::from_env())).await
}
