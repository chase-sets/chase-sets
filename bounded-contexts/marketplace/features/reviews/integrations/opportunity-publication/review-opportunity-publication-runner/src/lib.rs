//! Marketplace's review opportunity publication as two leased scheduled jobs: one
//! publishes what each party to an order may still review whenever that changed,
//! the other marks every known order as changed when a source projection is
//! rebuilt. See the README for what differs from the incumbent.
use chase_sets_projection_runner::time::{self, Parsed};
use serde_json::{Value, json};

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

/// `reviewOpportunityFactType`.
pub const CHANGED: &str = "marketplace.review-opportunity.changed.v1";

/// `opportunitySourceProjections`: each projection a snapshot is read from, the
/// context it reads and its subscription version.
pub const SOURCES: [(&str, &str, i32); 8] = [
    ("marketplace-review-order-source-projection", "ordering", 1),
    (
        "marketplace-review-shipment-source-projection",
        "fulfillment",
        1,
    ),
    (
        "marketplace-review-support-source-projection",
        "platform-operations",
        2,
    ),
    (
        "marketplace-review-hold-reaction",
        "platform-operations",
        1,
    ),
    (
        "marketplace-review-scoring-reaction",
        "platform-operations",
        1,
    ),
    (
        "marketplace-review-moderation-reaction",
        "platform-operations",
        1,
    ),
    ("marketplace-review-projection", "marketplace", 1),
    ("marketplace-review-hold-projection", "marketplace", 1),
];

/// `SOURCES` as the incumbent binds them.
pub fn expected_sources() -> Value {
    SOURCES
        .iter()
        .map(|(name, source, version)| json!({ "name": name, "source": source, "version": version }))
        .collect()
}

pub fn opportunity_stream(order: &str) -> String {
    format!("marketplace.review-opportunity-{order}")
}

/// The certified source projections, in the order of `SOURCES`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Certified {
    positions: [i64; SOURCES.len()],
    /// Every projection's active generation, joined.
    pub generation: String,
}

/// What the snapshots a pass reads are certified against.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Proof {
    pub generation: String,
    /// How far Ordering, Fulfillment and Platform Operations were read.
    sources: [i64; 3],
    /// Marketplace's last review fact.
    head: i64,
}

/// The rows of the proof's first read, each a projection's name, position and
/// generation. None unless every projection is among them and no reaction is
/// behind the support projection, which must not certify their absence.
pub fn certified(rows: &[(String, i64, String)]) -> Option<Certified> {
    if rows.len() != SOURCES.len() {
        return None;
    }
    let mut positions = [0; SOURCES.len()];
    let mut generations = Vec::with_capacity(SOURCES.len());
    for (place, (name, ..)) in SOURCES.iter().enumerate() {
        let (_, position, generation) = rows.iter().find(|row| row.0 == *name)?;
        positions[place] = *position;
        generations.push(generation.as_str());
    }
    let [_, _, support, hold, scoring, moderation, ..] = positions;
    if [hold, scoring, moderation].iter().any(|at| *at < support) {
        return None;
    }
    Some(Certified {
        positions,
        generation: generations.join(":"),
    })
}

/// None while either local projection is behind the last review fact.
pub fn proven(sources: Certified, head: i64) -> Option<Proof> {
    let [ordering, fulfillment, support, _, _, _, reviews, holds] = sources.positions;
    (reviews >= head && holds >= head).then_some(Proof {
        generation: sources.generation,
        sources: [ordering, fulfillment, support],
        head,
    })
}

/// One party's eligibility to review the other, with PostgreSQL's text of each
/// time, and the review it has written.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Direction {
    pub eligible: String,
    pub deadline: String,
    pub state: String,
    pub held: bool,
    pub review: Option<String>,
    pub revealed: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Snapshot {
    pub buyer: String,
    pub seller: String,
    pub from_buyer: Option<Direction>,
    pub from_seller: Option<Direction>,
}

impl Snapshot {
    /// An order whose source row is gone: nothing left to review, between the
    /// parties last published.
    pub fn gone(last: &Value) -> Option<Self> {
        let party = |key: &str| last.get(key)?.as_str().map(str::to_owned);
        Some(Self {
            buyer: party("buyerAccountId")?,
            seller: party("sellerAccountId")?,
            ..Self::default()
        })
    }
}

/// The `ReviewOpportunityChangedV1` of a snapshot, or None where
/// `isReviewOpportunityChangedV1` refuses it.
pub fn fact(
    order: &str,
    generation: &str,
    snapshot: &Snapshot,
    proof: &Proof,
    at: &str,
) -> Option<Value> {
    let [ordering, fulfillment, support] = proof.sources;
    if ![order, &snapshot.buyer, &snapshot.seller]
        .into_iter()
        .all(identifier)
        || [ordering, fulfillment, support, proof.head]
            .iter()
            .any(|position| *position < 0)
    {
        return None;
    }
    Some(json!({
        "factSchemaVersion": 1,
        "orderId": order,
        "generation": generation,
        "sourceGeneration": proof.generation,
        "provenance": {
            "ordering": ordering.to_string(),
            "fulfillment": fulfillment.to_string(),
            "support": support.to_string(),
            "marketplace": proof.head.to_string(),
        },
        "generatedAt": at,
        "buyerAccountId": snapshot.buyer,
        "sellerAccountId": snapshot.seller,
        "buyerToSeller": slot("buyer", snapshot.from_buyer.as_ref())?,
        "sellerToBuyer": slot("seller", snapshot.from_seller.as_ref())?,
    }))
}

/// `opportunitySlot`, checked as the fact's own guard checks it.
fn slot(role: &str, direction: Option<&Direction>) -> Option<Value> {
    let Some(direction) = direction else {
        return Some(Value::Null);
    };
    let review = direction.review.as_deref();
    if !["allowed", "held", "expired"].contains(&direction.state.as_str())
        || review.is_some_and(|id| !identifier(id))
    {
        return None;
    }
    let revealed = match &direction.revealed {
        Some(at) => Some(instant(at)?),
        None => None,
    };
    Some(json!({
        "authorRole": role,
        "eligibleAt": instant(&direction.eligible)?,
        "effectiveDeadlineAt": instant(&direction.deadline)?,
        "submissionState": direction.state,
        "held": direction.held,
        "activeReviewId": review,
        "activeReviewRevealedAt": revealed,
    }))
}

/// `new Date(text).toISOString()` of a time PostgreSQL rendered.
fn instant(text: &str) -> Option<String> {
    match time::parse(text) {
        Parsed::Ms(ms) => time::iso(ms),
        Parsed::NaN | Parsed::Unknown => None,
    }
}

fn identifier(text: &str) -> bool {
    (1..=256).contains(&text.encode_utf16().count())
}
