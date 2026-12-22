//! The leased Settlement account risk source group: Identity's accounts,
//! badges and addresses, Marketplace's reviews, Payments' fraud signals and
//! saved instruments, and Settlement's own payout review holds into the
//! account risk sources payout and seller checkout risk read, all four
//! subscriptions under the group's one lease, with the group's replay-only
//! reset-and-replay recovery and the operator's blocked-stream retry of any
//! member. No bootstrap, wake, readiness or serving change. Each stored fact
//! becomes the statements of the incumbent's handlers, in their order, with
//! the values node-postgres would bind. See the README for what it does not
//! cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod sql;
#[cfg(test)]
mod tests;
pub use chase_sets_review_scoring_facts as scoring;

pub const PROJECTION: &str = "settlement-account-risk-source-projection";
pub const LEASE: &str = "projection-group:settlement.settlement-account-risk-source-projection";
/// The subscriptions' manifest `order`s, which the group runs them in.
pub const IDENTITY_ORDER: u32 = 20;
pub const MARKETPLACE_ORDER: u32 = 70;
pub const PAYMENTS_ORDER: u32 = 71;
pub const SETTLEMENT_ORDER: u32 = 72;
/// Each subscription's manifest event types, in its order.
pub const IDENTITY_EVENT_TYPES: [&str; 6] = [
    "identity.account.created",
    "identity.account.badge-assigned",
    "identity.account.badge-removed",
    "identity.shipping-address.added",
    "identity.shipping-address.updated",
    "identity.shipping-address.archived",
];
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
pub const PAYMENTS_EVENT_TYPES: [&str; 4] = [
    "payments.payment-fraud-warning-received",
    "payments.payment-fraud-review-opened",
    "payments.payment-fraud-review-closed",
    "payments.checkout-affordances-published",
];
pub const SETTLEMENT_EVENT_TYPES: [&str; 2] = [
    "settlement.payout-review-hold.placed",
    "settlement.payout-review-hold.released",
];
/// The group's `ownedTables`. Its reset is `replay-only`: no table is cleared.
pub const OWNED_TABLES: &[&str] = &[
    "settlement_account_risk_sources",
    "settlement_account_review_sources",
    "settlement_account_instrument_risk_sources",
    "settlement_account_address_risk_sources",
];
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
        target: "settlement",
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
        rejected: "settlement account risk source mutation rejected",
        interrupted: "settlement account risk source transaction interrupted",
    }
}

pub const IDENTITY: Replay = replay(
    "settlement.identity-account-risk-source-projection",
    "identity",
    1,
    "settlement-account-risk-source-projection:identity:v1",
    &IDENTITY_EVENT_TYPES,
);
pub const MARKETPLACE: Replay = replay(
    "settlement.marketplace-review-account-risk-source-projection",
    "marketplace",
    3,
    "settlement-account-risk-source-projection:marketplace:v3",
    &MARKETPLACE_EVENT_TYPES,
);
pub const PAYMENTS: Replay = replay(
    "settlement.payments-fraud-account-risk-source-projection",
    "payments",
    1,
    "settlement-account-risk-source-projection:payments:v1",
    &PAYMENTS_EVENT_TYPES,
);
pub const SETTLEMENT: Replay = replay(
    "settlement.settlement-account-risk-source-projection",
    "settlement",
    1,
    "settlement-account-risk-source-projection:settlement:v1",
    &SETTLEMENT_EVENT_TYPES,
);

/// One statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, Clone, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// What links two accounts: a payment instrument or an address they share.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Cluster {
    Instrument,
    Address,
}

impl Cluster {
    /// The active accounts a cluster key names.
    pub fn accounts(self, key: String) -> Statement {
        let sql = match self {
            Self::Instrument => sql::INSTRUMENT_ACCOUNTS,
            Self::Address => sql::ADDRESS_ACCOUNTS,
        };
        Statement {
            sql,
            values: vec![Some(key)],
        }
    }

    /// One account's count of the clusters it shares, bound as given.
    pub fn refresh(self, account: Option<String>, at: Option<String>) -> Statement {
        let sql = match self {
            Self::Instrument => sql::INSTRUMENT_REFRESH,
            Self::Address => sql::ADDRESS_REFRESH,
        };
        Statement {
            sql,
            values: vec![account, at],
        }
    }
}

/// One account's review count and rating as a seller, bound as given.
pub fn refresh_reviews(account: Option<String>, at: Option<String>) -> Statement {
    Statement {
        sql: sql::REVIEW_REFRESH,
        values: vec![account, at],
    }
}

/// One step of a fact's plan, run in order.
#[derive(Debug, Clone, PartialEq)]
pub enum Step {
    Run(Statement),
    /// Read the stored cluster key the next write replaces: the first row's,
    /// or none.
    ReadPrevious(Statement),
    /// Refresh each account sharing the key last read, unless it is null or
    /// empty (the incumbent's `if (!clusterKey) return`).
    RefreshPrevious {
        cluster: Cluster,
        at: Option<String>,
    },
    /// Refresh each account sharing this key.
    RefreshSharing {
        cluster: Cluster,
        key: String,
        at: Option<String>,
    },
    /// Run an update, then refresh the reviews of the first returned subject,
    /// when there is one and it is not empty (the incumbent's `if (accountId)`).
    RefreshReturned {
        update: Statement,
        at: Option<String>,
    },
    /// Run an update, then refresh the reviews of each distinct returned
    /// subject in returned order (the incumbent's `new Set`), with no
    /// emptiness check.
    RefreshEach {
        update: Statement,
        at: Option<String>,
    },
}

pub type Plan = Vec<Step>;

#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// The incumbent's handler throws before its transaction commits: a badge
    /// on a stream without the account prefix, an address or an instrument
    /// list it cannot read, or a scoring fact it cannot normalize. Its
    /// strict-per-stream policy quarantines the stream, and so does this port.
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

/// The Identity member's steps for the stored fact, or `None` for a type
/// outside its subscription.
pub fn identity(row: &Fact) -> Result<Option<Plan>, Stop> {
    let kind = row.kind.as_str();
    if !IDENTITY_EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let member = |name: &'static str| bind(data.get(name), name);
    Ok(Some(match kind {
        "identity.account.created" => {
            let created = member("createdAt")?.unwrap_or_else(|| row.recorded_at.clone());
            vec![run(
                sql::ACCOUNT_CREATED,
                vec![member("accountId")?, Some(created)],
            )]
        }
        "identity.account.badge-assigned" | "identity.account.badge-removed" => {
            // extractIdFromStreamId throws on another prefix, whatever the badge.
            let account = row
                .stream
                .strip_prefix(ACCOUNT_STREAM_PREFIX)
                .ok_or(Stop::Poison("streamId"))?;
            if data.get("badgeKey").and_then(Value::as_str) != Some("trusted-seller") {
                return Ok(Some(Vec::new()));
            }
            let assigned = kind == "identity.account.badge-assigned";
            vec![run(
                sql::BADGE,
                vec![
                    Some(account.to_owned()),
                    Some(assigned.to_string()),
                    Some(row.recorded_at.clone()),
                ],
            )]
        }
        "identity.shipping-address.archived" => {
            let (account, address) = (member("accountId")?, member("shippingAddressId")?);
            let at = member("archivedAt")?;
            vec![
                previous(sql::ADDRESS_PREVIOUS, &account, &address),
                run(
                    sql::ADDRESS_ARCHIVED,
                    vec![account.clone(), address, at.clone()],
                ),
                Step::Run(Cluster::Address.refresh(account, at.clone())),
                Step::RefreshPrevious {
                    cluster: Cluster::Address,
                    at,
                },
            ]
        }
        // An address added or updated.
        _ => {
            let updated = kind == "identity.shipping-address.updated";
            let key = address_cluster_key(data.get("address"))?;
            let (account, address) = (member("accountId")?, member("shippingAddressId")?);
            let at = member(if updated { "updatedAt" } else { "addedAt" })?;
            let mut steps = Vec::with_capacity(5);
            if updated {
                steps.push(previous(sql::ADDRESS_PREVIOUS, &account, &address));
            }
            steps.push(run(
                sql::ADDRESS_WRITTEN,
                vec![account.clone(), address, Some(key.clone()), at.clone()],
            ));
            steps.push(Step::Run(Cluster::Address.refresh(account, at.clone())));
            if updated {
                steps.push(Step::RefreshPrevious {
                    cluster: Cluster::Address,
                    at: at.clone(),
                });
            }
            // The key always holds its separators, so it is never empty.
            steps.push(Step::RefreshSharing {
                cluster: Cluster::Address,
                key,
                at,
            });
            steps
        }
    }))
}

/// The Marketplace member's steps for the stored fact, or `None` for a type
/// outside its subscription.
pub fn marketplace(row: &Fact) -> Result<Option<Plan>, Stop> {
    let kind = row.kind.as_str();
    if !MARKETPLACE_EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let member = |name: &'static str| bind(data.get(name), name);
    let returned = |sql, values, at| {
        vec![Step::RefreshReturned {
            update: Statement { sql, values },
            at,
        }]
    };
    Ok(Some(match kind {
        "marketplace.review.submitted" => {
            let scoring = scoring::submitted(data);
            let at = member("submittedAt")?;
            let subject = member("subjectAccountId")?;
            vec![
                run(
                    sql::REVIEW_SUBMITTED,
                    vec![
                        member("reviewId")?,
                        member("orderId")?,
                        subject.clone(),
                        member("authorRole")?,
                        member("rating")?,
                        at.clone(),
                        Some(scoring.disposition),
                        Some(scoring.reason),
                        Some(scoring.policy_version),
                        Some(js::stringify(&scoring.source_fact_versions)),
                        scoring.operational_signal,
                    ],
                ),
                Step::Run(refresh_reviews(subject, at)),
            ]
        }
        "marketplace.review.updated" => {
            let at = member("updatedAt")?;
            returned(
                sql::REVIEW_UPDATED,
                vec![member("reviewId")?, member("rating")?, at.clone()],
                at,
            )
        }
        "marketplace.review.withdrawn" => {
            let at = member("withdrawnAt")?;
            returned(
                sql::REVIEW_WITHDRAWN,
                vec![member("reviewId")?, at.clone()],
                at,
            )
        }
        "marketplace.review.revealed" => {
            let at = member("revealedAt")?;
            returned(
                sql::REVIEW_REVEALED,
                vec![member("reviewId")?, at.clone()],
                at,
            )
        }
        "marketplace.review-scoring.disposition-projected.v1" => {
            let fact = scoring::fact(&row.payload).ok_or(Stop::Poison("scoring fact"))?;
            let at = Some(fact.projected_at);
            vec![Step::RefreshEach {
                update: Statement {
                    sql: sql::REVIEW_SCORED,
                    values: vec![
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
                },
                at,
            }]
        }
        // The five review hold facts.
        _ => {
            let at = member("lifecycleAt")?;
            vec![Step::RefreshEach {
                update: Statement {
                    sql: sql::REVIEW_HELD,
                    values: vec![
                        member("orderId")?,
                        text_array(data.get("heldDirections")),
                        at.clone(),
                    ],
                },
                at,
            }]
        }
    }))
}

/// The Payments member's steps for the stored fact, or `None` for a type
/// outside its subscription.
pub fn payments(row: &Fact) -> Result<Option<Plan>, Stop> {
    let kind = row.kind.as_str();
    if !PAYMENTS_EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let member = |name: &'static str| bind(data.get(name), name);
    Ok(Some(match kind {
        "payments.payment-fraud-warning-received" => vec![run(
            sql::FRAUD_WARNING,
            vec![member("buyerAccountId")?, member("receivedAt")?],
        )],
        "payments.payment-fraud-review-opened" => vec![run(
            sql::FRAUD_REVIEW_OPENED,
            vec![member("buyerAccountId")?, member("openedAt")?],
        )],
        "payments.payment-fraud-review-closed" => {
            let flagged = data.get("outcome").and_then(Value::as_str) != Some("approved");
            vec![run(
                sql::FRAUD_REVIEW_CLOSED,
                vec![
                    member("buyerAccountId")?,
                    Some(flagged.to_string()),
                    member("closedAt")?,
                ],
            )]
        }
        // The published checkout affordances.
        _ => affordances(data)?,
    }))
}

/// Each saved instrument's stored cluster, then the account's own count.
fn affordances(data: &Map<String, Value>) -> Result<Plan, Stop> {
    // `for...of` throws unless the list is an array or a string, and reading
    // a member of a null instrument throws. Any other value that is not an
    // object has none of the members, as has a string's every character.
    let instruments: Vec<Option<&Map<String, Value>>> = match data.get("savedCheckoutInstruments") {
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| match item {
                Value::Null => Err(Stop::Poison("instrument")),
                other => Ok(other.as_object()),
            })
            .collect::<Result<_, _>>()?,
        Some(Value::String(text)) => text.chars().map(|_| None).collect(),
        _ => return Err(Stop::Poison("savedCheckoutInstruments")),
    };
    let account = bind(data.get("accountId"), "accountId")?;
    let at = bind(data.get("publishedAt"), "publishedAt")?;
    let mut steps = Vec::with_capacity(instruments.len() * 4 + 1);
    for instrument in instruments {
        let member = |name: &str| instrument.and_then(|members| members.get(name));
        let id = bind(member("instrumentId"), "instrumentId")?;
        let stored_key = member("instrumentRiskClusterKey");
        let key = bind(stored_key, "instrumentRiskClusterKey")?;
        // An absent key is undefined, which `!== null` lets through.
        let active = member("readiness").and_then(Value::as_str) != Some("removed")
            && !matches!(stored_key, Some(Value::Null));
        steps.push(previous(sql::INSTRUMENT_PREVIOUS, &account, &id));
        steps.push(run(
            sql::INSTRUMENT_WRITTEN,
            vec![
                account.clone(),
                id,
                key.clone(),
                Some(active.to_string()),
                at.clone(),
            ],
        ));
        steps.push(Step::RefreshPrevious {
            cluster: Cluster::Instrument,
            at: at.clone(),
        });
        if let Some(key) = key.filter(|_| truthy(stored_key)) {
            steps.push(Step::RefreshSharing {
                cluster: Cluster::Instrument,
                key,
                at: at.clone(),
            });
        }
    }
    steps.push(Step::Run(Cluster::Instrument.refresh(account, at)));
    Ok(steps)
}

/// The Settlement member's step for the stored fact, or `None` for a type
/// outside its subscription.
pub fn settlement(row: &Fact) -> Result<Option<Plan>, Stop> {
    let kind = row.kind.as_str();
    if !SETTLEMENT_EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let placed = kind == "settlement.payout-review-hold.placed";
    Ok(Some(vec![run(
        sql::PAYOUT_HOLD,
        vec![
            bind(data.get("accountId"), "accountId")?,
            Some(placed.to_string()),
            Some(row.version.to_string()),
            Some(row.recorded_at.clone()),
        ],
    )]))
}

fn run(sql: &'static str, values: Vec<Option<String>>) -> Step {
    Step::Run(Statement { sql, values })
}

fn previous(sql: &'static str, account: &Option<String>, id: &Option<String>) -> Step {
    Step::ReadPrevious(Statement {
        sql,
        values: vec![account.clone(), id.clone()],
    })
}

/// `addressClusterKey`: reading a member of a missing or null address throws,
/// and a value that is neither an object nor null has none of the members.
fn address_cluster_key(address: Option<&Value>) -> Result<String, Stop> {
    let address = match address {
        None | Some(Value::Null) => return Err(Stop::Poison("address")),
        Some(other) => other.as_object(),
    };
    let parts: Vec<String> = ["country", "postalCode", "state", "city", "line1", "line2"]
        .iter()
        .map(|name| cluster_part(address.and_then(|members| members.get(*name))))
        .collect::<Result<_, _>>()?;
    Ok(parts.join("|"))
}

/// `normalizeClusterPart`: only a string has `trim`.
fn cluster_part(value: Option<&Value>) -> Result<String, Stop> {
    let text = match value {
        None | Some(Value::Null) => return Ok(String::new()),
        Some(Value::String(text)) => text,
        Some(_) => return Err(Stop::Poison("address part")),
    };
    // Trimming and collapsing each `\s+` to a space joins the words between.
    let words: Vec<&str> = text
        .split(js::is_whitespace)
        .filter(|word| !word.is_empty())
        .collect();
    Ok(words.join(" ").to_lowercase())
}

/// JavaScript's truthiness of a parsed value.
fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64() != Some(0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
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
pub fn text_array(value: Option<&Value>) -> Option<String> {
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
fn array_string(items: &[Value]) -> String {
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
