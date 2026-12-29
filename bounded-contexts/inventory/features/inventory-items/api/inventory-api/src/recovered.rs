//! What the facility took back in: `recovered-items/read-model/queries.ts` and the reads of its
//! `route.ts`. Only an operator who may see evidence is told of it.

use crate::{Row, counted, not_found, page};
use chase_sets_api_mounts::{
    Answer, Caller, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

const USUAL: f64 = 50.0;
const MOST: f64 = 250.0;
const EVIDENCE: &str = "recovered-inventory.evidence";

pub const NOT_FOUND: &str = "Recovered item not found.";

/// The empty text stands for every status.
const ITEMS: &str = "SELECT *, COUNT(*) OVER()::integer AS total_count FROM inventory_recovered_items \
    WHERE ($1::text = '' OR status = $1) ORDER BY received_at ASC, recovered_item_id ASC LIMIT $2 OFFSET $3";
const COUNT: &str = "SELECT COUNT(*)::integer AS total_count FROM inventory_recovered_items \
    WHERE ($1::text = '' OR status = $1)";
const ITEM: &str = "SELECT * FROM inventory_recovered_items WHERE recovered_item_id = $1";
const AUDIT: &str = "SELECT * FROM inventory_recovered_item_audit WHERE recovered_item_id = $1 ORDER BY stream_version";
const VALUES: &str = "SELECT recovery_id, recovered_item_id, remedy_id, recovery_type, \
        gross_amount::text AS gross_amount, cost_amount::text AS cost_amount, currency_code, policy_version, \
        evidence_references, recorded_at \
    FROM inventory_recovered_item_values WHERE recovered_item_id = $1 ORDER BY recorded_at, recovery_id";
const METRICS: &str = "SELECT COUNT(*)::integer AS total_count, \
        COUNT(*) FILTER (WHERE status = 'awaiting-identification')::integer AS unidentified_count, \
        COUNT(*) FILTER (WHERE status IN ('awaiting-identification', 'quarantined', 'inspection-complete', \
            'authenticity-review', 'ready-for-disposition'))::integer AS quarantined_count, \
        COUNT(*) FILTER (WHERE status = 'sellable')::integer AS sellable_count, \
        COUNT(*) FILTER (WHERE status IN ('transferred', 'disposed'))::integer AS terminal_count, \
        (SELECT COUNT(DISTINCT recovered_item_id) FROM inventory_recovered_item_values \
            WHERE gross_amount > 0)::integer AS recovered_count, \
        COALESCE((SELECT COUNT(DISTINCT recovered_item_id)::float8 FROM inventory_recovered_item_values \
            WHERE gross_amount > 0) \
            / NULLIF(COUNT(*) FILTER (WHERE status IN ('sellable', 'transferred', 'disposed')), 0), 0)::float8 \
            AS recovery_rate, \
        COALESCE(AVG(EXTRACT(EPOCH FROM (now() - received_at)) / 3600), 0)::float8 AS average_age_hours, \
        COALESCE((SELECT SUM(gross_amount) FROM inventory_recovered_item_values), 0)::text AS gross_value, \
        COALESCE((SELECT SUM(cost_amount) FROM inventory_recovered_item_values), 0)::text AS disposition_cost, \
        COALESCE((SELECT SUM(gross_amount - cost_amount) FROM inventory_recovered_item_values), 0)::text \
            AS net_recovered_value \
    FROM inventory_recovered_items";

fn without_evidence(item: &mut Row) {
    item.insert("evidence_references".into(), json!([]));
    item.insert("disposition_authority".into(), Value::Null);
}

/// `GET /recovered-items`
pub async fn list(db: &Pool, caller: &Caller, query: &Query) -> Result<Answer, Failed> {
    let page = match page(query, USUAL, MOST) {
        Ok(page) => page,
        Err(refused) => return Ok(refused),
    };
    let status = js::trim(query.get("status").unwrap_or_default());
    let of = Bind::Text(status);
    let binds = [of, Bind::Whole(page.limit), Bind::Whole(page.offset)];
    let mut items = rows::all(db, ITEMS, &binds).await?;
    let total = match items.first() {
        Some(row) => counted(Some(row), "total_count")?,
        // The count comes with the rows, so a page past the last item has none.
        None if page.offset > 0 => {
            counted(rows::all(db, COUNT, &[of]).await?.first(), "total_count")?
        }
        None => 0,
    };
    for item in &mut items {
        item.shift_remove("total_count");
        if !caller.may(EVIDENCE) {
            without_evidence(item);
        }
    }
    let count = items.len();
    Ok(Answer::ok(
        json!({ "items": items, "total": total, "count": count }),
    ))
}

/// `GET /recovered-items/metrics`
pub async fn metrics(db: &Pool) -> Result<Answer, Failed> {
    let metrics = rows::all(db, METRICS, &[]).await?.pop();
    let metrics = metrics.ok_or_else(rows::unread)?;
    Ok(Answer::ok(Value::Object(metrics)))
}

/// `GET /recovered-items/{id}`
pub async fn single(db: &Pool, caller: &Caller, id: &str) -> Result<Answer, Failed> {
    let of = [Bind::Text(id)];
    let Some(mut item) = rows::all(db, ITEM, &of).await?.pop() else {
        return Ok(not_found(NOT_FOUND));
    };
    let (audit, values) = if caller.may(EVIDENCE) {
        let audit = rows::all(db, AUDIT, &of).await?;
        (audit, rows::all(db, VALUES, &of).await?)
    } else {
        without_evidence(&mut item);
        (Vec::new(), Vec::new())
    };
    item.insert("audit".into(), json!(audit));
    item.insert("values".into(), json!(values));
    Ok(Answer::ok(Value::Object(item)))
}
