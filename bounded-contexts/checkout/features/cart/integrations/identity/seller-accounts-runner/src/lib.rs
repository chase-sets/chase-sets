//! The leased Checkout seller accounts group: Identity's accounts and
//! ship-from addresses and Marketplace's reviews into Checkout's seller rows,
//! both subscriptions under the group's one lease, with the group's replay-only
//! reset-and-replay recovery and the operator's blocked-stream retry of either
//! member. No bootstrap, wake or readiness. Each stored fact becomes the
//! statements of `buildCheckoutIdentitySellerAccountsProjectionHandlers` or
//! `buildCheckoutReputationSellerReviewsProjectionHandlers` with the values
//! node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
pub use chase_sets_review_scoring_facts as scoring;
pub mod slug;
#[cfg(test)]
mod tests;

pub const PROJECTION: &str = "checkout-seller-accounts-projection";
pub const LEASE: &str = "projection-group:checkout.checkout-seller-accounts-projection";
pub const IDENTITY_KEY: &str = "checkout-seller-accounts-projection:identity:v2";
pub const MARKETPLACE_KEY: &str = "checkout-seller-accounts-projection:marketplace:v2";
/// Both subscriptions' manifest `order`. With equal orders the incumbent
/// sorts by source context name: Identity, then Marketplace.
pub const ORDER: u32 = 22;
/// The Identity subscription's manifest event types, in its order.
pub const IDENTITY_EVENT_TYPES: [&str; 9] = [
    "identity.account.created",
    "identity.account.profile-updated",
    "identity.account.suspended",
    "identity.account.reactivated",
    "identity.account.closed",
    "identity.shipping-address.added",
    "identity.shipping-address.updated",
    "identity.shipping-address.default-set",
    "identity.shipping-address.archived",
];
/// The Marketplace subscription's manifest event types, in its order.
pub const MARKETPLACE_EVENT_TYPES: [&str; 10] = [
    "marketplace.review.submitted",
    "marketplace.review.updated",
    "marketplace.review.withdrawn",
    "marketplace.review.revealed",
    "marketplace.review-scoring.disposition-projected.v1",
    "marketplace.review-hold.placed",
    "marketplace.review-hold.extended",
    "marketplace.review-hold.reduced",
    "marketplace.review-hold.released",
    "marketplace.review-hold.terminal-recorded",
];
/// The group's `ownedTables`. Its reset is `replay-only`: no table is cleared.
pub const OWNED_TABLES: &[&str] = &[
    "checkout_seller_accounts",
    "checkout_ship_from_addresses",
    "checkout_seller_account_reviews",
];
const ACCOUNT_STREAM_PREFIX: &str = "identity.account-";

pub const SUBSCRIPTION: &str = "checkout.seller-accounts-projection";

const fn replay(
    source: &'static str,
    checkpoint: &'static str,
    event_types: &'static [&'static str],
) -> Replay {
    Replay {
        subscription: SUBSCRIPTION,
        projection: PROJECTION,
        source,
        target: "checkout",
        version: 2,
        revision: 2,
        checkpoint,
        lease: LEASE,
        event_types,
        checkpoint_stride: NonZeroUsize::new(100).unwrap(),
        cascades: Cascades::Disabled,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        transaction_seconds: None,
        pass_timeout: Duration::from_secs(40),
        rejected: "seller accounts mutation rejected",
        interrupted: "seller accounts transaction interrupted",
    }
}

pub const IDENTITY: Replay = replay("identity", IDENTITY_KEY, &IDENTITY_EVENT_TYPES);
pub const MARKETPLACE: Replay = replay("marketplace", MARKETPLACE_KEY, &MARKETPLACE_EVENT_TYPES);

/// `identity.account.created` and `.profile-updated` share this text.
pub const ACCOUNT_UPSERT: &str = "INSERT INTO checkout_seller_accounts (
           account_id,
           display_name,
           slug,
           last_stream_version,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (account_id) DO UPDATE SET
           display_name = EXCLUDED.display_name,
           slug = EXCLUDED.slug,
           last_stream_version = EXCLUDED.last_stream_version,
           updated_at = EXCLUDED.updated_at
         WHERE checkout_seller_accounts.last_stream_version < EXCLUDED.last_stream_version";

/// `projectAccountStatus`. The incumbent ignores its RETURNING row.
pub const ACCOUNT_STATUS: &str = "INSERT INTO checkout_seller_accounts (account_id, display_name, slug, status, status_stream_version, updated_at)
     VALUES ($1, $1, $1, $2, $3, $4)
     ON CONFLICT (account_id) DO UPDATE SET
       status = EXCLUDED.status,
       status_stream_version = EXCLUDED.status_stream_version,
       updated_at = EXCLUDED.updated_at
     WHERE checkout_seller_accounts.status_stream_version < EXCLUDED.status_stream_version
     RETURNING account_id";

/// `clearDefaultShipFromAddresses`. It stamps the server clock, as the incumbent does.
pub const CLEAR_DEFAULTS: &str = "UPDATE checkout_ship_from_addresses
     SET is_default = false,
         last_stream_version = $3,
         updated_at = now()
     WHERE account_id = $1
       AND shipping_address_id <> $2
       AND last_stream_version < $3";

/// `upsertShipFromAddress`.
pub const ADDRESS_UPSERT: &str = "INSERT INTO checkout_ship_from_addresses (
       shipping_address_id,
       account_id,
       label,
       recipient_name,
       company,
       line1,
       line2,
       city,
       state,
       postal_code,
       country,
       phone,
       email,
       is_default,
       is_archived,
       last_stream_version,
       updated_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
     ON CONFLICT (shipping_address_id) DO UPDATE SET
       account_id = EXCLUDED.account_id,
       label = EXCLUDED.label,
       recipient_name = EXCLUDED.recipient_name,
       company = EXCLUDED.company,
       line1 = EXCLUDED.line1,
       line2 = EXCLUDED.line2,
       city = EXCLUDED.city,
       state = EXCLUDED.state,
       postal_code = EXCLUDED.postal_code,
       country = EXCLUDED.country,
       phone = EXCLUDED.phone,
       email = EXCLUDED.email,
       is_default = EXCLUDED.is_default,
       is_archived = EXCLUDED.is_archived,
       last_stream_version = EXCLUDED.last_stream_version,
       updated_at = EXCLUDED.updated_at
     WHERE checkout_ship_from_addresses.last_stream_version < EXCLUDED.last_stream_version";

pub const DEFAULT_SET: &str = "UPDATE checkout_ship_from_addresses
         SET is_default = true,
             last_stream_version = $3,
             updated_at = $4
         WHERE account_id = $1
           AND shipping_address_id = $2
           AND is_archived = false
           AND last_stream_version < $3";

pub const ADDRESS_ARCHIVED: &str = "UPDATE checkout_ship_from_addresses
         SET is_archived = true,
             is_default = false,
             last_stream_version = $2,
             updated_at = $3
         WHERE shipping_address_id = $1
           AND last_stream_version < $2";

/// The archive's promotion of another address to the default.
pub const PROMOTED_DEFAULT: &str = "UPDATE checkout_ship_from_addresses
           SET is_default = true,
               last_stream_version = $3,
               updated_at = $4
           WHERE account_id = $1
             AND shipping_address_id = $2
             AND is_archived = false
             AND last_stream_version < $3";

/// `refreshCheckoutSellerAccountReputation`: the account's as-seller counters.
pub const REFRESH: &str = "INSERT INTO checkout_seller_accounts (
       account_id,
       display_name,
       slug,
       average_rating,
       review_count,
       rating_count,
       updated_at
     )
     SELECT
       $1,
       '',
       '',
       CASE WHEN COUNT(*) FILTER (WHERE scoring_disposition = 'included') = 0
         THEN NULL ELSE ROUND(AVG(rating) FILTER (WHERE scoring_disposition = 'included')::numeric, 2) END,
       COUNT(*)::integer,
       COUNT(*) FILTER (WHERE scoring_disposition = 'included')::integer,
       $2
     FROM checkout_seller_account_reviews
     WHERE subject_account_id = $1
       AND status = 'active'
       AND author_role = 'buyer'
       AND revealed_at IS NOT NULL
       AND held = false
     ON CONFLICT (account_id) DO UPDATE SET
       average_rating = EXCLUDED.average_rating,
       review_count = EXCLUDED.review_count,
       rating_count = EXCLUDED.rating_count,
       updated_at = EXCLUDED.updated_at";

pub const REVIEW_SUBMITTED: &str = "INSERT INTO checkout_seller_account_reviews (
           review_id,
           order_id,
           subject_account_id,
           author_role,
           rating,
           status,
           last_stream_version,
           submitted_at,
           updated_at,
           scoring_disposition,
           scoring_reason_code,
           scoring_policy_version,
           scoring_source_fact_versions,
           scoring_operational_signal
         ) VALUES ($1, $2, $3, $4, $5, 'active', $6, $7, $7, $8, $9, $10, $11::jsonb, $12)
         ON CONFLICT (review_id) DO UPDATE SET
           subject_account_id = EXCLUDED.subject_account_id,
           order_id = EXCLUDED.order_id,
           author_role = EXCLUDED.author_role,
           rating = EXCLUDED.rating,
           status = EXCLUDED.status,
           last_stream_version = EXCLUDED.last_stream_version,
           submitted_at = COALESCE(checkout_seller_account_reviews.submitted_at, EXCLUDED.submitted_at),
           scoring_disposition = EXCLUDED.scoring_disposition,
           scoring_reason_code = EXCLUDED.scoring_reason_code,
           scoring_policy_version = EXCLUDED.scoring_policy_version,
           scoring_source_fact_versions = EXCLUDED.scoring_source_fact_versions,
           scoring_operational_signal = EXCLUDED.scoring_operational_signal,
           updated_at = EXCLUDED.updated_at
         WHERE checkout_seller_account_reviews.last_stream_version < EXCLUDED.last_stream_version";

pub const REVIEW_UPDATED: &str = "UPDATE checkout_seller_account_reviews
         SET rating = $2,
             updated_at = $3,
             last_stream_version = $4
         WHERE review_id = $1
           AND last_stream_version < $4
         RETURNING subject_account_id";

pub const REVIEW_WITHDRAWN: &str = "UPDATE checkout_seller_account_reviews
         SET status = 'withdrawn',
             updated_at = $2,
             last_stream_version = $3
         WHERE review_id = $1
           AND last_stream_version < $3
         RETURNING subject_account_id";

pub const REVIEW_REVEALED: &str = "UPDATE checkout_seller_account_reviews
         SET revealed_at = $2,
             last_stream_version = $3
         WHERE review_id = $1
           AND revealed_at IS NULL
           AND last_stream_version < $3
         RETURNING subject_account_id";

pub const REVIEW_SCORED: &str = "UPDATE checkout_seller_account_reviews
         SET scoring_disposition = CASE WHEN author_role = 'buyer' THEN $2 ELSE $4 END,
             scoring_reason_code = CASE WHEN author_role = 'buyer' THEN $3 ELSE $5 END,
             scoring_policy_version = $6,
             scoring_source_fact_versions = $7::jsonb,
             scoring_operational_signal = $8,
             last_scoring_stream_version = $9,
             updated_at = GREATEST(updated_at, $10::timestamptz)
         WHERE order_id = $1
           AND last_scoring_stream_version <= $9
         RETURNING subject_account_id";

/// The five review hold events share this text.
pub const REVIEW_HELD: &str = "UPDATE checkout_seller_account_reviews
             SET held = CASE WHEN author_role = 'buyer'
               THEN 'buyer-to-seller' = ANY($2::text[])
               ELSE 'seller-to-buyer' = ANY($2::text[])
             END,
                 updated_at = GREATEST(updated_at, $3::timestamptz)
             WHERE order_id = $1
             RETURNING subject_account_id";

/// One statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// What follows the planned statements, read from the last one's rows. Each
/// refresh binds the account and time as given.
#[derive(Debug, PartialEq)]
pub enum Then {
    Nothing,
    /// Refresh this account's counters.
    Refresh {
        account: Option<String>,
        at: Option<String>,
    },
    /// Refresh the account the update returned, when it returned a row whose
    /// `subject_account_id` is not empty (the incumbent's `if (subjectAccountId)`).
    RefreshReturned {
        at: Option<String>,
    },
    /// Refresh each distinct account the update returned, in returned order
    /// (the incumbent's `new Set`), with no emptiness check.
    RefreshEach {
        at: Option<String>,
    },
}

#[derive(Debug, PartialEq)]
pub struct Plan {
    pub statements: Vec<Statement>,
    pub then: Then,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// The incumbent's handler throws before its transaction commits: a
    /// stream id without the account prefix, a display name or account id it
    /// cannot slug, a missing address, or a scoring fact it cannot normalize.
    /// Its strict-per-stream policy quarantines the stream, and so does this
    /// port.
    Poison(&'static str),
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// A payload array bound directly where the incumbent would write or
    /// compare its PostgreSQL array literal. This port does not build those
    /// outside `heldDirections`; the group stalls until an operator hands it
    /// back to the incumbent.
    ArrayBind(&'static str),
    /// A payload object bound directly. The incumbent sends `JSON.stringify`
    /// of the object in the key order its jsonb payload parsed to; this port
    /// does not reproduce that order, so it stalls the group until a handback.
    ObjectBind(&'static str),
}

/// The Identity member's writes for the stored fact, or `None` for a type
/// outside its subscription.
pub fn identity(row: &Fact) -> Result<Option<Plan>, Stop> {
    if !IDENTITY_EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let Value::Object(data) = &row.payload else {
        return Err(Stop::Data);
    };
    identity_plan(&row.kind, data, &row.stream, row.version, &row.recorded_at).map(Some)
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
    marketplace_plan(&row.kind, data, row.version, &row.recorded_at).map(Some)
}

/// `buildCheckoutIdentitySellerAccountsProjectionHandlers`. `recorded_at` is
/// `event.timing.recordedAt`. Every throw the handler can reach is checked
/// before any bind is refused: the incumbent quarantines such a fact whatever
/// it bound first, since its transaction rolls back.
pub fn identity_plan(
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
    let stream_account = || {
        stream
            .strip_prefix(ACCOUNT_STREAM_PREFIX)
            .map(str::to_owned)
            .ok_or(Stop::Poison("streamId"))
    };
    // createSlugBase calls `normalize`, which only a string has.
    let text = |name: &'static str| {
        data.get(name)
            .and_then(Value::as_str)
            .ok_or(Stop::Poison(name))
    };
    let statements = match kind {
        "identity.account.created" | "identity.account.profile-updated" => {
            let (account, display) = if kind == "identity.account.created" {
                // createSellerSlug(displayName, accountId) slugs the name first.
                let display = text("displayName")?;
                (text("accountId")?.to_owned(), display)
            } else {
                // The stream's account id is read before the name.
                let account = stream_account()?;
                (account, text("displayName")?)
            };
            let slug = slug::seller(display, &account);
            vec![Statement {
                sql: ACCOUNT_UPSERT,
                values: vec![
                    Some(account),
                    Some(display.to_owned()),
                    Some(slug),
                    version,
                    recorded,
                ],
            }]
        }
        "identity.account.suspended"
        | "identity.account.reactivated"
        | "identity.account.closed" => {
            let status = match kind {
                "identity.account.suspended" => "suspended",
                "identity.account.reactivated" => "active",
                _ => "closed",
            };
            vec![Statement {
                sql: ACCOUNT_STATUS,
                values: vec![
                    Some(stream_account()?),
                    Some(status.to_owned()),
                    version,
                    recorded,
                ],
            }]
        }
        "identity.shipping-address.added" | "identity.shipping-address.updated" => {
            // `data.address.name` throws only when the address is null or undefined.
            let address = match data.get("address") {
                None | Some(Value::Null) => return Err(Stop::Poison("address")),
                Some(Value::Object(address)) => Some(address),
                // A string, number, boolean or array has none of these members.
                Some(_) => None,
            };
            let field = |name: &'static str| match address {
                Some(address) => bind(address.get(name), name),
                None => Ok(None),
            };
            let at = if kind == "identity.shipping-address.added" {
                member("addedAt")?
            } else {
                member("updatedAt")?
            };
            let mut statements = Vec::new();
            if truthy(data.get("isDefault")) {
                statements.push(clear_defaults(
                    member("accountId")?,
                    member("shippingAddressId")?,
                    version.clone(),
                ));
            }
            statements.push(Statement {
                sql: ADDRESS_UPSERT,
                values: vec![
                    member("shippingAddressId")?,
                    member("accountId")?,
                    member("label")?,
                    field("name")?,
                    field("company")?,
                    field("line1")?,
                    field("line2")?,
                    field("city")?,
                    field("state")?,
                    field("postalCode")?,
                    field("country")?,
                    field("phone")?,
                    field("email")?,
                    member("isDefault")?,
                    Some("false".to_owned()),
                    version,
                    at,
                ],
            });
            statements
        }
        "identity.shipping-address.default-set" => {
            let account = member("accountId")?;
            let address = member("shippingAddressId")?;
            vec![
                clear_defaults(account.clone(), address.clone(), version.clone()),
                Statement {
                    sql: DEFAULT_SET,
                    values: vec![account, address, version, member("setAt")?],
                },
            ]
        }
        _ => {
            let archived = member("archivedAt")?;
            let mut statements = vec![Statement {
                sql: ADDRESS_ARCHIVED,
                values: vec![
                    member("shippingAddressId")?,
                    version.clone(),
                    archived.clone(),
                ],
            }];
            if truthy(data.get("promotedDefaultShippingAddressId")) {
                let account = member("accountId")?;
                let promoted = member("promotedDefaultShippingAddressId")?;
                statements.push(clear_defaults(
                    account.clone(),
                    promoted.clone(),
                    version.clone(),
                ));
                statements.push(Statement {
                    sql: PROMOTED_DEFAULT,
                    values: vec![account, promoted, version, archived],
                });
            }
            statements
        }
    };
    Ok(Plan {
        statements,
        then: Then::Nothing,
    })
}

fn clear_defaults(
    account: Option<String>,
    except: Option<String>,
    version: Option<String>,
) -> Statement {
    Statement {
        sql: CLEAR_DEFAULTS,
        values: vec![account, except, version],
    }
}

/// `buildCheckoutReputationSellerReviewsProjectionHandlers`.
pub fn marketplace_plan(
    kind: &str,
    data: &Map<String, Value>,
    stream_version: i64,
    _recorded_at: &str,
) -> Result<Plan, Stop> {
    let member = |name: &'static str| bind(data.get(name), name);
    let version = Some(stream_version.to_string());
    let one = |sql, values, then| Plan {
        statements: vec![Statement { sql, values }],
        then,
    };
    Ok(match kind {
        "marketplace.review.submitted" => {
            let scoring = scoring::submitted(data);
            let submitted = member("submittedAt")?;
            let subject = member("subjectAccountId")?;
            one(
                REVIEW_SUBMITTED,
                vec![
                    member("reviewId")?,
                    member("orderId")?,
                    subject.clone(),
                    member("authorRole")?,
                    member("rating")?,
                    version,
                    submitted.clone(),
                    Some(scoring.disposition),
                    Some(scoring.reason),
                    Some(scoring.policy_version),
                    Some(js::stringify(&scoring.source_fact_versions)),
                    scoring.operational_signal,
                ],
                Then::Refresh {
                    account: subject,
                    at: submitted,
                },
            )
        }
        "marketplace.review.updated" => {
            let at = member("updatedAt")?;
            one(
                REVIEW_UPDATED,
                vec![member("reviewId")?, member("rating")?, at.clone(), version],
                Then::RefreshReturned { at },
            )
        }
        "marketplace.review.withdrawn" => {
            let at = member("withdrawnAt")?;
            one(
                REVIEW_WITHDRAWN,
                vec![member("reviewId")?, at.clone(), version],
                Then::RefreshReturned { at },
            )
        }
        "marketplace.review.revealed" => {
            let at = member("revealedAt")?;
            one(
                REVIEW_REVEALED,
                vec![member("reviewId")?, at.clone(), version],
                Then::RefreshReturned { at },
            )
        }
        "marketplace.review-scoring.disposition-projected.v1" => {
            let fact =
                scoring::fact(&Value::Object(data.clone())).ok_or(Stop::Poison("scoring fact"))?;
            let signal = fact
                .buyer_to_seller
                .operational_signal
                .clone()
                .or(fact.seller_to_buyer.operational_signal.clone());
            let at = Some(fact.projected_at);
            one(
                REVIEW_SCORED,
                vec![
                    Some(fact.order_id),
                    Some(fact.buyer_to_seller.disposition),
                    Some(fact.buyer_to_seller.reason),
                    Some(fact.seller_to_buyer.disposition),
                    Some(fact.seller_to_buyer.reason),
                    Some(fact.buyer_to_seller.policy_version),
                    Some(js::stringify(&fact.buyer_to_seller.source_fact_versions)),
                    signal,
                    version,
                    at.clone(),
                ],
                Then::RefreshEach { at },
            )
        }
        _ => {
            let at = member("lifecycleAt")?;
            one(
                REVIEW_HELD,
                vec![
                    member("orderId")?,
                    value(data.get("heldDirections")),
                    at.clone(),
                ],
                Then::RefreshEach { at },
            )
        }
    })
}

/// The refresh of one account's counters, bound as given.
pub fn refresh(account: Option<String>, at: Option<String>) -> Statement {
    Statement {
        sql: REFRESH,
        values: vec![account, at],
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
fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Stop> {
    Ok(match value {
        Some(Value::Array(_)) => return Err(Stop::ArrayBind(name)),
        Some(Value::Object(_)) => return Err(Stop::ObjectBind(name)),
        other => value_text(other),
    })
}

/// node-postgres's `prepareValue` for `heldDirections`, which the incumbent
/// casts to `text[]` and only compares: an array is its `arrayString`
/// literal. Any other object's text is not a well-formed array literal (or is
/// the empty one) whatever its key order, so PostgreSQL treats it alike on
/// both sides.
pub fn value(value: Option<&Value>) -> Option<String> {
    match value {
        Some(Value::Array(items)) => Some(array_string(items)),
        Some(object @ Value::Object(_)) => Some(js::stringify(object)),
        other => value_text(other),
    }
}

fn value_text(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::Null => None,
        Value::String(s) => Some(s.clone()),
        Value::Bool(b) => Some(b.to_string()),
        other => Some(js::stringify(other)),
    }
}

/// node-postgres's `arrayString`: NULL for null, a nested array in braces, and
/// any other element its `prepareValue` text, quoted with backslash escapes.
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
