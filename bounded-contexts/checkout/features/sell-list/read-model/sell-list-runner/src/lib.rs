//! The leased Checkout sell list group: Checkout's own sell list facts,
//! Marketplace's offers and Settlement's payout readiness into Checkout's sell
//! list pages, all three subscriptions under the group's one lease, with the
//! group's truncating reset-and-replay recovery and the operator's
//! blocked-stream retry of any member. No bootstrap, wake or readiness.
//! Each stored fact becomes the statements of
//! `buildCheckoutSellListProjectionHandlers` with the values node-postgres
//! would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const PROJECTION: &str = "checkout.sell-list-projection";
pub const LEASE: &str = "projection-group:checkout.checkout.sell-list-projection";
pub const SUBSCRIPTION: &str = "checkout.checkout.sell-list-projection";
pub const CHECKOUT_KEY: &str = "checkout.sell-list-projection:checkout:v1";
pub const MARKETPLACE_KEY: &str = "checkout.sell-list-projection:marketplace:v3";
pub const SETTLEMENT_KEY: &str = "checkout.sell-list-projection:settlement:v1";
/// Each subscription's manifest `order`: Checkout, Marketplace, then Settlement.
pub const CHECKOUT_ORDER: u32 = 1;
pub const MARKETPLACE_ORDER: u32 = 23;
pub const SETTLEMENT_ORDER: u32 = 24;
/// The Checkout subscription's manifest event types, in its order.
pub const CHECKOUT_EVENT_TYPES: [&str; 4] = [
    "checkout.sell-list.line-added",
    "checkout.sell-list.line-quantity-set",
    "checkout.sell-list.line-removed",
    "checkout.sell-list.checkout-confirmed",
];
/// The Marketplace subscription's manifest event types, in its order.
pub const MARKETPLACE_EVENT_TYPES: [&str; 6] = [
    "marketplace.offer.submitted",
    "marketplace.offer.price-updated",
    "marketplace.offer.paused",
    "marketplace.offer.resumed",
    "marketplace.offer.withdrawn",
    "marketplace.offer.accepted",
];
/// The Settlement subscription's manifest event types.
pub const SETTLEMENT_EVENT_TYPES: [&str; 1] = ["settlement.payout-readiness.recorded"];
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &[
    "checkout_sell_list_line_pages",
    "checkout_sell_list_confirmation_pages",
    "checkout_sell_payout_readiness_pages",
    "checkout_sell_offer_pages",
];
pub const TRUNCATE: &str = "TRUNCATE TABLE checkout_sell_list_line_pages, checkout_sell_list_confirmation_pages, checkout_sell_payout_readiness_pages, checkout_sell_offer_pages";
const SELL_LIST_STREAM_PREFIX: &str = "checkout.sell-list-";

const fn replay(
    source: &'static str,
    version: i32,
    checkpoint: &'static str,
    event_types: &'static [&'static str],
) -> Replay {
    Replay {
        subscription: SUBSCRIPTION,
        projection: PROJECTION,
        source,
        target: "checkout",
        version,
        // The group declares no revision: the incumbent's default.
        revision: 1,
        checkpoint,
        lease: LEASE,
        event_types,
        checkpoint_stride: NonZeroUsize::new(100).unwrap(),
        cascades: Cascades::Disabled,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        transaction_seconds: None,
        pass_timeout: Duration::from_secs(40),
        rejected: "sell list mutation rejected",
        interrupted: "sell list transaction interrupted",
    }
}

pub const CHECKOUT: Replay = replay("checkout", 1, CHECKOUT_KEY, &CHECKOUT_EVENT_TYPES);
pub const MARKETPLACE: Replay = replay("marketplace", 3, MARKETPLACE_KEY, &MARKETPLACE_EVENT_TYPES);
pub const SETTLEMENT: Replay = replay("settlement", 1, SETTLEMENT_KEY, &SETTLEMENT_EVENT_TYPES);

/// `projectSellOfferStatus`: paused, resumed and withdrawn offers.
pub const STATUS: &str = "UPDATE checkout_sell_offer_pages
     SET status = $2,
         last_stream_version = $3,
         updated_at = $4
     WHERE offer_id = $1
       AND last_stream_version < $3";

/// `checkout.sell-list.line-added` with an offer: the seller's other line for the offer, or the line's other offer, goes first.
pub const LINE_REPLACED: &str = "DELETE FROM checkout_sell_list_line_pages
           WHERE seller_account_id = $1
             AND (line_id = $2 OR offer_id = $3)
             AND NOT (line_id = $2 AND offer_id = $3)";

/// `line-quantity-set` for a resolved seller, and each remaining line quantity of `checkout-confirmed`.
pub const QUANTITY_FOR_SELLER: &str = "UPDATE checkout_sell_list_line_pages
           SET quantity = $3,
               updated_at = $4
           WHERE seller_account_id = $1
             AND line_id = $2";

/// `line-quantity-set` without a seller.
pub const QUANTITY: &str = "UPDATE checkout_sell_list_line_pages
         SET quantity = $2,
             updated_at = $3
         WHERE line_id = $1";

/// `line-removed` for a resolved seller.
pub const REMOVE_FOR_SELLER: &str = "DELETE FROM checkout_sell_list_line_pages
           WHERE seller_account_id = $1
             AND line_id = $2";

/// `line-removed` without a seller.
pub const REMOVE: &str = "DELETE FROM checkout_sell_list_line_pages
         WHERE line_id = $1";

/// `checkout.sell-list.checkout-confirmed`'s confirmation.
pub const CONFIRMED: &str = "INSERT INTO checkout_sell_list_confirmation_pages (
           seller_account_id,
           confirmation_id,
           confirmed_at,
           readiness_evidence,
           seller_evidence,
           handoff_summary,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (seller_account_id, confirmation_id) DO UPDATE
         SET confirmed_at = EXCLUDED.confirmed_at,
             readiness_evidence = EXCLUDED.readiness_evidence,
             seller_evidence = EXCLUDED.seller_evidence,
             handoff_summary = EXCLUDED.handoff_summary,
             updated_at = EXCLUDED.updated_at";

/// `checkout-confirmed`'s completed lines.
pub const COMPLETED: &str = "DELETE FROM checkout_sell_list_line_pages
           WHERE seller_account_id = $1
              AND line_id = ANY($2::text[])";

/// `marketplace.offer.accepted` carrying the offer: the version-fenced upsert.
pub const ACCEPTED: &str = "INSERT INTO checkout_sell_offer_pages (
             offer_id,
             buyer_account_id,
             catalog_catalog_item_id,
             product_id,
             item_title,
             item_subtitle,
             selected_options,
             product_summary,
             price_amount,
             price_currency_code,
             quantity_requested,
             status,
             accepted_seller_account_id,
             accepted_at,
             created_at,
             updated_at,
             last_stream_version
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'accepted', $12, $13, $14, $14, $15)
           ON CONFLICT (offer_id) DO UPDATE SET
             buyer_account_id = EXCLUDED.buyer_account_id,
             catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
             product_id = EXCLUDED.product_id,
             item_title = EXCLUDED.item_title,
             item_subtitle = EXCLUDED.item_subtitle,
             selected_options = EXCLUDED.selected_options,
             product_summary = EXCLUDED.product_summary,
             price_amount = EXCLUDED.price_amount,
             price_currency_code = EXCLUDED.price_currency_code,
             quantity_requested = EXCLUDED.quantity_requested,
             status = EXCLUDED.status,
             accepted_seller_account_id = EXCLUDED.accepted_seller_account_id,
             accepted_at = EXCLUDED.accepted_at,
             updated_at = EXCLUDED.updated_at,
             last_stream_version = EXCLUDED.last_stream_version
           WHERE checkout_sell_offer_pages.last_stream_version < EXCLUDED.last_stream_version
           RETURNING offer_id";

/// `marketplace.offer.accepted` without the offer's fields: the version-fenced update.
pub const ACCEPTED_EXISTING: &str = "UPDATE checkout_sell_offer_pages
           SET status = 'accepted',
               accepted_seller_account_id = $2,
               accepted_at = $3,
               updated_at = $3,
               last_stream_version = $4
           WHERE offer_id = $1
             AND last_stream_version < $4
           RETURNING offer_id";

/// The seller's selected-offer line, once an acceptance applied.
pub const ACCEPTED_LINE: &str = "DELETE FROM checkout_sell_list_line_pages
         WHERE seller_account_id = $1
           AND line_type = 'selected-offer'
           AND offer_id = $2";

/// `marketplace.offer.submitted`.
pub const SUBMITTED: &str = "INSERT INTO checkout_sell_offer_pages (
           offer_id,
           buyer_account_id,
           catalog_catalog_item_id,
           product_id,
           item_title,
           item_subtitle,
           selected_options,
           product_summary,
           price_amount,
           price_currency_code,
           quantity_requested,
           status,
           accepted_seller_account_id,
           accepted_at,
           created_at,
           updated_at,
           last_stream_version
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'submitted', NULL, NULL, $12, $12, $13)
         ON CONFLICT (offer_id) DO UPDATE SET
           buyer_account_id = EXCLUDED.buyer_account_id,
           catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
           product_id = EXCLUDED.product_id,
           item_title = EXCLUDED.item_title,
           item_subtitle = EXCLUDED.item_subtitle,
           selected_options = EXCLUDED.selected_options,
           product_summary = EXCLUDED.product_summary,
           price_amount = EXCLUDED.price_amount,
           price_currency_code = EXCLUDED.price_currency_code,
           quantity_requested = EXCLUDED.quantity_requested,
           status = EXCLUDED.status,
           accepted_seller_account_id = NULL,
           accepted_at = NULL,
           updated_at = EXCLUDED.updated_at,
           last_stream_version = EXCLUDED.last_stream_version
         WHERE checkout_sell_offer_pages.last_stream_version < EXCLUDED.last_stream_version";

/// `marketplace.offer.price-updated`.
pub const PRICE: &str = "UPDATE checkout_sell_offer_pages
         SET price_amount = $2,
             price_currency_code = $3,
             updated_at = $4,
             last_stream_version = $5
         WHERE offer_id = $1
           AND last_stream_version < $5";

/// `settlement.payout-readiness.recorded`.
pub const PAYOUT: &str = "INSERT INTO checkout_sell_payout_readiness_pages (
           account_id,
           status,
           missing_requirements,
           updated_at,
           last_stream_version
         ) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (account_id) DO UPDATE
         SET status = EXCLUDED.status,
             missing_requirements = EXCLUDED.missing_requirements,
             updated_at = EXCLUDED.updated_at,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE checkout_sell_payout_readiness_pages.last_stream_version < EXCLUDED.last_stream_version";

/// `line-added` with an offer: upsert on the seller's offer.
pub const LINE_FOR_OFFER: &str = "INSERT INTO checkout_sell_list_line_pages (
           seller_account_id,
           line_id,
           line_type,
           offer_id,
           listing_id,
           buyer_account_id,
           buyer_display_name,
           offer_price_amount,
           offer_price_currency_code,
           offer_stream_version,
           listing_price_amount,
           listing_price_currency_code,
           listing_stream_version,
           catalog_catalog_item_id,
           product_id,
           item_title,
           item_subtitle,
           selected_options,
           product_summary,
           quantity,
           fallback_mode,
           minimum_listing_price_amount,
           created_at,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $23)
         ON CONFLICT (seller_account_id, offer_id) WHERE offer_id IS NOT NULL DO UPDATE
         SET line_id = EXCLUDED.line_id,
             line_type = EXCLUDED.line_type,
             offer_id = EXCLUDED.offer_id,
             listing_id = EXCLUDED.listing_id,
             buyer_account_id = EXCLUDED.buyer_account_id,
             buyer_display_name = EXCLUDED.buyer_display_name,
             offer_price_amount = EXCLUDED.offer_price_amount,
             offer_price_currency_code = EXCLUDED.offer_price_currency_code,
             offer_stream_version = EXCLUDED.offer_stream_version,
             listing_price_amount = EXCLUDED.listing_price_amount,
             listing_price_currency_code = EXCLUDED.listing_price_currency_code,
             listing_stream_version = EXCLUDED.listing_stream_version,
             catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
             product_id = EXCLUDED.product_id,
             item_title = EXCLUDED.item_title,
             item_subtitle = EXCLUDED.item_subtitle,
             selected_options = EXCLUDED.selected_options,
             product_summary = EXCLUDED.product_summary,
             quantity = EXCLUDED.quantity,
             fallback_mode = EXCLUDED.fallback_mode,
             minimum_listing_price_amount = EXCLUDED.minimum_listing_price_amount,
             updated_at = EXCLUDED.updated_at";

/// `line-added` without an offer: upsert on the seller's line.
pub const LINE: &str = "INSERT INTO checkout_sell_list_line_pages (
           seller_account_id,
           line_id,
           line_type,
           offer_id,
           listing_id,
           buyer_account_id,
           buyer_display_name,
           offer_price_amount,
           offer_price_currency_code,
           offer_stream_version,
           listing_price_amount,
           listing_price_currency_code,
           listing_stream_version,
           catalog_catalog_item_id,
           product_id,
           item_title,
           item_subtitle,
           selected_options,
           product_summary,
           quantity,
           fallback_mode,
           minimum_listing_price_amount,
           created_at,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $23)
         ON CONFLICT (seller_account_id, line_id) DO UPDATE
         SET line_id = EXCLUDED.line_id,
             line_type = EXCLUDED.line_type,
             offer_id = EXCLUDED.offer_id,
             listing_id = EXCLUDED.listing_id,
             buyer_account_id = EXCLUDED.buyer_account_id,
             buyer_display_name = EXCLUDED.buyer_display_name,
             offer_price_amount = EXCLUDED.offer_price_amount,
             offer_price_currency_code = EXCLUDED.offer_price_currency_code,
             offer_stream_version = EXCLUDED.offer_stream_version,
             listing_price_amount = EXCLUDED.listing_price_amount,
             listing_price_currency_code = EXCLUDED.listing_price_currency_code,
             listing_stream_version = EXCLUDED.listing_stream_version,
             catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
             product_id = EXCLUDED.product_id,
             item_title = EXCLUDED.item_title,
             item_subtitle = EXCLUDED.item_subtitle,
             selected_options = EXCLUDED.selected_options,
             product_summary = EXCLUDED.product_summary,
             quantity = EXCLUDED.quantity,
             fallback_mode = EXCLUDED.fallback_mode,
             minimum_listing_price_amount = EXCLUDED.minimum_listing_price_amount,
             updated_at = EXCLUDED.updated_at";

/// One statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// What follows the planned statements, read from the last one's rows.
#[derive(Debug, PartialEq)]
pub enum Then {
    Nothing,
    /// Run this statement when the last one returned a row (the incumbent's
    /// `projected.rows.length === 0` early return).
    IfReturned(Statement),
}

#[derive(Debug, PartialEq)]
pub struct Plan {
    pub statements: Vec<Statement>,
    pub then: Then,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// The incumbent's handler throws before its transaction commits: a
    /// confirmation's `remainingLineQuantities` that is not iterable or holds
    /// a null. Its strict-per-stream policy quarantines the stream, and so
    /// does this port.
    Poison(&'static str),
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// A payload array bound directly as text. The incumbent sends its
    /// node-postgres array literal; this port does not build it, so it stalls
    /// the group until an operator hands it back to the incumbent.
    ArrayBind(&'static str),
    /// A payload object bound directly as text, or inside the completed line
    /// ids' array literal. The incumbent sends `JSON.stringify` of the object
    /// in the key order its jsonb payload parsed to; this port does not
    /// reproduce that order, so it stalls.
    ObjectBind(&'static str),
}

fn data<'a>(row: &'a Fact, types: &[&str]) -> Result<Option<&'a Map<String, Value>>, Stop> {
    if !types.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    match &row.payload {
        Value::Object(data) => Ok(Some(data)),
        _ => Err(Stop::Data),
    }
}

/// The Checkout member's writes for the stored fact, or `None` for a type
/// outside its subscription.
pub fn checkout(row: &Fact) -> Result<Option<Plan>, Stop> {
    let Some(data) = data(row, &CHECKOUT_EVENT_TYPES)? else {
        return Ok(None);
    };
    checkout_plan(&row.kind, data, &row.stream, &row.recorded_at).map(Some)
}

/// The Marketplace member's writes for the stored fact, or `None` for a type
/// outside its subscription.
pub fn marketplace(row: &Fact) -> Result<Option<Plan>, Stop> {
    let Some(data) = data(row, &MARKETPLACE_EVENT_TYPES)? else {
        return Ok(None);
    };
    marketplace_plan(&row.kind, data, row.version, &row.recorded_at).map(Some)
}

/// The Settlement member's write for the stored fact, or `None` for a type
/// outside its subscription.
pub fn settlement(row: &Fact) -> Result<Option<Plan>, Stop> {
    let Some(data) = data(row, &SETTLEMENT_EVENT_TYPES)? else {
        return Ok(None);
    };
    let member = |name: &'static str| bind(data.get(name), name);
    Ok(Some(plan(
        PAYOUT,
        vec![
            member("accountId")?,
            member("status")?,
            Some(array_json(data.get("missingRequirements"))),
            or(member("recordedAt")?, &row.recorded_at),
            Some(row.version.to_string()),
        ],
        Then::Nothing,
    )))
}

fn plan(sql: &'static str, values: Vec<Option<String>>, then: Then) -> Plan {
    Plan {
        statements: vec![Statement { sql, values }],
        then,
    }
}

/// `value ?? fallback` for a bound member.
fn or(value: Option<String>, fallback: &str) -> Option<String> {
    value.or_else(|| Some(fallback.to_owned()))
}

/// `JSON.stringify(Array.isArray(value) ? value : [])`.
fn array_json(value: Option<&Value>) -> String {
    match value {
        Some(list @ Value::Array(_)) => js::stringify(list),
        _ => "[]".to_owned(),
    }
}

/// `resolveSellListSellerAccountId`: a non-blank string member as given,
/// otherwise the stream's id after the sell list prefix, which may be empty.
fn seller(data: &Map<String, Value>, stream: &str) -> Option<String> {
    match data.get("sellerAccountId") {
        Some(Value::String(s)) if !js::trim(s).is_empty() => Some(s.clone()),
        _ => stream
            .strip_prefix(SELL_LIST_STREAM_PREFIX)
            .map(str::to_owned),
    }
}

/// The Checkout handlers of `buildCheckoutSellListProjectionHandlers`.
/// `recorded_at` is `event.timing.recordedAt`. Every throw the handler can
/// reach is checked before any bind is refused: the incumbent quarantines
/// such a fact whatever it bound first, since its transaction rolls back.
pub fn checkout_plan(
    kind: &str,
    data: &Map<String, Value>,
    stream: &str,
    recorded_at: &str,
) -> Result<Plan, Stop> {
    let member = |name: &'static str| bind(data.get(name), name);
    let recorded = Some(recorded_at.to_owned());
    Ok(match kind {
        "checkout.sell-list.line-added" => {
            let text = |name: &str, value: &str, otherwise: &str| {
                Some(
                    if data.get(name) == Some(&Value::String(value.to_owned())) {
                        value
                    } else {
                        otherwise
                    }
                    .to_owned(),
                )
            };
            let offer = truthy(data.get("offerId"));
            let values = vec![
                member("sellerAccountId")?,
                member("lineId")?,
                text("lineType", "selected-offer", "product"),
                member("offerId")?,
                member("listingId")?,
                member("buyerAccountId")?,
                member("buyerDisplayName")?,
                member("offerPriceAmount")?,
                member("offerPriceCurrencyCode")?,
                member("offerStreamVersion")?,
                member("listingPriceAmount")?,
                member("listingPriceCurrencyCode")?,
                member("listingStreamVersion")?,
                member("catalogItemId")?,
                member("productId")?,
                member("itemTitle")?,
                member("itemSubtitle")?,
                Some(array_json(data.get("selectedOptions"))),
                member("productSummary")?,
                member("quantity")?,
                text("fallbackMode", "create-listing", "none"),
                member("minimumListingPriceAmount")?,
                recorded,
            ];
            let mut statements = Vec::new();
            if offer {
                statements.push(Statement {
                    sql: LINE_REPLACED,
                    values: vec![
                        member("sellerAccountId")?,
                        member("lineId")?,
                        member("offerId")?,
                    ],
                });
            }
            statements.push(Statement {
                sql: if offer { LINE_FOR_OFFER } else { LINE },
                values,
            });
            Plan {
                statements,
                then: Then::Nothing,
            }
        }
        "checkout.sell-list.line-quantity-set" => {
            match seller(data, stream).filter(|s| !s.is_empty()) {
                Some(seller) => plan(
                    QUANTITY_FOR_SELLER,
                    vec![
                        Some(seller),
                        member("lineId")?,
                        member("quantity")?,
                        recorded,
                    ],
                    Then::Nothing,
                ),
                None => plan(
                    QUANTITY,
                    vec![member("lineId")?, member("quantity")?, recorded],
                    Then::Nothing,
                ),
            }
        }
        "checkout.sell-list.line-removed" => match seller(data, stream).filter(|s| !s.is_empty()) {
            Some(seller) => plan(
                REMOVE_FOR_SELLER,
                vec![Some(seller), member("lineId")?],
                Then::Nothing,
            ),
            None => plan(REMOVE, vec![member("lineId")?], Then::Nothing),
        },
        _ => {
            // `for (const entry of data.remainingLineQuantities)` throws unless
            // it is iterable, and `entry.lineId` throws on a null entry. A
            // string iterates its characters and any entry that is not an
            // object reads undefined members: an update of no line.
            let remaining: &[Value] = match data.get("remainingLineQuantities") {
                Some(Value::Array(entries)) => entries,
                Some(Value::String(_)) => &[],
                _ => return Err(Stop::Poison("remainingLineQuantities")),
            };
            if remaining.iter().any(Value::is_null) {
                return Err(Stop::Poison("remainingLineQuantities"));
            }
            let seller = member("sellerAccountId")?;
            let mut statements = vec![Statement {
                sql: CONFIRMED,
                values: vec![
                    seller.clone(),
                    member("confirmationId")?,
                    member("confirmedAt")?,
                    // JSON.stringify(undefined) is undefined, which binds NULL.
                    data.get("readinessEvidence").map(js::stringify),
                    data.get("sellerEvidence").map(js::stringify),
                    data.get("handoffSummary").map(js::stringify),
                    recorded.clone(),
                ],
            }];
            if let Some(Value::Array(ids)) = data.get("completedLineIds")
                && !ids.is_empty()
            {
                if holds_object(ids) {
                    return Err(Stop::ObjectBind("completedLineIds"));
                }
                statements.push(Statement {
                    sql: COMPLETED,
                    values: vec![seller.clone(), Some(array_string(ids))],
                });
            }
            for entry in remaining {
                let Value::Object(entry) = entry else {
                    continue;
                };
                statements.push(Statement {
                    sql: QUANTITY_FOR_SELLER,
                    values: vec![
                        seller.clone(),
                        bind(entry.get("lineId"), "lineId")?,
                        bind(entry.get("quantity"), "quantity")?,
                        recorded.clone(),
                    ],
                });
            }
            Plan {
                statements,
                then: Then::Nothing,
            }
        }
    })
}

/// The Marketplace handlers of `buildCheckoutSellListProjectionHandlers`.
pub fn marketplace_plan(
    kind: &str,
    data: &Map<String, Value>,
    stream_version: i64,
    recorded_at: &str,
) -> Result<Plan, Stop> {
    let member = |name: &'static str| bind(data.get(name), name);
    let version = Some(stream_version.to_string());
    let recorded = Some(recorded_at.to_owned());
    let status = |status: &str| {
        Ok::<_, Stop>(plan(
            STATUS,
            vec![
                member("offerId")?,
                Some(status.to_owned()),
                version.clone(),
                recorded.clone(),
            ],
            Then::Nothing,
        ))
    };
    Ok(match kind {
        "marketplace.offer.submitted" => plan(
            SUBMITTED,
            vec![
                member("offerId")?,
                member("buyerAccountId")?,
                member("catalogItemId")?,
                member("productId")?,
                member("itemTitle")?,
                member("itemSubtitle")?,
                Some(array_json(data.get("selectedOptions"))),
                member("productSummary")?,
                member("priceAmount")?,
                member("priceCurrencyCode")?,
                member("quantityRequested")?,
                recorded,
                version,
            ],
            Then::Nothing,
        ),
        "marketplace.offer.price-updated" => plan(
            PRICE,
            vec![
                member("offerId")?,
                member("priceAmount")?,
                member("priceCurrencyCode")?,
                recorded,
                version,
            ],
            Then::Nothing,
        ),
        "marketplace.offer.paused" => status("paused")?,
        "marketplace.offer.resumed" => status("submitted")?,
        "marketplace.offer.withdrawn" => status("withdrawn")?,
        _ => {
            let accepted = or(member("acceptedAt")?, recorded_at);
            let line = Statement {
                sql: ACCEPTED_LINE,
                values: vec![member("sellerAccountId")?, member("offerId")?],
            };
            let carried = [
                "buyerAccountId",
                "catalogItemId",
                "productId",
                "itemTitle",
                "priceAmount",
            ]
            .iter()
            .all(|name| truthy(data.get(*name)));
            if carried {
                plan(
                    ACCEPTED,
                    vec![
                        member("offerId")?,
                        member("buyerAccountId")?,
                        member("catalogItemId")?,
                        member("productId")?,
                        member("itemTitle")?,
                        member("itemSubtitle")?,
                        Some(array_json(data.get("selectedOptions"))),
                        member("productSummary")?,
                        member("priceAmount")?,
                        member("priceCurrencyCode")?,
                        or(member("quantityRequested")?, "1"),
                        member("sellerAccountId")?,
                        accepted,
                        recorded,
                        version,
                    ],
                    Then::IfReturned(line),
                )
            } else {
                plan(
                    ACCEPTED_EXISTING,
                    vec![
                        member("offerId")?,
                        member("sellerAccountId")?,
                        accepted,
                        version,
                    ],
                    Then::IfReturned(line),
                )
            }
        }
    })
}

/// Whether an array literal would carry an object's `JSON.stringify`.
fn holds_object(items: &[Value]) -> bool {
    items.iter().any(|item| match item {
        Value::Object(_) => true,
        Value::Array(nested) => holds_object(nested),
        _ => false,
    })
}

/// JavaScript truthiness of a payload member.
fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`. An
/// array or object is refused (see `Stop`).
pub fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Stop> {
    Ok(match value {
        Some(Value::Array(_)) => return Err(Stop::ArrayBind(name)),
        Some(Value::Object(_)) => return Err(Stop::ObjectBind(name)),
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(other) => Some(js::stringify(other)),
    })
}

/// node-postgres's `arrayString`: NULL for null, a nested array in braces, and
/// any other element its `prepareValue` text, quoted with backslash escapes.
/// Objects are refused before this is built.
pub fn array_string(items: &[Value]) -> String {
    let mut out = String::from("{");
    for (i, item) in items.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        match item {
            Value::Null => out.push_str("NULL"),
            Value::Array(nested) => out.push_str(&array_string(nested)),
            Value::String(s) => escape_element(s, &mut out),
            Value::Bool(b) => escape_element(&b.to_string(), &mut out),
            other => escape_element(&js::stringify(other), &mut out),
        }
    }
    out.push('}');
    out
}

fn escape_element(text: &str, out: &mut String) {
    out.push('"');
    out.push_str(&text.replace('\\', "\\\\").replace('"', "\\\""));
    out.push('"');
}
