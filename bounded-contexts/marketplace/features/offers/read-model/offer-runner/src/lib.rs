//! The leased Marketplace offer projection replay pass, its truncating
//! recovery and the operator's blocked-stream retry. No bootstrap, wake,
//! readiness or serving change. Each stored fact becomes the statements of the
//! incumbent `buildMarketplaceOfferProjectionHandlers` with node-postgres's
//! binds over the passthrough payload, then the buyer and seller realtime
//! patches read back from the pages. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

/// The buyer and seller realtime values, read back from the pages.
pub mod matches;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "marketplace.marketplace-offer-projection";
pub const PROJECTION: &str = "marketplace-offer-projection";
pub const CHECKPOINT: &str = "marketplace-offer-projection:marketplace:v1";
pub const LEASE: &str = "projection-group:marketplace.marketplace-offer-projection";
/// The worker graph's order (the handler set's sorted names), which the event
/// page binds.
pub const EVENT_TYPES: [&str; 11] = [
    "marketplace.offer.accepted",
    "marketplace.offer.buyer-muted",
    "marketplace.offer.buyer-policy-bound",
    "marketplace.offer.buyer-unmuted",
    "marketplace.offer.managed-evaluated",
    "marketplace.offer.match-declined",
    "marketplace.offer.paused",
    "marketplace.offer.price-updated",
    "marketplace.offer.resumed",
    "marketplace.offer.submitted",
    "marketplace.offer.withdrawn",
];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["marketplace."];
/// The group's `ownedTables`, which its reset truncates together.
pub const OWNED_TABLES: &[&str] = &[
    "marketplace_offer_pages",
    "marketplace_offer_seller_controls",
    "marketplace_offer_seller_declines",
];
pub const TRUNCATE: &str = "TRUNCATE TABLE marketplace_offer_pages, marketplace_offer_seller_controls, marketplace_offer_seller_declines";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "marketplace",
    target: "marketplace",
    version: 1,
    revision: 4,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "marketplace offer mutation rejected",
    interrupted: "marketplace offer transaction interrupted",
};

// The incumbent's statements, byte for byte.
/// An offer paused, resumed or withdrawn.
pub const STATUS_SQL: &str = r#"UPDATE marketplace_offer_pages
         SET status = $2,
             last_stream_version = $3,
             updated_at = $4
         WHERE offer_id = $1
           AND last_stream_version < $3"#;
/// A managed evaluation moves the page's version only.
pub const EVALUATED_SQL: &str = r#"UPDATE marketplace_offer_pages SET last_stream_version = $2 WHERE offer_id = $1 AND last_stream_version < $2"#;
/// A bound buyer policy moves the page's version only.
pub const POLICY_BOUND_SQL: &str = r#"UPDATE marketplace_offer_pages SET last_stream_version = $2
         WHERE offer_id = $1 AND last_stream_version < $2"#;
pub const SUBMITTED_SQL: &str = r#"INSERT INTO marketplace_offer_pages (
          offer_id,
          buyer_account_id,
          catalog_catalog_item_id,
          product_id,
          item_title,
          item_subtitle,
          selected_options,
          product_summary,
          shipping_destination_snapshot,
          price_amount,
          price_currency_code,
          last_stream_version,
          quantity_requested,
          status,
          accepted_seller_account_id,
          accepted_at,
          created_at,
          updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'submitted', NULL, NULL, $14, $14
        )
        ON CONFLICT (offer_id) DO UPDATE SET
          buyer_account_id = EXCLUDED.buyer_account_id,
          catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
          product_id = EXCLUDED.product_id,
          item_title = EXCLUDED.item_title,
          item_subtitle = EXCLUDED.item_subtitle,
          selected_options = EXCLUDED.selected_options,
          product_summary = EXCLUDED.product_summary,
          shipping_destination_snapshot = EXCLUDED.shipping_destination_snapshot,
          price_amount = EXCLUDED.price_amount,
          price_currency_code = EXCLUDED.price_currency_code,
          last_stream_version = EXCLUDED.last_stream_version,
          quantity_requested = EXCLUDED.quantity_requested,
          status = EXCLUDED.status,
          accepted_seller_account_id = EXCLUDED.accepted_seller_account_id,
          accepted_at = EXCLUDED.accepted_at,
          updated_at = EXCLUDED.updated_at
        WHERE marketplace_offer_pages.last_stream_version < EXCLUDED.last_stream_version"#;
pub const PRICE_SQL: &str = r#"UPDATE marketplace_offer_pages
         SET price_amount = $2,
             price_currency_code = $3,
             last_stream_version = $4,
             updated_at = $5
         WHERE offer_id = $1
           AND last_stream_version < $4"#;
pub const ACCEPTED_SQL: &str = r#"UPDATE marketplace_offer_pages
         SET status = 'accepted',
             accepted_seller_account_id = $2,
             accepted_listing_id = $3,
             accepted_inventory_item_id = $4,
             listing_evidence_policy_hash = $5,
             listing_evidence_snapshot_hash = $6,
             price_amount = $7,
             price_currency_code = $8,
             last_stream_version = $9,
             accepted_at = $10,
             updated_at = $10
         WHERE offer_id = $1
           AND last_stream_version < $9"#;
/// The seller's decline of one offer against one listing.
pub const DECLINE_SQL: &str = r#"INSERT INTO marketplace_offer_seller_declines (
          seller_account_id,
          buyer_account_id,
          listing_id,
          product_id,
          offer_id,
          offer_price_amount,
          offer_price_currency_code,
          listing_price_amount,
          listing_price_currency_code,
          declined_at,
          lowball_cooldown_until
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        ON CONFLICT (seller_account_id, listing_id, offer_id) DO UPDATE SET
          declined_at = EXCLUDED.declined_at,
          lowball_cooldown_until = EXCLUDED.lowball_cooldown_until"#;
/// The seller's running decline counts for the buyer and listing. A replay of
/// the same fact would count twice, which the application ledger prevents.
pub const DECLINED_SQL: &str = r#"INSERT INTO marketplace_offer_seller_controls (
          seller_account_id,
          buyer_account_id,
          listing_id,
          product_id,
          declined_offer_count,
          lowball_decline_count,
          last_lowball_declined_amount,
          last_lowball_declined_currency_code,
          lowball_cooldown_until,
          updated_at
        ) VALUES ($1, $2, $3, $4, 1, $5, $6, $7, $8, $9)
        ON CONFLICT (seller_account_id, buyer_account_id, listing_id) DO UPDATE SET
          product_id = EXCLUDED.product_id,
          declined_offer_count = marketplace_offer_seller_controls.declined_offer_count + 1,
          lowball_decline_count = EXCLUDED.lowball_decline_count,
          last_lowball_declined_amount = COALESCE(
            EXCLUDED.last_lowball_declined_amount,
            marketplace_offer_seller_controls.last_lowball_declined_amount
          ),
          last_lowball_declined_currency_code = COALESCE(
            EXCLUDED.last_lowball_declined_currency_code,
            marketplace_offer_seller_controls.last_lowball_declined_currency_code
          ),
          lowball_cooldown_until = COALESCE(
            EXCLUDED.lowball_cooldown_until,
            marketplace_offer_seller_controls.lowball_cooldown_until
          ),
          updated_at = EXCLUDED.updated_at"#;
pub const MUTED_SQL: &str = r#"INSERT INTO marketplace_offer_seller_controls (
          seller_account_id,
          buyer_account_id,
          listing_id,
          product_id,
          muted_at,
          updated_at
        ) VALUES ($1, $2, $3, $4, $5, $5)
        ON CONFLICT (seller_account_id, buyer_account_id, listing_id) DO UPDATE SET
          product_id = EXCLUDED.product_id,
          muted_at = EXCLUDED.muted_at,
          updated_at = EXCLUDED.updated_at"#;
pub const UNMUTED_SQL: &str = r#"UPDATE marketplace_offer_seller_controls
         SET muted_at = NULL,
             updated_at = $4
         WHERE seller_account_id = $1
           AND buyer_account_id = $2
           AND listing_id = $3"#;

/// A statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// What one fact writes: its statements in order, then the realtime patches
/// of `patched`, the offer they are read back for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Plan {
    pub statements: Vec<Statement>,
    pub patched: Option<String>,
}

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// An array or object where the incumbent binds a scalar, or an offer id
    /// that is not a string where it names the patches. This port does not
    /// build the incumbent's text for one; the group stalls.
    Coercion(&'static str),
    /// The incumbent handler throws a plain error, which quarantines the
    /// stream on both sides.
    Throw,
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
fn bind(data: &Map<String, Value>, name: &'static str) -> Result<Option<String>, Stop> {
    Ok(match data.get(name) {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(number @ Value::Number(_)) => Some(js::stringify(number)),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Coercion(name)),
    })
}

/// JavaScript's truthiness of a payload member.
fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|n| n != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

/// The offer whose patches the fact records. A missing or null id matches no
/// page, so the incumbent's read back finds nothing to patch.
fn patched(data: &Map<String, Value>) -> Result<Option<String>, Stop> {
    match data.get("offerId") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(id)) => Ok(Some(id.clone())),
        Some(_) => Err(Stop::Coercion("offerId")),
    }
}

/// The incumbent's statements for a handled fact, `None` for another type.
/// The version guards are in the SQL.
pub fn plan(row: &Fact) -> Result<Option<Plan>, Stop> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let version = Some(row.version.to_string());
    let at = Some(row.recorded_at.clone());
    let get = |name| bind(data, name);
    let one = |sql, values| vec![Statement { sql, values }];
    let status = |status: &str| -> Result<Plan, Stop> {
        Ok(Plan {
            statements: one(
                STATUS_SQL,
                vec![
                    get("offerId")?,
                    Some(status.to_owned()),
                    version.clone(),
                    at.clone(),
                ],
            ),
            patched: patched(data)?,
        })
    };
    let unpatched = |sql, values| Plan {
        statements: one(sql, values),
        patched: None,
    };
    Ok(Some(match kind {
        "marketplace.offer.paused" => status("paused")?,
        "marketplace.offer.resumed" => status("submitted")?,
        "marketplace.offer.withdrawn" => status("withdrawn")?,
        "marketplace.offer.managed-evaluated" => {
            unpatched(EVALUATED_SQL, vec![get("offerId")?, version])
        }
        "marketplace.offer.buyer-policy-bound" => {
            unpatched(POLICY_BOUND_SQL, vec![get("offerId")?, version])
        }
        "marketplace.offer.submitted" => Plan {
            statements: one(
                SUBMITTED_SQL,
                vec![
                    get("offerId")?,
                    get("buyerAccountId")?,
                    get("catalogItemId")?,
                    get("productId")?,
                    get("itemTitle")?,
                    get("itemSubtitle")?,
                    Some(match data.get("selectedOptions") {
                        Some(options @ Value::Array(_)) => js::stringify(options),
                        _ => "[]".to_owned(),
                    }),
                    get("productSummary")?,
                    // `JSON.stringify(undefined)` is undefined, bound as NULL.
                    data.get("shippingDestinationSnapshot").map(js::stringify),
                    get("priceAmount")?,
                    get("priceCurrencyCode")?,
                    version,
                    get("quantityRequested")?,
                    at,
                ],
            ),
            patched: patched(data)?,
        },
        "marketplace.offer.price-updated" => Plan {
            statements: one(
                PRICE_SQL,
                vec![
                    get("offerId")?,
                    get("priceAmount")?,
                    get("priceCurrencyCode")?,
                    version,
                    at,
                ],
            ),
            patched: patched(data)?,
        },
        "marketplace.offer.accepted" => {
            // Reading `snapshotHash` of null or undefined throws before any
            // query; any other value without that member reads undefined.
            let snapshot_hash = match data.get("listingEvidenceSnapshot") {
                None | Some(Value::Null) => return Err(Stop::Throw),
                Some(Value::Object(snapshot)) => bind(snapshot, "snapshotHash")?,
                Some(_) => None,
            };
            Plan {
                statements: one(
                    ACCEPTED_SQL,
                    vec![
                        get("offerId")?,
                        get("sellerAccountId")?,
                        get("listingId")?,
                        get("inventoryItemId")?,
                        get("listingEvidencePolicyHash")?,
                        snapshot_hash,
                        get("priceAmount")?,
                        get("priceCurrencyCode")?,
                        version,
                        get("acceptedAt")?,
                    ],
                ),
                patched: patched(data)?,
            }
        }
        "marketplace.offer.match-declined" => {
            let cooling = truthy(data.get("lowballCooldownUntil"));
            let when_cooling = |name| if cooling { get(name) } else { Ok(None) };
            Plan {
                statements: vec![
                    Statement {
                        sql: DECLINE_SQL,
                        values: vec![
                            get("sellerAccountId")?,
                            get("buyerAccountId")?,
                            get("listingId")?,
                            get("productId")?,
                            get("offerId")?,
                            get("offerPriceAmount")?,
                            get("offerPriceCurrencyCode")?,
                            get("listingPriceAmount")?,
                            get("listingPriceCurrencyCode")?,
                            get("declinedAt")?,
                            get("lowballCooldownUntil")?,
                        ],
                    },
                    Statement {
                        sql: DECLINED_SQL,
                        values: vec![
                            get("sellerAccountId")?,
                            get("buyerAccountId")?,
                            get("listingId")?,
                            get("productId")?,
                            get("lowballDeclineCount")?,
                            when_cooling("offerPriceAmount")?,
                            when_cooling("offerPriceCurrencyCode")?,
                            get("lowballCooldownUntil")?,
                            get("declinedAt")?,
                        ],
                    },
                ],
                patched: patched(data)?,
            }
        }
        "marketplace.offer.buyer-muted" => Plan {
            statements: one(
                MUTED_SQL,
                vec![
                    get("sellerAccountId")?,
                    get("buyerAccountId")?,
                    get("listingId")?,
                    get("productId")?,
                    get("mutedAt")?,
                ],
            ),
            // `if (data.offerId)`: a falsy id of any type patches nothing.
            patched: if truthy(data.get("offerId")) {
                patched(data)?
            } else {
                None
            },
        },
        // The last handled type: a buyer unmuted.
        _ => unpatched(
            UNMUTED_SQL,
            vec![
                get("sellerAccountId")?,
                get("buyerAccountId")?,
                get("listingId")?,
                get("unmutedAt")?,
            ],
        ),
    }))
}
