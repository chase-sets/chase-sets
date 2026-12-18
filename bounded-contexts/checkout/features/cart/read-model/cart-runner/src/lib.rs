//! The leased Checkout cart line-page replay pass, its truncating
//! reset-and-replay recovery and the operator's blocked-stream retry. No
//! bootstrap, wake, readiness or inline apply. Each stored cart fact becomes
//! the writes of the incumbent `buildCheckoutCartProjectionHandlers` with the
//! values node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay};
use serde_json::Value;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "checkout.checkout.cart-projection";
pub const PROJECTION: &str = "checkout.cart-projection";
pub const CHECKPOINT: &str = "checkout.cart-projection:checkout:v1";
pub const LEASE: &str = "projection-group:checkout.checkout.cart-projection";
pub const LINE_ADDED: &str = "checkout.cart.line-added";
pub const QUANTITY_SET: &str = "checkout.cart.line-quantity-set";
pub const FULFILLMENT_SET: &str = "checkout.cart.line-fulfillment-set";
pub const LINE_REMOVED: &str = "checkout.cart.line-removed";
pub const CHECKED_OUT: &str = "checkout.cart.checked-out";
pub const CLAIMED: &str = "checkout.cart.claimed-by-account";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 6] = [
    CHECKED_OUT,
    CLAIMED,
    LINE_ADDED,
    FULFILLMENT_SET,
    QUANTITY_SET,
    LINE_REMOVED,
];
/// The incumbent's `streamPrefixes`.
pub const STREAM_PREFIXES: &[&str] = &["checkout."];
/// The prefix `extractIdFromStreamId` strips from a cart stream.
pub const CART_STREAM: &str = "checkout.cart-";
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &["checkout_cart_line_pages", "checkout_cart_claims"];
pub const TRUNCATE: &str = "TRUNCATE TABLE checkout_cart_line_pages, checkout_cart_claims";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "checkout",
    target: "checkout",
    version: 1,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "cart mutation rejected",
    interrupted: "cart transaction interrupted",
};

pub const ADDED: &str = "INSERT INTO checkout_cart_line_pages (
           buyer_account_id,
           line_id,
           catalog_catalog_item_id,
           product_id,
           item_language_code,
           item_title,
           item_subtitle,
           item_image_url,
           item_image_srcset,
           item_image_loading_url,
           item_image_loading_alt,
           item_image_loading_srcset,
           selected_options,
           product_summary,
           quantity,
           fulfillment_mode,
           locked_listing_id,
           selected_listing_id,
           selected_listing_seller_account_id,
           selected_listing_seller_display_name,
           selected_listing_seller_slug,
           selected_listing_price_amount,
           selected_listing_price_currency_code,
           selected_listing_stream_version,
           selected_listing_snapshot_source,
           selected_listing_snapshot_captured_at,
           seller_preference_id,
           availability_state,
           created_at,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $29)
         ON CONFLICT (buyer_account_id, line_id) DO UPDATE
         SET catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
             product_id = EXCLUDED.product_id,
             item_language_code = EXCLUDED.item_language_code,
             item_title = EXCLUDED.item_title,
             item_subtitle = EXCLUDED.item_subtitle,
             item_image_url = EXCLUDED.item_image_url,
             item_image_srcset = EXCLUDED.item_image_srcset,
             item_image_loading_url = EXCLUDED.item_image_loading_url,
             item_image_loading_alt = EXCLUDED.item_image_loading_alt,
             item_image_loading_srcset = EXCLUDED.item_image_loading_srcset,
             selected_options = EXCLUDED.selected_options,
             product_summary = EXCLUDED.product_summary,
             quantity = EXCLUDED.quantity,
             fulfillment_mode = EXCLUDED.fulfillment_mode,
             locked_listing_id = EXCLUDED.locked_listing_id,
             selected_listing_id = EXCLUDED.selected_listing_id,
             selected_listing_seller_account_id = EXCLUDED.selected_listing_seller_account_id,
             selected_listing_seller_display_name = EXCLUDED.selected_listing_seller_display_name,
             selected_listing_seller_slug = EXCLUDED.selected_listing_seller_slug,
             selected_listing_price_amount = EXCLUDED.selected_listing_price_amount,
             selected_listing_price_currency_code = EXCLUDED.selected_listing_price_currency_code,
             selected_listing_stream_version = EXCLUDED.selected_listing_stream_version,
             selected_listing_snapshot_source = EXCLUDED.selected_listing_snapshot_source,
             selected_listing_snapshot_captured_at = EXCLUDED.selected_listing_snapshot_captured_at,
             seller_preference_id = EXCLUDED.seller_preference_id,
             availability_state = EXCLUDED.availability_state,
             updated_at = EXCLUDED.updated_at";

pub const QUANTITY: &str = "UPDATE checkout_cart_line_pages
         SET quantity = $3,
             updated_at = $4
         WHERE buyer_account_id = $1
           AND line_id = $2";

pub const FULFILLMENT: &str = "UPDATE checkout_cart_line_pages
         SET fulfillment_mode = $3,
             locked_listing_id = $4,
             selected_listing_id = $5,
             selected_listing_seller_account_id = $6,
             selected_listing_seller_display_name = $7,
             selected_listing_seller_slug = $8,
             selected_listing_price_amount = $9,
             selected_listing_price_currency_code = $10,
             selected_listing_stream_version = $11,
             selected_listing_snapshot_source = $12,
             selected_listing_snapshot_captured_at = $13,
             seller_preference_id = $14,
             availability_state = $15,
             updated_at = $16
         WHERE buyer_account_id = $1
           AND line_id = $2";

pub const REMOVED: &str = "DELETE FROM checkout_cart_line_pages
         WHERE buyer_account_id = $1
           AND line_id = $2";

pub const CHECKOUT: &str = "DELETE FROM checkout_cart_line_pages
         WHERE buyer_account_id = $1";

/// `reconcileCheckoutCartClaim`: the alias insert, then its read-back.
pub const CLAIM: &str = "INSERT INTO checkout_cart_claims (source_owner_key, account_id)
     VALUES ($1, $2)
     ON CONFLICT (source_owner_key) DO NOTHING";

pub const CLAIM_READ: &str = "SELECT claim.source_owner_key, claim.account_id
     FROM checkout_cart_claims AS claim
     WHERE claim.source_owner_key = $1";

/// The selected listing snapshot members the incumbent binds, in placeholder
/// order.
pub const SNAPSHOT_MEMBERS: [&str; 8] = [
    "listingId",
    "sellerAccountId",
    "sellerDisplayName",
    "sellerSlug",
    "priceAmount",
    "priceCurrencyCode",
    "listingStreamVersion",
    "source",
];

/// The statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// What a fact does.
#[derive(Debug, PartialEq)]
pub enum Plan {
    /// One line-page write.
    Write(Statement),
    /// `reconcileCheckoutCartClaim` for a checked pair: insert the alias,
    /// read it back, and throw unless it names this account.
    Claim { source: String, account: String },
}

#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// A payload array bound directly, which node-postgres sends as a
    /// PostgreSQL array literal. This port does not build those; the group
    /// stalls until an operator hands it back to the incumbent.
    ArrayBind(&'static str),
    /// A payload object bound directly, which node-postgres sends as its
    /// `JSON.stringify` text in the member order JavaScript gives the parsed
    /// jsonb. This port does not rebuild that order; the group stalls until
    /// an operator hands it back to the incumbent.
    ObjectBind(&'static str),
    /// The incumbent's handler throws before writing: a stream outside
    /// `checkout.cart-` for a handler that reads it, or a claim whose identity
    /// `requireCheckoutCartClaimIdentity` or the stream refuses. Its
    /// strict-per-stream policy quarantines the stream, and so does this port.
    Throw,
}

impl Outcome {
    /// Whether the incumbent applies the fact and this port stalls instead.
    pub fn stalls(&self) -> bool {
        !matches!(self, Outcome::Throw)
    }
}

/// The incumbent's writes for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Plan>, Outcome> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Outcome::Data)?;
    let member = |name: &'static str| bind(data.get(name), name);
    let recorded = || Some(row.recorded_at.clone());
    // `data.selectedListingSnapshot ?? null`; a member of anything but an
    // object is undefined.
    let snapshot = match data.get("selectedListingSnapshot") {
        None | Some(Value::Null) => None,
        Some(value) => Some(value),
    };
    let snapshot_members = || -> Result<Vec<Option<String>>, Outcome> {
        let mut values = Vec::with_capacity(SNAPSHOT_MEMBERS.len() + 1);
        for name in SNAPSHOT_MEMBERS {
            values.push(bind(
                snapshot.and_then(Value::as_object).and_then(|s| s.get(name)),
                name,
            )?);
        }
        // `selectedListing ? event.timing.recordedAt : null`.
        values.push(if snapshot.is_some_and(truthy) {
            recorded()
        } else {
            None
        });
        Ok(values)
    };
    let mode = || {
        Some(
            if data.get("fulfillmentMode") == Some(&Value::String("locked-listing".into())) {
                "locked-listing"
            } else {
                "optimize"
            }
            .to_owned(),
        )
    };
    let statement = match kind {
        LINE_ADDED => {
            let mut values = vec![
                member("buyerAccountId")?,
                member("lineId")?,
                member("catalogItemId")?,
                member("productId")?,
                member("itemLanguageCode")?,
                member("itemTitle")?,
                member("itemSubtitle")?,
                member("itemImageUrl")?,
                member("itemImageSrcSet")?,
                member("itemImageLoadingUrl")?,
                member("itemImageLoadingAlt")?,
                member("itemImageLoadingSrcSet")?,
                // JSON.stringify(Array.isArray(selectedOptions) ? selectedOptions : []).
                Some(match data.get("selectedOptions") {
                    Some(list @ Value::Array(_)) => stringify(list),
                    _ => "[]".to_owned(),
                }),
                member("productSummary")?,
                member("quantity")?,
                mode(),
                member("lockedListingId")?,
            ];
            values.extend(snapshot_members()?);
            values.push(member("sellerPreferenceId")?);
            // `data.availabilityState ?? "available"`.
            values.push(match data.get("availabilityState") {
                None | Some(Value::Null) => Some("available".to_owned()),
                value => bind(value, "availabilityState")?,
            });
            values.push(recorded());
            Statement { sql: ADDED, values }
        }
        QUANTITY_SET => {
            let buyer = buyer(&row.stream)?;
            Statement {
                sql: QUANTITY,
                values: vec![buyer, member("lineId")?, member("quantity")?, recorded()],
            }
        }
        FULFILLMENT_SET => {
            let buyer = buyer(&row.stream)?;
            let mut values = vec![buyer, member("lineId")?, mode(), member("lockedListingId")?];
            values.extend(snapshot_members()?);
            values.push(member("sellerPreferenceId")?);
            values.push(member("availabilityState")?);
            values.push(recorded());
            Statement {
                sql: FULFILLMENT,
                values,
            }
        }
        LINE_REMOVED => {
            let buyer = buyer(&row.stream)?;
            Statement {
                sql: REMOVED,
                values: vec![buyer, member("lineId")?],
            }
        }
        CHECKED_OUT => Statement {
            sql: CHECKOUT,
            values: vec![member("buyerAccountId")?],
        },
        _ => {
            let source = exact(data.get("sourceOwnerKey"), "anon_").ok_or(Outcome::Throw)?;
            let account = exact(data.get("accountId"), "acc_").ok_or(Outcome::Throw)?;
            if source == account || row.stream.strip_prefix(CART_STREAM) != Some(source) {
                return Err(Outcome::Throw);
            }
            return Ok(Some(Plan::Claim {
                source: source.to_owned(),
                account: account.to_owned(),
            }));
        }
    };
    Ok(Some(Plan::Write(statement)))
}

/// `extractIdFromStreamId(streamId, "checkout.cart-")`, which throws when
/// the stream lacks the prefix.
fn buyer(stream: &str) -> Result<Option<String>, Outcome> {
    stream
        .strip_prefix(CART_STREAM)
        .map(|id| Some(id.to_owned()))
        .ok_or(Outcome::Throw)
}

/// `isExactPrefixedIdentity`: a string with the prefix, a non-empty rest and
/// no ECMAScript `\s` character.
fn exact<'a>(value: Option<&'a Value>, prefix: &str) -> Option<&'a str> {
    let value = value?.as_str()?;
    (value.len() > prefix.len() && value.starts_with(prefix) && !value.chars().any(js_space))
        .then_some(value)
}

/// ECMAScript WhiteSpace and LineTerminator, the code points `\s` matches.
fn js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n'
            | '\u{b}'
            | '\u{c}'
            | '\r'
            | ' '
            | '\u{a0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200a}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202f}'
            | '\u{205f}'
            | '\u{3000}'
            | '\u{feff}'
    )
}

/// JavaScript truthiness of a parsed JSON value.
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
/// Arrays and objects are refused (see [`Outcome`]).
fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Outcome> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(Value::Number(n)) => Some(number(n.as_f64().unwrap_or(f64::NAN))),
        Some(Value::Array(_)) => return Err(Outcome::ArrayBind(name)),
        Some(Value::Object(_)) => return Err(Outcome::ObjectBind(name)),
    })
}

/// JavaScript's `String(n)`.
fn number(n: f64) -> String {
    ryu_js::Buffer::new().format(n).to_owned()
}

/// `JSON.stringify` of a value parsed from stored JSON. Numbers take
/// JavaScript's form (`1.0` becomes `1`, integers past 2^53 round, and a
/// non-finite number is `null`). Member order can differ from the
/// incumbent's; the jsonb column does not keep it.
pub fn stringify(value: &Value) -> String {
    let mut out = String::new();
    write(value, &mut out);
    out
}

fn write(value: &Value, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => match n.as_f64().filter(|n| n.is_finite()) {
            Some(n) => out.push_str(&number(n)),
            None => out.push_str("null"),
        },
        Value::String(s) => out.push_str(&Value::String(s.clone()).to_string()),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write(item, out);
            }
            out.push(']');
        }
        Value::Object(members) => {
            out.push('{');
            for (i, (key, item)) in members.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&Value::String(key.clone()).to_string());
                out.push(':');
                write(item, out);
            }
            out.push('}');
        }
    }
}
