//! The leased Marketplace account page group: Identity's accounts and
//! Marketplace's reviews into the account pages buyers and sellers read, both
//! subscriptions under the group's one lease, with the group's replay-only
//! reset-and-replay recovery and the operator's blocked-stream retry of either
//! member. No bootstrap, wake, readiness or serving change. Each stored fact
//! becomes the statements of `buildMarketplaceAccountProjectionHandlers` with
//! the values node-postgres would bind; a status that moved then records the
//! realtime patches of the buyer's submitted offers. See the README for what
//! it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
pub use chase_sets_review_scoring_facts as scoring;
#[cfg(test)]
mod tests;

pub const PROJECTION: &str = "marketplace-identity-account-projection";
pub const LEASE: &str = "projection-group:marketplace.marketplace-identity-account-projection";
/// The Identity subscription's manifest `order`, which runs first.
pub const IDENTITY_ORDER: u32 = 20;
/// The Marketplace subscription's manifest `order`.
pub const MARKETPLACE_ORDER: u32 = 40;
/// The Identity subscription's manifest event types, in its order.
pub const IDENTITY_EVENT_TYPES: [&str; 7] = [
    "identity.account.created",
    "identity.account.profile-updated",
    "identity.account.suspended",
    "identity.account.reactivated",
    "identity.account.closed",
    "identity.account.badge-assigned",
    "identity.account.badge-removed",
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
/// The Marketplace subscription's `streamPrefixes`. The Identity one has none.
pub const MARKETPLACE_STREAM_PREFIXES: &[&str] = &["marketplace.review-"];
/// The group's `ownedTables`. Its reset is `replay-only`: no table is cleared.
pub const OWNED_TABLES: &[&str] = &["marketplace_account_pages", "marketplace_account_reviews"];
const ACCOUNT_STREAM_PREFIX: &str = "identity.account-";

const fn replay(
    subscription: &'static str,
    source: &'static str,
    version: i32,
    checkpoint: &'static str,
    event_types: &'static [&'static str],
) -> Replay {
    Replay {
        subscription,
        projection: PROJECTION,
        source,
        target: "marketplace",
        version,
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
        rejected: "marketplace account mutation rejected",
        interrupted: "marketplace account transaction interrupted",
    }
}

pub const IDENTITY: Replay = replay(
    "marketplace.identity-account-projection",
    "identity",
    1,
    "marketplace-identity-account-projection:identity:v1",
    &IDENTITY_EVENT_TYPES,
);
pub const MARKETPLACE: Replay = replay(
    "marketplace.review-account-projection",
    "marketplace",
    3,
    "marketplace-identity-account-projection:marketplace:v3",
    &MARKETPLACE_EVENT_TYPES,
);

// The incumbent's statements, byte for byte.
/// `refreshMarketplaceAccountReputation`: the account's counters as seller and as buyer.
pub const REFRESH: &str = r#"INSERT INTO marketplace_account_pages (
       account_id,
       display_name,
       status,
       badges,
       average_rating_as_seller,
       review_count_as_seller,
       rating_count_as_seller,
       rating_1_count_as_seller,
       rating_2_count_as_seller,
       rating_3_count_as_seller,
       rating_4_count_as_seller,
       rating_5_count_as_seller,
       average_rating_as_buyer,
       review_count_as_buyer,
       rating_count_as_buyer,
       rating_1_count_as_buyer,
       rating_2_count_as_buyer,
       rating_3_count_as_buyer,
       rating_4_count_as_buyer,
       rating_5_count_as_buyer,
       reputation_updated_at,
       updated_at
     )
     SELECT
       $1,
       COALESCE((SELECT display_name FROM marketplace_account_pages WHERE account_id = $1), $1),
       COALESCE((SELECT status FROM marketplace_account_pages WHERE account_id = $1), 'active'),
       COALESCE((SELECT badges FROM marketplace_account_pages WHERE account_id = $1), '[]'::jsonb),
       CASE
         WHEN COUNT(*) FILTER (WHERE author_role = 'buyer' AND scoring_disposition = 'included') = 0 THEN NULL
         ELSE ROUND(AVG(rating) FILTER (WHERE author_role = 'buyer' AND scoring_disposition = 'included')::numeric, 2)
       END,
       COUNT(*) FILTER (WHERE author_role = 'buyer')::integer,
       COUNT(*) FILTER (WHERE author_role = 'buyer' AND scoring_disposition = 'included')::integer,
       COUNT(*) FILTER (WHERE author_role = 'buyer' AND scoring_disposition = 'included' AND rating = 1)::integer,
       COUNT(*) FILTER (WHERE author_role = 'buyer' AND scoring_disposition = 'included' AND rating = 2)::integer,
       COUNT(*) FILTER (WHERE author_role = 'buyer' AND scoring_disposition = 'included' AND rating = 3)::integer,
       COUNT(*) FILTER (WHERE author_role = 'buyer' AND scoring_disposition = 'included' AND rating = 4)::integer,
       COUNT(*) FILTER (WHERE author_role = 'buyer' AND scoring_disposition = 'included' AND rating = 5)::integer,
       CASE
         WHEN COUNT(*) FILTER (WHERE author_role = 'seller' AND scoring_disposition = 'included') = 0 THEN NULL
         ELSE ROUND(AVG(rating) FILTER (WHERE author_role = 'seller' AND scoring_disposition = 'included')::numeric, 2)
       END,
       COUNT(*) FILTER (WHERE author_role = 'seller')::integer,
       COUNT(*) FILTER (WHERE author_role = 'seller' AND scoring_disposition = 'included')::integer,
       COUNT(*) FILTER (WHERE author_role = 'seller' AND scoring_disposition = 'included' AND rating = 1)::integer,
       COUNT(*) FILTER (WHERE author_role = 'seller' AND scoring_disposition = 'included' AND rating = 2)::integer,
       COUNT(*) FILTER (WHERE author_role = 'seller' AND scoring_disposition = 'included' AND rating = 3)::integer,
       COUNT(*) FILTER (WHERE author_role = 'seller' AND scoring_disposition = 'included' AND rating = 4)::integer,
       COUNT(*) FILTER (WHERE author_role = 'seller' AND scoring_disposition = 'included' AND rating = 5)::integer,
       $2,
       $2
     FROM marketplace_account_reviews
     WHERE subject_account_id = $1
       AND status = 'active'
       AND revealed_at IS NOT NULL
       AND held = false
     ON CONFLICT (account_id) DO UPDATE SET
       average_rating_as_seller = EXCLUDED.average_rating_as_seller,
       review_count_as_seller = EXCLUDED.review_count_as_seller,
       rating_count_as_seller = EXCLUDED.rating_count_as_seller,
       rating_1_count_as_seller = EXCLUDED.rating_1_count_as_seller,
       rating_2_count_as_seller = EXCLUDED.rating_2_count_as_seller,
       rating_3_count_as_seller = EXCLUDED.rating_3_count_as_seller,
       rating_4_count_as_seller = EXCLUDED.rating_4_count_as_seller,
       rating_5_count_as_seller = EXCLUDED.rating_5_count_as_seller,
       average_rating_as_buyer = EXCLUDED.average_rating_as_buyer,
       review_count_as_buyer = EXCLUDED.review_count_as_buyer,
       rating_count_as_buyer = EXCLUDED.rating_count_as_buyer,
       rating_1_count_as_buyer = EXCLUDED.rating_1_count_as_buyer,
       rating_2_count_as_buyer = EXCLUDED.rating_2_count_as_buyer,
       rating_3_count_as_buyer = EXCLUDED.rating_3_count_as_buyer,
       rating_4_count_as_buyer = EXCLUDED.rating_4_count_as_buyer,
       rating_5_count_as_buyer = EXCLUDED.rating_5_count_as_buyer,
       reputation_updated_at = EXCLUDED.reputation_updated_at,
       updated_at = EXCLUDED.updated_at"#;

/// `updateMarketplaceAccountBadges`.
pub const BADGE: &str = r#"INSERT INTO marketplace_account_pages (
       account_id,
       display_name,
       status,
       badges,
       updated_at
     ) VALUES (
       $1,
       $1,
       'active',
       CASE WHEN $3 THEN jsonb_build_array($2::text) ELSE '[]'::jsonb END,
       $4
     )
     ON CONFLICT (account_id) DO UPDATE SET
       badges = CASE
         WHEN $3 THEN (
           SELECT COALESCE(jsonb_agg(value ORDER BY value), '[]'::jsonb)
           FROM (
             SELECT DISTINCT value
             FROM jsonb_array_elements_text(marketplace_account_pages.badges || jsonb_build_array($2::text)) AS badge(value)
           ) badges
         )
         ELSE COALESCE(
           (
             SELECT jsonb_agg(value ORDER BY value)
             FROM jsonb_array_elements_text(marketplace_account_pages.badges) AS badge(value)
             WHERE value <> $2
           ),
           '[]'::jsonb
         )
       END,
       updated_at = EXCLUDED.updated_at"#;

/// `projectMarketplaceAccountStatus`. A returned row means the status moved.
pub const ACCOUNT_STATUS: &str = r#"INSERT INTO marketplace_account_pages (account_id, display_name, status, status_stream_version, updated_at)
     VALUES ($1, $1, $2, $3, $4)
     ON CONFLICT (account_id) DO UPDATE SET
       status = EXCLUDED.status,
       status_stream_version = EXCLUDED.status_stream_version,
       updated_at = EXCLUDED.updated_at
     WHERE marketplace_account_pages.status_stream_version < EXCLUDED.status_stream_version
     RETURNING account_id"#;

pub const ACCOUNT_CREATED: &str = r#"INSERT INTO marketplace_account_pages (
           account_id,
           display_name,
           status,
           status_stream_version,
           badges,
           updated_at
         ) VALUES ($1, $2, 'active', $3, '[]'::jsonb, $4)
         ON CONFLICT (account_id) DO UPDATE SET
           display_name = EXCLUDED.display_name,
           status = EXCLUDED.status,
           status_stream_version = EXCLUDED.status_stream_version,
           updated_at = EXCLUDED.updated_at
         WHERE marketplace_account_pages.status_stream_version < EXCLUDED.status_stream_version"#;

pub const PROFILE_UPDATED: &str = r#"INSERT INTO marketplace_account_pages (
           account_id,
           display_name,
           status,
           badges,
           updated_at
         ) VALUES (
           $1,
           $2,
           COALESCE((SELECT status FROM marketplace_account_pages WHERE account_id = $1), 'active'),
           COALESCE((SELECT badges FROM marketplace_account_pages WHERE account_id = $1), '[]'::jsonb),
           $3
         )
         ON CONFLICT (account_id) DO UPDATE SET
           display_name = EXCLUDED.display_name,
           updated_at = EXCLUDED.updated_at"#;

pub const REVIEW_SUBMITTED: &str = r#"INSERT INTO marketplace_account_reviews (
           review_id,
           order_id,
           subject_account_id,
           author_role,
           rating,
           status,
           updated_at,
           held,
           scoring_disposition,
           scoring_reason_code,
           scoring_policy_version,
           scoring_source_fact_versions,
           scoring_operational_signal
         ) VALUES ($1, $2, $3, $4, $5, 'active', $6, false, $7, $8, $9, $10::jsonb, $11)
         ON CONFLICT (review_id) DO UPDATE SET
           order_id = EXCLUDED.order_id,
           subject_account_id = EXCLUDED.subject_account_id,
           author_role = EXCLUDED.author_role,
           rating = EXCLUDED.rating,
           status = EXCLUDED.status,
           scoring_disposition = EXCLUDED.scoring_disposition,
           scoring_reason_code = EXCLUDED.scoring_reason_code,
           scoring_policy_version = EXCLUDED.scoring_policy_version,
           scoring_source_fact_versions = EXCLUDED.scoring_source_fact_versions,
           scoring_operational_signal = EXCLUDED.scoring_operational_signal,
           updated_at = EXCLUDED.updated_at"#;

pub const REVIEW_UPDATED: &str = r#"UPDATE marketplace_account_reviews
         SET rating = $2,
             updated_at = $3
         WHERE review_id = $1
         RETURNING subject_account_id"#;

pub const REVIEW_WITHDRAWN: &str = r#"UPDATE marketplace_account_reviews
         SET status = 'withdrawn',
             updated_at = $2
         WHERE review_id = $1
         RETURNING subject_account_id"#;

pub const REVIEW_REVEALED: &str = r#"UPDATE marketplace_account_reviews
         SET revealed_at = $2
         WHERE review_id = $1
           AND revealed_at IS NULL
         RETURNING subject_account_id"#;

pub const REVIEW_SCORED: &str = r#"UPDATE marketplace_account_reviews
         SET scoring_disposition = CASE WHEN author_role = 'buyer' THEN $2 ELSE $4 END,
             scoring_reason_code = CASE WHEN author_role = 'buyer' THEN $3 ELSE $5 END,
             scoring_policy_version = $6,
             scoring_source_fact_versions = $7::jsonb,
             scoring_operational_signal = $8,
             last_scoring_stream_version = $9,
             updated_at = GREATEST(updated_at, $10::timestamptz)
         WHERE order_id = $1
           AND last_scoring_stream_version <= $9
         RETURNING subject_account_id"#;

/// The five review hold events share this text.
pub const REVIEW_HELD: &str = r#"UPDATE marketplace_account_reviews
             SET held = CASE
               WHEN author_role = 'buyer' THEN 'buyer-to-seller' = ANY($2::text[])
               ELSE 'seller-to-buyer' = ANY($2::text[])
             END,
                 updated_at = GREATEST(updated_at, $3::timestamptz)
             WHERE order_id = $1
             RETURNING subject_account_id"#;

/// One statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// What follows the planned statement, read from its rows. Each refresh binds
/// the account and time as given.
#[derive(Debug, PartialEq)]
pub enum Then {
    Nothing,
    /// Record the patches of the account's submitted offers, when the status
    /// moved (the incumbent's `onAccountStatusChanged`).
    PatchOffers {
        buyer: String,
    },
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
    pub statement: Statement,
    pub then: Then,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// The incumbent's handler throws before its transaction commits: a
    /// stream id without the account prefix, or a scoring fact it cannot
    /// normalize. Its strict-per-stream policy quarantines the stream, and so
    /// does this port.
    Poison(&'static str),
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// A payload array or object bound directly outside `heldDirections`. The
    /// incumbent sends its PostgreSQL array literal, or `JSON.stringify` of
    /// the object in the key order its jsonb payload parsed to. This port
    /// builds neither; the group stalls until a handback.
    Coercion(&'static str),
}

/// The Identity member's write for the stored fact, or `None` for a type
/// outside its subscription.
pub fn identity(row: &Fact) -> Result<Option<Plan>, Stop> {
    let kind = row.kind.as_str();
    if !IDENTITY_EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let member = |name: &'static str| bind(data.get(name), name);
    let version = Some(row.version.to_string());
    let recorded = Some(row.recorded_at.clone());
    // extractIdFromStreamId throws on another prefix.
    let stream_account = || {
        row.stream
            .strip_prefix(ACCOUNT_STREAM_PREFIX)
            .map(str::to_owned)
            .ok_or(Stop::Poison("streamId"))
    };
    let status = |status: &str| -> Result<Plan, Stop> {
        let account = stream_account()?;
        Ok(Plan {
            statement: Statement {
                sql: ACCOUNT_STATUS,
                values: vec![
                    Some(account.clone()),
                    Some(status.to_owned()),
                    version.clone(),
                    recorded.clone(),
                ],
            },
            then: Then::PatchOffers { buyer: account },
        })
    };
    let badge = |assigned: bool| -> Result<Statement, Stop> {
        // The stream's account id is read before the badge is bound.
        let account = stream_account()?;
        Ok(Statement {
            sql: BADGE,
            values: vec![
                Some(account),
                member("badgeKey")?,
                Some(assigned.to_string()),
                recorded.clone(),
            ],
        })
    };
    let statement = match kind {
        "identity.account.created" => Statement {
            sql: ACCOUNT_CREATED,
            values: vec![
                member("accountId")?,
                member("displayName")?,
                version,
                recorded,
            ],
        },
        "identity.account.profile-updated" => {
            let account = stream_account()?;
            Statement {
                sql: PROFILE_UPDATED,
                values: vec![Some(account), member("displayName")?, recorded],
            }
        }
        "identity.account.suspended" => return status("suspended").map(Some),
        "identity.account.reactivated" => return status("active").map(Some),
        "identity.account.closed" => return status("closed").map(Some),
        "identity.account.badge-assigned" => badge(true)?,
        // The last subscribed type: a badge removed.
        _ => badge(false)?,
    };
    Ok(Some(Plan {
        statement,
        then: Then::Nothing,
    }))
}

/// The Marketplace member's write for the stored fact, or `None` for a type
/// outside its subscription.
pub fn marketplace(row: &Fact) -> Result<Option<Plan>, Stop> {
    let kind = row.kind.as_str();
    if !MARKETPLACE_EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let member = |name: &'static str| bind(data.get(name), name);
    let plan = |sql, values, then| Plan {
        statement: Statement { sql, values },
        then,
    };
    Ok(Some(match kind {
        "marketplace.review.submitted" => {
            let scoring = scoring::submitted(data);
            let submitted = member("submittedAt")?;
            let subject = member("subjectAccountId")?;
            plan(
                REVIEW_SUBMITTED,
                vec![
                    member("reviewId")?,
                    member("orderId")?,
                    subject.clone(),
                    member("authorRole")?,
                    member("rating")?,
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
            plan(
                REVIEW_UPDATED,
                vec![member("reviewId")?, member("rating")?, at.clone()],
                Then::RefreshReturned { at },
            )
        }
        "marketplace.review.withdrawn" => {
            let at = member("withdrawnAt")?;
            plan(
                REVIEW_WITHDRAWN,
                vec![member("reviewId")?, at.clone()],
                Then::RefreshReturned { at },
            )
        }
        "marketplace.review.revealed" => {
            let at = member("revealedAt")?;
            plan(
                REVIEW_REVEALED,
                vec![member("reviewId")?, at.clone()],
                Then::RefreshReturned { at },
            )
        }
        "marketplace.review-scoring.disposition-projected.v1" => {
            let fact = scoring::fact(&row.payload).ok_or(Stop::Poison("scoring fact"))?;
            let at = Some(fact.projected_at);
            plan(
                REVIEW_SCORED,
                vec![
                    Some(fact.order_id),
                    Some(fact.buyer_to_seller.disposition),
                    Some(fact.buyer_to_seller.reason),
                    Some(fact.seller_to_buyer.disposition),
                    Some(fact.seller_to_buyer.reason),
                    Some(fact.buyer_to_seller.policy_version),
                    Some(js::stringify(&fact.buyer_to_seller.source_fact_versions)),
                    fact.buyer_to_seller
                        .operational_signal
                        .or(fact.seller_to_buyer.operational_signal),
                    Some(row.version.to_string()),
                    at.clone(),
                ],
                Then::RefreshEach { at },
            )
        }
        // The five review hold events.
        _ => {
            let at = member("lifecycleAt")?;
            plan(
                REVIEW_HELD,
                vec![
                    member("orderId")?,
                    value(data.get("heldDirections")),
                    at.clone(),
                ],
                Then::RefreshEach { at },
            )
        }
    }))
}

/// The refresh of one account's counters, bound as given.
pub fn refresh(account: Option<String>, at: Option<String>) -> Statement {
    Statement {
        sql: REFRESH,
        values: vec![account, at],
    }
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`. An
/// array or object is refused (see `Stop`).
fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Stop> {
    Ok(match value {
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Coercion(name)),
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
