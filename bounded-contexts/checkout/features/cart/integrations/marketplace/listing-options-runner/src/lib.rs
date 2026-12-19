//! The leased Checkout listing options group: Catalog's Product Measure
//! facts, Marketplace's listings and seller availability, and Ordering's
//! seller capacity into Checkout's seller option rows, all three
//! subscriptions under the group's one lease, with the group's truncating
//! reset-and-replay recovery and the operator's blocked-stream retry of any
//! member. No bootstrap, wake or readiness. Each stored fact becomes the
//! statements of `buildCheckoutMarketplaceSellerOptionsProjectionHandlers`
//! with the values node-postgres would bind. See the README for what it does
//! not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const PROJECTION: &str = "checkout-marketplace-listing-options-projection";
pub const LEASE: &str = "projection-group:checkout.checkout-marketplace-listing-options-projection";
pub const SUBSCRIPTION: &str = "checkout.marketplace-listing-options-projection";
pub const CATALOG_KEY: &str = "checkout-marketplace-listing-options-projection:catalog:v1";
pub const MARKETPLACE_KEY: &str = "checkout-marketplace-listing-options-projection:marketplace:v2";
pub const ORDERING_KEY: &str = "checkout-marketplace-listing-options-projection:ordering:v1";
/// Each subscription's manifest `order`: Catalog, Marketplace, then Ordering.
pub const CATALOG_ORDER: u32 = 11;
pub const MARKETPLACE_ORDER: u32 = 20;
pub const ORDERING_ORDER: u32 = 21;
/// The Catalog subscription's manifest event types, in its order.
pub const CATALOG_EVENT_TYPES: [&str; 3] = [
    "catalog.catalog-item.product-measures-resolved",
    "catalog.catalog-item.product-measures-publication-part-recorded",
    "catalog.catalog-item.product-measures-publication-completed",
];
/// The Marketplace subscription's manifest event types, in its order.
pub const MARKETPLACE_EVENT_TYPES: [&str; 14] = [
    "marketplace.listing.created",
    "marketplace.listing.photos-added",
    "marketplace.listing.photo-classified",
    "marketplace.listing.photo-replaced",
    "marketplace.listing.photo-removed",
    "marketplace.listing.photos-reordered",
    "marketplace.listing.evidence-requirements-refreshed",
    "marketplace.listing.price-updated",
    "marketplace.listing.quantity-cap-updated",
    "marketplace.listing.published",
    "marketplace.listing.paused",
    "marketplace.listing.withdrawn",
    "marketplace.seller-listing-availability.disabled",
    "marketplace.seller-listing-availability.enabled",
];
/// The Ordering subscription's manifest event types, in its order.
pub const ORDERING_EVENT_TYPES: [&str; 2] = [
    "ordering.seller-capacity.reached",
    "ordering.seller-capacity.cleared",
];
/// The group's `ownedTables`, and the incumbent's reset over them, after it
/// clears the Catalog member's staged Product Measure parts.
pub const OWNED_TABLES: &[&str] = &[
    "checkout_marketplace_seller_options",
    "checkout_marketplace_seller_availability",
];
pub const TRUNCATE: &str =
    "TRUNCATE TABLE checkout_marketplace_seller_options, checkout_marketplace_seller_availability";
const LISTING_STREAM_PREFIX: &str = "marketplace.listing-";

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
        revision: 3,
        checkpoint,
        lease: LEASE,
        event_types,
        checkpoint_stride: NonZeroUsize::new(100).unwrap(),
        cascades: Cascades::Disabled,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        transaction_seconds: None,
        pass_timeout: Duration::from_secs(40),
        rejected: "listing options mutation rejected",
        interrupted: "listing options transaction interrupted",
    }
}

pub const CATALOG: Replay = replay("catalog", 1, CATALOG_KEY, &CATALOG_EVENT_TYPES);
pub const MARKETPLACE: Replay = replay("marketplace", 2, MARKETPLACE_KEY, &MARKETPLACE_EVENT_TYPES);
pub const ORDERING: Replay = replay("ordering", 1, ORDERING_KEY, &ORDERING_EVENT_TYPES);

/// `transformListingEvidence`'s read of the listing's evidence.
pub const READ_EVIDENCE: &str = "SELECT evidence
     FROM checkout_marketplace_seller_options
     WHERE listing_id = $1";

/// `transformListingEvidence`'s write of the edited evidence.
pub const WRITE_EVIDENCE: &str = "UPDATE checkout_marketplace_seller_options
     SET evidence = $2,
         updated_at = $3
     WHERE listing_id = $1";

/// `marketplace.listing.created`: the version-fenced upsert.
pub const CREATED: &str = "INSERT INTO checkout_marketplace_seller_options (
           listing_id,
           seller_account_id,
           product_id,
           catalog_catalog_item_id,
           price_amount,
           price_currency_code,
           listing_stream_version,
           listing_quantity_cap,
           product_summary,
           product_measure_snapshot,
           status,
           updated_at,
           inventory_item_id,
           evidence_requirements,
           evidence
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'draft', $11, $12, $13, $14)
         ON CONFLICT (listing_id) DO UPDATE
         SET seller_account_id = EXCLUDED.seller_account_id,
             product_id = EXCLUDED.product_id,
             catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
             price_amount = EXCLUDED.price_amount,
             price_currency_code = EXCLUDED.price_currency_code,
             listing_stream_version = EXCLUDED.listing_stream_version,
             listing_quantity_cap = EXCLUDED.listing_quantity_cap,
             product_summary = EXCLUDED.product_summary,
             product_measure_snapshot = EXCLUDED.product_measure_snapshot,
             inventory_item_id = EXCLUDED.inventory_item_id,
             evidence_requirements = EXCLUDED.evidence_requirements,
             evidence = EXCLUDED.evidence,
             updated_at = EXCLUDED.updated_at
         WHERE checkout_marketplace_seller_options.listing_stream_version < EXCLUDED.listing_stream_version";

/// `marketplace.listing.photos-added`.
pub const PHOTOS_ADDED: &str = "UPDATE checkout_marketplace_seller_options
         SET evidence = $2,
             updated_at = $3
         WHERE listing_id = $1";

/// `marketplace.listing.evidence-requirements-refreshed`.
pub const REQUIREMENTS: &str = "UPDATE checkout_marketplace_seller_options
         SET evidence_requirements = $2,
             updated_at = CASE
               WHEN (evidence_requirements - 'evaluatedAt') IS NOT DISTINCT FROM ($2::jsonb - 'evaluatedAt')
                 THEN updated_at
               ELSE $3
             END
         WHERE listing_id = $1";

/// The Product Measure replacement: each option of the item takes its product's snapshot.
pub const REPLACE: &str = "WITH resolved_products AS (
           SELECT measure
           FROM jsonb_array_elements($2::jsonb) AS product(measure)
         )
         UPDATE checkout_marketplace_seller_options AS option
         SET product_measure_snapshot = (
               SELECT measure
               FROM resolved_products
               WHERE measure->>'productId' = option.product_id
               LIMIT 1
             ),
             updated_at = $3
         WHERE option.catalog_catalog_item_id = $1";

/// `marketplace.listing.price-updated`.
pub const PRICE: &str = "UPDATE checkout_marketplace_seller_options
         SET price_amount = $2,
             price_currency_code = $3,
             listing_stream_version = $4,
             updated_at = $5
         WHERE listing_id = $1
           AND listing_stream_version < $4";

/// `marketplace.listing.quantity-cap-updated`.
pub const QUANTITY_CAP: &str = "UPDATE checkout_marketplace_seller_options
         SET listing_quantity_cap = $2,
             updated_at = $3
         WHERE listing_id = $1";

/// `marketplace.listing.published`, gated by the seller's availability latch.
pub const PUBLISHED: &str = "UPDATE checkout_marketplace_seller_options AS option
         SET status = CASE
               WHEN COALESCE(
                 (
                   SELECT availability.available
                   FROM checkout_marketplace_seller_availability AS availability
                   WHERE availability.account_id = option.seller_account_id
                 ),
                 true
               )
               THEN 'active'
               ELSE 'seller-unavailable'
             END,
             updated_at = $2
         WHERE option.listing_id = $1
         RETURNING inventory_item_id";

/// `marketplace.listing.paused`.
pub const PAUSED: &str = "UPDATE checkout_marketplace_seller_options
         SET status = 'paused',
             updated_at = $2
         WHERE listing_id = $1";

/// `marketplace.listing.withdrawn`.
pub const WITHDRAWN: &str = "UPDATE checkout_marketplace_seller_options
         SET status = 'withdrawn',
             updated_at = $2
         WHERE listing_id = $1";

/// `marketplace.seller-listing-availability.disabled`: the version-fenced latch.
pub const DISABLED: &str = "INSERT INTO checkout_marketplace_seller_availability (account_id, available, last_stream_version, updated_at)
         VALUES ($1, false, $2, $3)
         ON CONFLICT (account_id) DO UPDATE
         SET available = EXCLUDED.available,
             last_stream_version = EXCLUDED.last_stream_version,
             updated_at = EXCLUDED.updated_at
         WHERE checkout_marketplace_seller_availability.last_stream_version < EXCLUDED.last_stream_version";

/// The disabled seller's active options, when its latch advanced.
pub const HIDE: &str = "UPDATE checkout_marketplace_seller_options
           SET status = 'seller-unavailable',
               updated_at = $2
           WHERE seller_account_id = $1
             AND status = 'active'";

/// `marketplace.seller-listing-availability.enabled`: the version-fenced latch.
pub const ENABLED: &str = "INSERT INTO checkout_marketplace_seller_availability (account_id, available, last_stream_version, updated_at)
         VALUES ($1, true, $2, $3)
         ON CONFLICT (account_id) DO UPDATE
         SET available = EXCLUDED.available,
             last_stream_version = EXCLUDED.last_stream_version,
             updated_at = EXCLUDED.updated_at
         WHERE checkout_marketplace_seller_availability.last_stream_version < EXCLUDED.last_stream_version";

/// The enabled seller's unavailable options, when its latch advanced.
pub const RESTORE: &str = "UPDATE checkout_marketplace_seller_options
           SET status = 'active',
               updated_at = $2
           WHERE seller_account_id = $1
             AND status = 'seller-unavailable'";

/// `ordering.seller-capacity.reached`.
pub const CAPACITY_REACHED: &str = "UPDATE checkout_marketplace_seller_options
         SET at_capacity = true,
             updated_at = $2
         WHERE seller_account_id = $1
           AND at_capacity = false";

/// `ordering.seller-capacity.cleared`.
pub const CAPACITY_CLEARED: &str = "UPDATE checkout_marketplace_seller_options
         SET at_capacity = false,
             updated_at = $2
         WHERE seller_account_id = $1
           AND at_capacity = true";

/// `recomputeCheckoutSellerOptionSupply` (Checkout's inventory handler set):
/// the item's options take its supply and active holds.
pub const RECOMPUTE: &str = "UPDATE checkout_marketplace_seller_options AS o
     SET supply_total_quantity = supply.total_quantity,
         active_held_quantity = COALESCE(holds.held_quantity, 0)
     FROM checkout_supply_items AS supply
     LEFT JOIN (
       SELECT item_id, SUM(quantity)::integer AS held_quantity
       FROM checkout_supply_holds
       WHERE status = 'active'
       GROUP BY item_id
     ) AS holds
       ON holds.item_id = supply.item_id
     WHERE supply.item_id = $1
       AND o.inventory_item_id = supply.item_id";

/// One statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// What follows the planned statements.
#[derive(Debug, PartialEq)]
pub enum Then {
    Nothing,
    /// Recompute this inventory item's supply counters.
    Recompute(Option<String>),
    /// Recompute the item the publish returned, when it returned a row whose
    /// `inventory_item_id` is not empty (the incumbent's `if (inventoryItemId)`).
    RecomputeReturned,
    /// Run this statement when the latch upsert changed exactly one row (the
    /// incumbent's `latch.rowCount === 1`).
    Latched(Statement),
}

#[derive(Debug, PartialEq)]
pub enum Plan {
    Write {
        statements: Vec<Statement>,
        then: Then,
    },
    /// `transformListingEvidence`: read the listing's evidence, edit it with
    /// [`edit`] and write it back with the time given.
    Evidence {
        listing: String,
        at: Option<String>,
        edit: Edit,
    },
}

/// One photo edit. A photo id is `None` when the payload omits it: the
/// incumbent compares `undefined`, which a photo without an id matches.
#[derive(Debug, PartialEq)]
pub enum Edit {
    /// `photo-classified`: the matching photos take these members, and lose
    /// one the payload omits (a spread `undefined` that `JSON.stringify` drops).
    Classify {
        photo: Option<Value>,
        fields: Vec<(&'static str, Option<Value>)>,
    },
    /// `photo-replaced`: the matching photos become `replaced`, then the
    /// new photo is appended (`null` when the payload omits it).
    Replace { photo: Option<Value>, with: Value },
    /// `photo-removed`: the matching photos become `removed`.
    Remove { photo: Option<Value> },
    /// `photos-reordered`: each photo whose `String(photoId)` is a listed
    /// string id takes its last index as `sortOrder`.
    Reorder { order: HashMap<String, usize> },
}

#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// The incumbent's handler throws before its transaction commits: a
    /// stream id without the listing prefix, a null photo in the stored
    /// evidence, an `orderedPhotoIds` that is not an array, or a Product
    /// Measure Publication it refuses. Its strict-per-stream policy
    /// quarantines the stream, and so does this port.
    Poison(&'static str),
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// A payload array bound directly as text. The incumbent sends its
    /// node-postgres array literal; this port does not build it, so it stalls
    /// the group until an operator hands it back to the incumbent.
    ArrayBind(&'static str),
    /// A payload object bound directly as text. The incumbent sends
    /// `JSON.stringify` of the object in the key order its jsonb payload
    /// parsed to; this port does not reproduce that order, so it stalls.
    ObjectBind(&'static str),
    /// A stored photo that is not an object matched an edit. The incumbent
    /// spreads it (a string into its characters); this port stalls instead.
    Spread,
}

/// The Catalog member's facts are its Product Measure facts, staged and
/// replaced in `postgres`. This checks the one thing the page read refuses
/// first: a payload that is not an object.
pub fn catalog(row: &Fact) -> Result<bool, Stop> {
    if !CATALOG_EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(false);
    }
    match row.payload {
        Value::Object(_) => Ok(true),
        _ => Err(Stop::Data),
    }
}

/// The replacement a `product-measures-resolved` fact makes from its own payload.
pub fn resolved(data: &Map<String, Value>, recorded_at: &str) -> Result<Statement, Stop> {
    Ok(replacement(
        bind(data.get("catalogItemId"), "catalogItemId")?,
        data.get("products"),
        recorded_at,
    ))
}

/// The incumbent's `replace`: the products bound as their JSON when they are
/// an array, otherwise as none.
pub fn replacement(item: Option<String>, products: Option<&Value>, recorded_at: &str) -> Statement {
    let products = match products {
        Some(list @ Value::Array(_)) => js::stringify(list),
        _ => "[]".to_owned(),
    };
    Statement {
        sql: REPLACE,
        values: vec![item, Some(products), Some(recorded_at.to_owned())],
    }
}

/// The Marketplace member's writes for the stored fact, or `None` for a type
/// outside its subscription.
pub fn marketplace(row: &Fact) -> Result<Option<Plan>, Stop> {
    if !MARKETPLACE_EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let Value::Object(data) = &row.payload else {
        return Err(Stop::Data);
    };
    marketplace_plan(&row.kind, data, &row.stream, row.version, &row.recorded_at).map(Some)
}

/// The Ordering member's writes for the stored fact, or `None` for a type
/// outside its subscription.
pub fn ordering(row: &Fact) -> Result<Option<Plan>, Stop> {
    if !ORDERING_EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let Value::Object(data) = &row.payload else {
        return Err(Stop::Data);
    };
    let sql = if row.kind == ORDERING_EVENT_TYPES[0] {
        CAPACITY_REACHED
    } else {
        CAPACITY_CLEARED
    };
    Ok(Some(write(
        sql,
        vec![
            bind(data.get("accountId"), "accountId")?,
            Some(row.recorded_at.clone()),
        ],
        Then::Nothing,
    )))
}

fn write(sql: &'static str, values: Vec<Option<String>>, then: Then) -> Plan {
    Plan::Write {
        statements: vec![Statement { sql, values }],
        then,
    }
}

/// The Marketplace handlers of `buildCheckoutMarketplaceSellerOptionsProjectionHandlers`.
/// `recorded_at` is `event.timing.recordedAt`. Every throw the handler can
/// reach is checked before any bind is refused: the incumbent quarantines
/// such a fact whatever it bound first, since its transaction rolls back.
pub fn marketplace_plan(
    kind: &str,
    data: &Map<String, Value>,
    stream: &str,
    stream_version: i64,
    recorded_at: &str,
) -> Result<Plan, Stop> {
    let member = |name: &'static str| bind(data.get(name), name);
    let version = Some(stream_version.to_string());
    let recorded = Some(recorded_at.to_owned());
    // extractIdFromStreamId throws on another prefix.
    let listing = || {
        stream
            .strip_prefix(LISTING_STREAM_PREFIX)
            .map(str::to_owned)
            .ok_or(Stop::Poison("streamId"))
    };
    let evidence = |edit: Edit| -> Result<Plan, Stop> {
        Ok(Plan::Evidence {
            listing: listing()?,
            at: recorded.clone(),
            edit,
        })
    };
    let photo = |name: &str| data.get(name).cloned();
    Ok(match kind {
        "marketplace.listing.created" => {
            let then = if truthy(data.get("inventoryItemId")) {
                Then::Recompute(member("inventoryItemId")?)
            } else {
                Then::Nothing
            };
            let photos = match data.get("evidence") {
                Some(list @ Value::Array(_)) => js::stringify(list),
                _ => "[]".to_owned(),
            };
            write(
                CREATED,
                vec![
                    member("listingId")?,
                    member("accountId")?,
                    member("productId")?,
                    member("catalogItemId")?,
                    member("priceAmount")?,
                    member("priceCurrencyCode")?,
                    version,
                    member("quantityCap")?,
                    member("productSummary")?,
                    object_json(data.get("productMeasureSnapshot")),
                    recorded,
                    member("inventoryItemId")?,
                    object_json(data.get("evidenceRequirements")),
                    Some(photos),
                ],
                then,
            )
        }
        "marketplace.listing.photos-added" => {
            let photos = match data.get("evidence") {
                Some(list @ Value::Array(_)) => js::stringify(list),
                _ => "[]".to_owned(),
            };
            write(
                PHOTOS_ADDED,
                vec![Some(listing()?), Some(photos), recorded],
                Then::Nothing,
            )
        }
        "marketplace.listing.photo-classified" => evidence(Edit::Classify {
            photo: photo("photoId"),
            fields: ["slotId", "viewKind", "altText", "capturedAt"]
                .into_iter()
                .map(|name| (name, photo(name)))
                .collect(),
        })?,
        "marketplace.listing.photo-replaced" => evidence(Edit::Replace {
            photo: photo("replacedPhotoId"),
            with: photo("photo").unwrap_or(Value::Null),
        })?,
        "marketplace.listing.photo-removed" => evidence(Edit::Remove {
            photo: photo("photoId"),
        })?,
        "marketplace.listing.photos-reordered" => {
            // `orderedPhotoIds.map` throws unless it is an array. Only string
            // ids can match `String(photo.photoId)`; a later duplicate wins.
            let Some(Value::Array(ids)) = data.get("orderedPhotoIds") else {
                return Err(Stop::Poison("orderedPhotoIds"));
            };
            let mut order = HashMap::new();
            for (index, id) in ids.iter().enumerate() {
                if let Value::String(id) = id {
                    order.insert(id.clone(), index);
                }
            }
            evidence(Edit::Reorder { order })?
        }
        "marketplace.listing.evidence-requirements-refreshed" => write(
            REQUIREMENTS,
            vec![
                Some(listing()?),
                // JSON.stringify(undefined) is undefined, which binds NULL.
                data.get("evidenceRequirements").map(js::stringify),
                recorded,
            ],
            Then::Nothing,
        ),
        "marketplace.listing.price-updated" => write(
            PRICE,
            vec![
                Some(listing()?),
                member("priceAmount")?,
                member("priceCurrencyCode")?,
                version,
                recorded,
            ],
            Then::Nothing,
        ),
        "marketplace.listing.quantity-cap-updated" => write(
            QUANTITY_CAP,
            vec![Some(listing()?), member("quantityCap")?, recorded],
            Then::Nothing,
        ),
        "marketplace.listing.published" => write(
            PUBLISHED,
            vec![Some(listing()?), recorded],
            Then::RecomputeReturned,
        ),
        "marketplace.listing.paused" => {
            write(PAUSED, vec![Some(listing()?), recorded], Then::Nothing)
        }
        "marketplace.listing.withdrawn" => {
            write(WITHDRAWN, vec![Some(listing()?), recorded], Then::Nothing)
        }
        _ => {
            let (latch, follow) = if kind == "marketplace.seller-listing-availability.disabled" {
                (DISABLED, HIDE)
            } else {
                (ENABLED, RESTORE)
            };
            let account = member("accountId")?;
            write(
                latch,
                vec![account.clone(), version, recorded.clone()],
                Then::Latched(Statement {
                    sql: follow,
                    values: vec![account, recorded],
                }),
            )
        }
    })
}

/// The edited evidence's JSON. `evidence` is the stored column, which the
/// incumbent reads as none unless it is an array.
pub fn edit(evidence: &Value, edit: &Edit) -> Result<String, Stop> {
    let photos: &[Value] = match evidence {
        Value::Array(photos) => photos,
        _ => &[],
    };
    // Every edit reads `photo.photoId` of each photo, which throws on null.
    if photos.iter().any(Value::is_null) {
        return Err(Stop::Poison("evidence"));
    }
    let mut out = Vec::with_capacity(photos.len() + 1);
    for photo in photos {
        let id = match photo {
            Value::Object(fields) => fields.get("photoId"),
            _ => None,
        };
        let matched = match edit {
            Edit::Classify { photo, .. } | Edit::Replace { photo, .. } | Edit::Remove { photo } => {
                strict_equal(id, photo.as_ref())
            }
            Edit::Reorder { order } => order.contains_key(&string(id)),
        };
        if !matched {
            out.push(photo.clone());
            continue;
        }
        let Value::Object(fields) = photo else {
            return Err(Stop::Spread);
        };
        let mut fields = fields.clone();
        match edit {
            Edit::Classify { fields: set, .. } => {
                for (name, value) in set {
                    match value {
                        Some(value) => {
                            fields.insert((*name).to_owned(), value.clone());
                        }
                        None => {
                            fields.remove(*name);
                        }
                    }
                }
            }
            Edit::Replace { .. } => {
                fields.insert("status".to_owned(), Value::from("replaced"));
            }
            Edit::Remove { .. } => {
                fields.insert("status".to_owned(), Value::from("removed"));
            }
            Edit::Reorder { order } => {
                let index = order.get(&string(id)).copied().unwrap_or_default();
                fields.insert("sortOrder".to_owned(), Value::from(index));
            }
        }
        out.push(Value::Object(fields));
    }
    if let Edit::Replace { with, .. } = edit {
        out.push(with.clone());
    }
    Ok(js::stringify(&Value::Array(out)))
}

/// `===` between two parsed values: `undefined` only equals itself, and an
/// array or object never equals a separately parsed one.
pub fn strict_equal(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(Value::Null), Some(Value::Null)) => true,
        (Some(Value::Bool(a)), Some(Value::Bool(b))) => a == b,
        (Some(Value::Number(a)), Some(Value::Number(b))) => a.as_f64() == b.as_f64(),
        (Some(Value::String(a)), Some(Value::String(b))) => a == b,
        _ => false,
    }
}

/// JavaScript's `String(value)` of a parsed value.
pub fn string(value: Option<&Value>) -> String {
    match value {
        None => "undefined".to_owned(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                other => string(Some(other)),
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".to_owned(),
        Some(other) => js::stringify(other),
    }
}

/// `value && typeof value === "object" ? JSON.stringify(value) : null`.
fn object_json(value: Option<&Value>) -> Option<String> {
    match value {
        Some(value @ (Value::Array(_) | Value::Object(_))) => Some(js::stringify(value)),
        _ => None,
    }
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
