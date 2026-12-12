//! Discovery's seller-overlay application handler. Auth resolves the actor
//! before this handler; the Discovery read model owns the data source.

use std::future::Future;

use serde_json::{Value, json};

pub mod collation;
pub mod offer_matches;
pub mod projection;
pub mod seller_supply;

const LISTINGS_VIEW: &str = "listings.view";
const LISTINGS_MANAGE: &str = "listings.manage";
const OFFERS_VIEW: &str = "offers.view";

pub struct ResolvedOverlayActor<'a> {
    pub account_id: &'a str,
    pub permissions: &'a [&'a str],
}

pub struct OverlayRequest<'a> {
    pub item_reference: &'a str,
    /// The first query value, including an explicitly empty value.
    pub selected_listing_id: Option<&'a str>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct SellerOverlayRead<'a> {
    pub account_id: &'a str,
    pub catalog_item_id: &'a str,
    pub selected_listing_id: Option<&'a str>,
}

#[derive(Debug, PartialEq)]
pub struct SellerOverlay {
    pub account_offer_matches: Vec<Value>,
    pub seller_inventory_items: Vec<Value>,
    pub has_listing_stock_location: bool,
    pub selected_seller_listing: Option<Value>,
}

pub trait SellerOverlayReader {
    type Error;

    fn resolve_catalog_item_id(
        &self,
        reference: &str,
    ) -> impl Future<Output = Result<Option<String>, Self::Error>>;

    fn read_seller_overlay(
        &self,
        read: SellerOverlayRead<'_>,
    ) -> impl Future<Output = Result<SellerOverlay, Self::Error>>;
}

#[derive(Debug, PartialEq)]
pub enum OverlayReply {
    Unauthenticated,
    NotFound,
    Forbidden,
    Found(SellerOverlay),
}

impl OverlayReply {
    pub fn status(&self) -> u16 {
        match self {
            Self::Unauthenticated => 401,
            Self::NotFound => 404,
            Self::Forbidden => 403,
            Self::Found(_) => 200,
        }
    }

    /// The HTTP host supplies the normal request-local translator.
    pub fn into_json(self, translate: impl FnOnce(&'static str) -> String) -> Value {
        let (code, key) = match self {
            Self::Unauthenticated => (
                "unauthenticated",
                "discovery.features.itemDetail.api.route.auth.required",
            ),
            Self::NotFound => (
                "not_found",
                "discovery.features.itemDetail.api.route.item.not.found",
            ),
            Self::Forbidden => (
                "forbidden",
                "discovery.features.itemDetail.api.route.forbidden",
            ),
            Self::Found(overlay) => {
                return json!({
                    "accountOfferMatches": overlay.account_offer_matches,
                    "sellerInventoryItems": overlay.seller_inventory_items,
                    "hasListingStockLocation": overlay.has_listing_stock_location,
                    "selectedSellerListing": overlay.selected_seller_listing,
                });
            }
        };
        json!({ "error": { "code": code, "message": translate(key) } })
    }
}

pub async fn seller_overlay<R: SellerOverlayReader>(
    reader: &R,
    actor: Option<ResolvedOverlayActor<'_>>,
    request: OverlayRequest<'_>,
) -> Result<OverlayReply, R::Error> {
    let Some(actor) = actor else {
        return Ok(OverlayReply::Unauthenticated);
    };
    // Preserve the incumbent's 404-before-403 order for authenticated callers.
    let Some(catalog_item_id) = reader
        .resolve_catalog_item_id(request.item_reference)
        .await?
    else {
        return Ok(OverlayReply::NotFound);
    };
    let listings_view = actor.permissions.contains(&LISTINGS_VIEW);
    let review_offers = listings_view && actor.permissions.contains(&OFFERS_VIEW);
    let sell_on_item = listings_view && actor.permissions.contains(&LISTINGS_MANAGE);
    if !review_offers && !sell_on_item {
        return Ok(OverlayReply::Forbidden);
    }
    let mut result = reader
        .read_seller_overlay(SellerOverlayRead {
            account_id: actor.account_id,
            catalog_item_id: &catalog_item_id,
            selected_listing_id: request.selected_listing_id,
        })
        .await?;
    if !review_offers {
        result.account_offer_matches.clear();
    }
    if !sell_on_item {
        result.seller_inventory_items.clear();
        result.has_listing_stock_location = false;
        result.selected_seller_listing = None;
    }
    Ok(OverlayReply::Found(result))
}
