//! The leased Pricing repricing-evaluation replay pass, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, wake,
//! readiness or serving change. Each stored evaluation runs the three
//! statements of the incumbent `buildRepricingEvaluationProjectionHandlers`:
//! the evaluation row, the listing facts under their outcome locks, and the
//! outcomes recomputed from those facts. The scheduled job that requests the
//! daily digests of those facts and compacts them is here too. See the README
//! for what neither covers.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "pricing.pricing-repricing-evaluation-projection";
pub const PROJECTION: &str = "pricing-repricing-evaluation-projection";
/// The checkpoint the daily repricing digest reads before it closes a day.
pub const CHECKPOINT: &str = "pricing-repricing-evaluation-projection:pricing:v1";
pub const LEASE: &str = "projection-group:pricing.pricing-repricing-evaluation-projection";
pub const EVALUATED: &str = "pricing.repricing-policy.evaluated";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 1] = [EVALUATED];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["pricing."];
/// The group's `ownedTables`. Its reset is replay-only: the digest compacts
/// old facts into the outcome row, so the rows must survive a replay, and the
/// recompute passes over a fact at or before its listing's compaction boundary.
pub const OWNED_TABLES: &[&str] = &[
    "pricing_repricing_policy_evaluations",
    "pricing_repricing_listing_outcome_facts",
    "pricing_repricing_listing_outcomes",
];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "pricing",
    target: "pricing",
    version: 1,
    revision: 2,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    // The incumbent's 30 seconds: the recompute reads every retained fact of
    // each listing and waits behind the digest compaction's row locks.
    statement_seconds: NonZeroU32::new(30).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "repricing evaluation mutation rejected",
    interrupted: "repricing evaluation transaction interrupted",
};

/// The evaluation row, in `projection.ts`.
pub const EVALUATION_SQL: &str = r#"INSERT INTO pricing_repricing_policy_evaluations (
           evaluation_id, policy_id, policy_revision, seller_account_id,
           catalog_catalog_item_id, product_id,
           trigger_kind, trigger_event_id, trigger_signal_version,
           listings_evaluated, listings_changed, listings_skipped,
           listing_traces, signal_to_evaluation_latency_ms, evaluated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14, $15)
         ON CONFLICT (evaluation_id) DO NOTHING"#;

/// `projectListingOutcomeFacts`'s first statement: it locks each listing's
/// outcome row, first arrivals included, and adds the facts.
pub const FACTS_SQL: &str = r#"WITH incoming AS MATERIALIZED (
       SELECT trace->>'listingId' AS listing_id, $1::text AS evaluation_id,
         $2::text AS seller_account_id, $3::text AS policy_id,
         $4::text AS catalog_catalog_item_id, $5::text AS product_id,
         $6::timestamptz AS evaluated_at, $7::bigint AS global_position, trace,
         (trace->'clamps'->>'floor')::boolean AS floor_binding,
         (trace->>'frozenUntil')::timestamptz AS frozen_until
       FROM jsonb_array_elements($8::jsonb) AS traces(trace)
     ), locked AS (
       INSERT INTO pricing_repricing_listing_outcomes (listing_id, evaluation_id, seller_account_id, policy_id,
  catalog_catalog_item_id, product_id, evaluated_at, global_position, trace, floor_binding, frozen_until)
       SELECT listing_id, evaluation_id, seller_account_id, policy_id,
  catalog_catalog_item_id, product_id, evaluated_at, global_position, trace, floor_binding, frozen_until FROM incoming ORDER BY listing_id
       ON CONFLICT (listing_id) DO UPDATE SET listing_id = EXCLUDED.listing_id
       RETURNING listing_id
     )
     INSERT INTO pricing_repricing_listing_outcome_facts (listing_id, evaluation_id, seller_account_id, policy_id,
  catalog_catalog_item_id, product_id, evaluated_at, global_position, trace, floor_binding, frozen_until)
     SELECT incoming.*
     FROM incoming JOIN locked USING (listing_id)
     ON CONFLICT (listing_id, evaluation_id) DO NOTHING"#;

/// `projectListingOutcomeFacts`'s second statement: the outcomes recomputed
/// from the facts after the compaction boundary.
pub const OUTCOMES_SQL: &str = r#"WITH locked AS MATERIALIZED (
       SELECT outcome.* FROM pricing_repricing_listing_outcomes AS outcome
       WHERE outcome.listing_id = ANY($1::text[])
         AND (outcome.compacted_through_at IS NULL OR
           ($2::timestamptz, $3::text) >
           (outcome.compacted_through_at, outcome.compacted_through_evaluation_id))
       ORDER BY outcome.listing_id FOR UPDATE
     ), ordered AS (
       SELECT fact.*, locked.compaction_run_since,
         count(*) FILTER (WHERE NOT fact.floor_binding) OVER (
           PARTITION BY fact.listing_id ORDER BY fact.evaluated_at, fact.evaluation_id
           ROWS UNBOUNDED PRECEDING) AS run
       FROM locked JOIN pricing_repricing_listing_outcome_facts AS fact USING (listing_id)
       WHERE locked.compacted_through_at IS NULL OR
         (fact.evaluated_at, fact.evaluation_id) >
         (locked.compacted_through_at, locked.compacted_through_evaluation_id)
     ), runs AS (
       SELECT ordered.*, min(evaluated_at) FILTER (WHERE floor_binding) OVER (
         PARTITION BY listing_id, run) AS run_since
       FROM ordered
     ), current AS (
       SELECT DISTINCT ON (listing_id) * FROM runs
       ORDER BY listing_id, evaluated_at DESC, evaluation_id DESC
     ), last_change AS (
       SELECT DISTINCT ON (listing_id) * FROM ordered
       WHERE trace->>'outcome' = 'changed'
       ORDER BY listing_id, evaluated_at DESC, evaluation_id DESC
     )
     UPDATE pricing_repricing_listing_outcomes AS outcome SET
       evaluation_id = current.evaluation_id, seller_account_id = current.seller_account_id,
       policy_id = current.policy_id, catalog_catalog_item_id = current.catalog_catalog_item_id,
       product_id = current.product_id, evaluated_at = current.evaluated_at,
       global_position = current.global_position, trace = current.trace,
       -- Recompute in event order on replay. When the applied fact has
       -- compacted away, only a subsequent publication replaces it.
       shipping_application = CASE
         WHEN last_change.evaluation_id IS NULL THEN outcome.shipping_application
         WHEN last_change.trace ? 'shippingThresholdSnap' THEN jsonb_build_object(
           'sellerAccountId', last_change.seller_account_id, 'policyId', last_change.policy_id,
           'evaluationId', last_change.evaluation_id, 'appliedAt', last_change.evaluated_at,
           'priceAmount', last_change.trace->>'targetPriceAmount',
           'decision', last_change.trace->'shippingThresholdSnap'->>'outcome',
           -- The currency the price was applied in; null for facts recorded before it was traced.
           'currencyCode', last_change.trace->>'priceCurrencyCode')
         ELSE NULL END,
       floor_binding = current.floor_binding, frozen_until = current.frozen_until,
       floor_binding_since = CASE WHEN NOT current.floor_binding THEN NULL
         WHEN current.run = 0 THEN COALESCE(current.compaction_run_since, current.run_since)
         ELSE current.run_since END
     FROM current LEFT JOIN last_change USING (listing_id)
     WHERE outcome.listing_id = current.listing_id"#;

/// A statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler throws, which quarantines the stream: a
    /// `trigger` that is absent or null.
    Poison(&'static str),
    /// A scalar bind or listing id that is an object or array. node-postgres
    /// sends an object as its `JSON.stringify` text in JavaScript's member
    /// order and an array as an array literal; this port builds neither, so
    /// the group stalls until an operator hands it back to the incumbent.
    Bind(&'static str),
}

/// The incumbent's writes for one evaluation, in order.
#[derive(Debug, PartialEq)]
pub struct Evaluation<'a> {
    pub row: Statement,
    pub facts: Statement,
    listings: Option<&'a Value>,
    evaluated_at: Option<String>,
    evaluation_id: Option<String>,
}

impl Evaluation<'_> {
    /// The recompute, whose listing ids the incumbent collects only after the
    /// facts are in. PostgreSQL has refused `listings` by then unless it is an
    /// array of objects that each have a listing id.
    pub fn outcomes(&self) -> Result<Statement, Stop> {
        let Some(Value::Array(listings)) = self.listings else {
            return Err(Stop::Poison("listings"));
        };
        if listings.iter().any(Value::is_null) {
            return Err(Stop::Poison("listing"));
        }
        let mut ids = String::from("{");
        for (i, trace) in listings.iter().enumerate() {
            if i > 0 {
                ids.push(',');
            }
            let id = trace.as_object().and_then(|fields| fields.get("listingId"));
            match scalar(id, "listingId")? {
                None => ids.push_str("NULL"),
                Some(id) => escape_element(&id, &mut ids),
            }
        }
        ids.push('}');
        Ok(Statement {
            sql: OUTCOMES_SQL,
            values: vec![
                Some(ids),
                self.evaluated_at.clone(),
                self.evaluation_id.clone(),
            ],
        })
    }
}

/// The incumbent's writes for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Evaluation<'_>>, Stop> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    plan_data(data, row.position).map(Some)
}

/// The writes for an evaluation's payload; `position` is
/// `event.globalPosition`.
pub fn plan_data(data: &Map<String, Value>, position: i64) -> Result<Evaluation<'_>, Stop> {
    // The handler reads the trigger's members while it builds the first
    // statement's binds, so this throw comes before any write.
    let trigger = match data.get("trigger") {
        None | Some(Value::Null) => return Err(Stop::Poison("trigger")),
        Some(trigger) => trigger.as_object(),
    };
    let field = |name: &'static str| scalar(data.get(name), name);
    let trigger_field =
        |name: &'static str| scalar(trigger.and_then(|fields| fields.get(name)), name);
    let evaluation_id = field("evaluationId")?;
    let policy_id = field("policyId")?;
    let seller_account_id = field("sellerAccountId")?;
    let catalog_item_id = field("catalogItemId")?;
    let product_id = field("productId")?;
    let evaluated_at = field("evaluatedAt")?;
    let listings = data.get("listings");
    // `JSON.stringify(undefined)` is undefined, which binds NULL.
    let traces = listings.map(js::stringify);
    Ok(Evaluation {
        row: Statement {
            sql: EVALUATION_SQL,
            values: vec![
                evaluation_id.clone(),
                policy_id.clone(),
                field("policyRevision")?,
                seller_account_id.clone(),
                catalog_item_id.clone(),
                product_id.clone(),
                trigger_field("kind")?,
                trigger_field("eventId")?,
                trigger_field("signalVersion")?,
                field("listingsEvaluated")?,
                field("listingsChanged")?,
                field("listingsSkipped")?,
                traces.clone(),
                field("signalToEvaluationLatencyMs")?,
                evaluated_at.clone(),
            ],
        },
        facts: Statement {
            sql: FACTS_SQL,
            values: vec![
                evaluation_id.clone(),
                seller_account_id,
                policy_id,
                catalog_item_id,
                product_id,
                evaluated_at.clone(),
                Some(position.to_string()),
                traces,
            ],
        },
        listings,
        evaluated_at,
        evaluation_id,
    })
}

/// node-postgres's `prepareValue` of a primitive: undefined and null are SQL
/// NULL. Objects and arrays stall (see [`Stop`]).
fn scalar(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Stop> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(b)) => Ok(Some(b.to_string())),
        Some(value @ Value::Number(_)) => Ok(Some(js::stringify(value))),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        Some(Value::Array(_) | Value::Object(_)) => Err(Stop::Bind(name)),
    }
}

/// node-postgres's `escapeElement`.
fn escape_element(text: &str, out: &mut String) {
    out.push('"');
    out.push_str(&text.replace('\\', "\\\\").replace('"', "\\\""));
    out.push('"');
}
