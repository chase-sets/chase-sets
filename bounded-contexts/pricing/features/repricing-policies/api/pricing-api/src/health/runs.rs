//! The dry runs behind Pricing Health: `read-model/queries.ts`.

use super::{body, goals::Choice, is_before};
use crate::{Row, counted, dry_runs, text};
use chase_sets_api_mounts::{
    Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_pricing_repricing_round_planner::sha256;
use serde_json::{Map, Value, json};

const COMPLETED: &str = "SELECT dry_run_id, requested_at::text, completed_at::text, body_hash, health \
    FROM pricing_repricing_dry_runs \
    WHERE seller_account_id = $1 AND replacing_policy_id = $2 AND body_hash = $3 \
        AND status = 'completed' AND health IS NOT NULL \
    ORDER BY completed_at DESC, dry_run_id DESC LIMIT 1";

const COMPUTING: &str = "SELECT EXISTS (SELECT 1 FROM pricing_repricing_dry_runs AS run \
        JOIN pricing_repricing_dry_run_jobs AS job \
            ON job.job_id = run.dry_run_id AND job.payload->>'sellerAccountId' = run.seller_account_id \
        WHERE run.seller_account_id = $1 AND run.replacing_policy_id = $2 AND run.body_hash = $3 \
            AND run.status IN ('queued', 'running') AND job.status <> 'failed') AS computing";

const LATEST: &str = "SELECT dry_run_id FROM pricing_repricing_dry_runs \
    WHERE seller_account_id = $1 AND replacing_policy_id = $2 AND body_hash = $3 \
    ORDER BY requested_at DESC, dry_run_id DESC LIMIT 1";

/// Counts and sums of one currency each: no listing leaves the database.
const FACTS: &str = r#"WITH captured AS (
       SELECT (health->>'capturedAt')::timestamptz AS at
       FROM pricing_repricing_dry_runs WHERE seller_account_id = $1 AND dry_run_id = $2
     ), items AS (
       SELECT listing_id, outcome, delta_cents, flags, health,
         health->>'currencyCode' AS currency,
         COALESCE((health->>'quantity')::numeric * (health->>'currentPriceAmount')::numeric, 0) AS listed_value,
         health->'economics' IS NOT NULL AND health->'economics' <> 'null'::jsonb AS in_e,
         health->'modeled' IS NOT NULL AND health->'modeled' <> 'null'::jsonb AS in_m
       FROM pricing_repricing_dry_run_traces WHERE seller_account_id = $1 AND dry_run_id = $2
     ), amounts AS (
       SELECT currency,
         jsonb_build_object(
           'economics', jsonb_build_object(
             'value', COALESCE(sum(listed_value) FILTER (WHERE in_m AND NOT in_e), 0),
             'count', count(*) FILTER (WHERE in_m AND NOT in_e)),
           'value-at-risk', jsonb_build_object(
             'value', COALESCE(sum(listed_value) FILTER (WHERE health->>'risk' IN ('hopeless', 'slow')), 0),
             'count', count(*) FILTER (WHERE health->>'risk' IN ('hopeless', 'slow'))),
           'floor-binding', jsonb_build_object(
             'value', COALESCE(sum(listed_value) FILTER (WHERE 'floor-binding' = ANY(flags)), 0),
             'count', count(*) FILTER (WHERE 'floor-binding' = ANY(flags))),
           'stale-curve', jsonb_build_object(
             'value', COALESCE(sum(listed_value) FILTER (WHERE health->>'modeledReason' = 'stale-curve'), 0),
             'count', count(*) FILTER (WHERE health->>'modeledReason' = 'stale-curve'))
         ) AS attention
       FROM items WHERE currency IS NOT NULL GROUP BY currency
     )
     SELECT count(*) FILTER (WHERE outcome = 'changed' AND delta_cents > 0) AS raised,
       count(*) FILTER (WHERE outcome = 'changed' AND delta_cents < 0) AS lowered,
       md5(COALESCE(string_agg(to_jsonb(listing_id)::text, ',' ORDER BY listing_id) FILTER (WHERE in_e), '')) AS digest,
       count(*) FILTER (WHERE in_e) AS size,
       COALESCE((SELECT jsonb_object_agg(currency, attention) FROM amounts), '{}'::jsonb) AS attention,
       NOT EXISTS (
         SELECT 1 FROM items AS item
         LEFT JOIN pricing_market_listing_inputs AS listing
           ON listing.listing_id = item.listing_id AND listing.seller_account_id = $1
         WHERE listing.listing_id IS NULL
           OR listing.price_amount IS DISTINCT FROM (item.health->>'currentPriceAmount')::numeric
           OR listing.quantity_cap IS DISTINCT FROM (item.health->>'quantity')::integer
           OR upper(listing.price_currency_code) IS DISTINCT FROM item.currency
           OR EXISTS (
             SELECT 1 FROM pricing_demand_curve_versions AS curve
             WHERE curve.catalog_item_id = listing.catalog_catalog_item_id AND curve.product_id = listing.product_id
               AND (curve.built_at > (SELECT at FROM captured)
                 OR curve.version > (item.health#>>'{modeled,curveVersion}')::integer
                 OR (curve.version = (item.health#>>'{modeled,curveVersion}')::integer
                   AND curve.fresh_until <= $3::timestamptz))
           )
       ) AS is_current
     FROM items"#;

/// The last completed run of a body, if there is one.
pub struct Stored(Option<Row>);

impl Stored {
    fn at(&self, column: &str) -> &Value {
        self.0
            .as_ref()
            .and_then(|row| row.get(column))
            .unwrap_or(&Value::Null)
    }

    pub fn health(&self) -> &Value {
        self.at("health")
    }

    pub fn id(&self) -> Option<&str> {
        self.at("dry_run_id").as_str()
    }

    pub fn requested_at(&self) -> &str {
        self.at("requested_at").as_str().unwrap_or_default()
    }

    /// `PricingHealthRun`
    pub fn run(&self) -> Value {
        if self.0.is_none() {
            return Value::Null;
        }
        json!({
            "dryRunId": self.at("dry_run_id"),
            "requestedAt": self.at("requested_at"),
            "completedAt": self.at("completed_at"),
            "bodyHash": self.at("body_hash"),
        })
    }
}

/// `readPricingHealthRun`, without whether another is on its way.
pub async fn completed(
    db: &Pool,
    account: &str,
    policy: &str,
    hash: &str,
) -> Result<Stored, Failed> {
    let of = [Bind::Text(account), Bind::Text(policy), Bind::Text(hash)];
    Ok(Stored(rows::all(db, COMPLETED, &of).await?.pop()))
}

/// Whether a run of the body is on its way.
pub async fn is_computing(
    db: &Pool,
    account: &str,
    policy: &str,
    hash: &str,
) -> Result<bool, Failed> {
    let of = [Bind::Text(account), Bind::Text(policy), Bind::Text(hash)];
    let row = rows::all(db, COMPUTING, &of).await?.pop();
    Ok(row.is_some_and(|row| row["computing"] == true))
}

/// `ComparisonFacts`
pub struct Facts {
    pub raised: i64,
    pub lowered: i64,
    /// The listings whose Economics are known, as a digest of them.
    pub economics: Value,
    /// By currency, how much is listed that something is wrong with.
    pub attention: Value,
    /// Whether the run saw the listings and the curves there are now.
    pub is_current: bool,
}

/// `readComparisonFacts`
pub async fn facts(db: &Pool, account: &str, run: &str, now: &str) -> Result<Facts, Failed> {
    let of = [Bind::Text(account), Bind::Text(run), Bind::Text(now)];
    let row = rows::all(db, FACTS, &of).await?.pop();
    let row = row.ok_or_else(rows::unread)?;
    Ok(Facts {
        raised: counted(&row, "raised")?,
        lowered: counted(&row, "lowered")?,
        economics: json!({ "digest": row["digest"], "size": counted(&row, "size")? }),
        attention: row["attention"].clone(),
        is_current: row["is_current"] == true,
    })
}

/// What a candidate is compared with.
pub struct Wanted<'a> {
    pub account: &'a str,
    pub policy: &'a str,
    pub revision: i64,
    pub updated_at: Option<&'a str>,
    pub body: &'a Value,
    pub now: &'a str,
    /// When the run in force looked at the listings.
    pub basis_at: Option<&'a str>,
    /// That run, and its facts.
    pub basis: Option<(&'a str, &'a Facts)>,
}

/// `readCandidateComparison`: what the last run of the policy with another goal came to. None without
/// one that is newer than the policy and the run in force, and saw what there is now.
pub async fn candidate(
    db: &Pool,
    wanted: &Wanted<'_>,
    choice: &Choice,
) -> Result<Option<Value>, Failed> {
    let candidate = choice.candidate(wanted.body).ok_or_else(rows::unread)?;
    let hash = sha256(&candidate);
    let stored = completed(db, wanted.account, wanted.policy, &hash).await?;
    let of = [
        Bind::Text(wanted.account),
        Bind::Text(wanted.policy),
        Bind::Text(&hash),
    ];
    let Some(latest) = rows::all(db, LATEST, &of).await?.pop() else {
        return Ok(None);
    };
    let id = text(&latest, "dry_run_id")?;
    let Some(run) = dry_runs::found(db, wanted.account, id).await? else {
        return Ok(None);
    };
    let is_same = run["replacingPolicyId"] == wanted.policy
        && run["bodyHash"] == hash
        && run["body"]
            .as_object()
            .is_some_and(|own| sha256(&body(own)) == hash);
    let requested = run["requestedAt"].as_str().unwrap_or_default();
    for since in [wanted.updated_at, wanted.basis_at].into_iter().flatten() {
        if is_before(requested, since)? {
            return Ok(None);
        }
    }
    if !is_same {
        return Ok(None);
    }
    let is_whole = run["status"] == "completed" && stored.id() == Some(id);
    let read;
    let facts = match wanted.basis {
        _ if !is_whole => None,
        Some((basis, facts)) if basis == id => Some(facts),
        _ => {
            read = facts(db, wanted.account, id, wanted.now).await?;
            Some(&read)
        }
    };
    if facts.is_some_and(|facts| !facts.is_current) {
        return Ok(None);
    }
    let health = if is_whole {
        stored.health()
    } else {
        &Value::Null
    };
    Ok(Some(metrics(wanted, choice, &hash, &run, health, facts)))
}

/// `CandidateMetrics`
fn metrics(
    wanted: &Wanted<'_>,
    choice: &Choice,
    hash: &str,
    run: &Value,
    health: &Value,
    facts: Option<&Facts>,
) -> Value {
    let of = |at: &str| -> Value {
        let Some(currencies) = health["currencies"].as_object() else {
            return Value::Null;
        };
        let told = currencies.iter();
        let told = told.filter_map(|(code, own)| Some((code.clone(), own.pointer(at)?.clone())));
        told.collect::<Map<String, Value>>().into()
    };
    let listings = &health["population"]["listingCount"];
    let held = listings
        .as_i64()
        .zip(facts)
        .map(|(count, facts)| count - facts.raised - facts.lowered);
    let summary = &run["summary"];
    let mut reasons = Map::new();
    for name in ["pause-requested", "notify-only"] {
        let count = summary["outcomes"].get(name).filter(|own| !own.is_null());
        reasons.insert(name.into(), count.cloned().unwrap_or_else(|| 0.into()));
    }
    let skipped = summary["skipReasons"].as_object().into_iter().flatten();
    reasons.extend(skipped.map(|(name, count)| (name.clone(), count.clone())));
    let flags = Some(&summary["flags"]).filter(|own| !own.is_null());
    let directive = &wanted.body["rules"][0]["directive"];
    let mut told = json!({
        "goalId": choice.goal.id,
        "goalVersion": choice.goal.version,
        "dryRunId": run["dryRunId"],
        "status": run["status"],
        "requestedAt": run["requestedAt"],
        "completedAt": run["completedAt"],
        "bodyHash": hash,
        "targetPolicyId": wanted.policy,
        "targetRevision": wanted.revision,
        "listingCount": listings,
        "raised": facts.map(|own| own.raised),
        "lowered": facts.map(|own| own.lowered),
        "held": held,
        "heldReasons": reasons,
        "value": of("/modeledValueAmount"),
        "medianWaitDays": of("/expectedWait/medianDays"),
        "p90WaitDays": of("/expectedWait/p90Days"),
        "boundStatusCount": of("/coverage/boundStatusCount"),
        "coverage": of("/coverage/unitRatio"),
        "profitPerDay": of("/profitPerDay/value"),
        "capitalTurn": of("/capitalTurn/value"),
        "economicsSet": facts.map(|own| &own.economics),
        "flags": flags.cloned().unwrap_or_else(|| json!({})),
        "parameters": choice.parameters,
        "currencyCode": directive["currencyCode"],
    });
    for name in ["floor", "guardrails"] {
        if let Some(own) = directive.get(name) {
            told[name] = own.clone();
        }
    }
    told
}

#[cfg(test)]
mod tests {
    use super::{super::goals, *};

    #[test]
    fn a_run_is_told_by_what_it_came_to_in_each_currency() {
        let body = json!({ "rules": [{ "conditions": [], "directive": { "currencyCode": "USD", "guardrails": [] } }] });
        let wanted = Wanted {
            account: "acc_1",
            policy: "rpp_1",
            revision: 3,
            updated_at: None,
            body: &body,
            now: "2026-01-01T00:00:00.000Z",
            basis_at: None,
            basis: None,
        };
        let choice = &goals::asked(&[]).unwrap()[4];
        let currency = |value: &str| {
            json!({
                "modeledValueAmount": value, "expectedWait": { "medianDays": 7, "p90Days": null },
                "coverage": { "boundStatusCount": 1, "unitRatio": 0.5 },
                "profitPerDay": { "value": 1.5 }, "capitalTurn": { "value": null },
            })
        };
        let health = json!({
            "population": { "listingCount": 9 }, "currencies": { "USD": currency("5.00"), "EUR": currency("6.00") },
        });
        let facts = Facts {
            raised: 2,
            lowered: 3,
            economics: json!({ "digest": "d", "size": 1 }),
            attention: json!({}),
            is_current: true,
        };
        let run = json!({
            "dryRunId": "run_1", "status": "completed", "requestedAt": "1", "completedAt": "2",
            "summary": {
                "outcomes": { "notify-only": 4 }, "skipReasons": { "no-anchor": 1, "notify-only": 5 },
                "flags": { "floor-binding": 1 },
            },
        });
        let told = metrics(&wanted, choice, "h", &run, &health, Some(&facts));
        assert_eq!(told["held"], 4);
        assert_eq!(told["value"], json!({ "USD": "5.00", "EUR": "6.00" }));
        assert_eq!(told["p90WaitDays"], json!({ "USD": null, "EUR": null }));
        assert_eq!(told["coverage"], json!({ "USD": 0.5, "EUR": 0.5 }));
        let reasons = json!({ "pause-requested": 0, "notify-only": 5, "no-anchor": 1 });
        assert_eq!(told["heldReasons"], reasons);
        assert_eq!(told["guardrails"], json!([]));
        assert_eq!(told.get("floor"), None);

        let run = json!({ "dryRunId": "run_1", "status": "queued", "requestedAt": "1", "completedAt": null });
        let told = metrics(&wanted, choice, "h", &run, &Value::Null, None);
        for name in [
            "listingCount",
            "raised",
            "lowered",
            "held",
            "value",
            "economicsSet",
        ] {
            assert_eq!(told[name], Value::Null, "{name}");
        }
        assert_eq!(told["flags"], json!({}));
        assert_eq!(
            told["heldReasons"],
            json!({ "pause-requested": 0, "notify-only": 0 })
        );
    }
}
