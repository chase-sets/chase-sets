//! What a seller changed on the channel and has not said what to do about:
//! `reconciliation/read-model/differences.ts`, and `ebay.rs` for eBay, whose listings are compared one by one.

use crate::{Row, coded, column, ebay, joined, told, whole};
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

pub const COMPARED: &str = "SELECT connection.provider_key,run.updated_at AS compared_at,
       COALESCE(run.state IN ('running','bounded-unknown') OR (run.counts->>'sourceUnavailable')::int>0,false) AS incomplete,
       (SELECT count(*)::int FROM jsonb_array_elements(run.drift_generation->'members') AS member
        WHERE member->>'settlement'='open' AND member->>'identity'<>'finding:snapshot-age'
          AND (member->>'kind'='structural' OR (member->>'kind'='foreign-edit' AND (EXISTS (SELECT 1 FROM channel_reconciliation_items AS found
      JOIN channels_channel_listing_links AS link ON link.connection_id=found.connection_id
        AND link.channel_listing_id=found.channel_listing_id
        AND link.last_desired_state_hash=found.expected_material_fingerprint
      WHERE found.connection_id=run.connection_id AND found.channel_listing_id=substr(member->>'identity',9)
        AND found.classification='foreign-edit' AND found.compared_values IS NOT NULL
        AND found.observed_fingerprint=member->>'observedFingerprint'
        AND found.expected_material_fingerprint=member->>'expectedFingerprint')
    AND NOT EXISTS (SELECT 1 FROM channel_drift_decisions AS decision
      WHERE decision.connection_id=run.connection_id AND decision.channel_listing_id=substr(member->>'identity',9)
        AND decision.revision>(member->>'decisionRevision')::bigint)
    AND NOT EXISTS (SELECT 1 FROM channel_outbound_operations AS operation
      WHERE operation.connection_id=run.connection_id AND operation.channel_listing_id=substr(member->>'identity',9)
        AND operation.status='pending')
    AND NOT EXISTS (SELECT 1 FROM channel_outbound_operations AS operation
      WHERE operation.connection_id=run.connection_id AND operation.channel_listing_id=substr(member->>'identity',9)
        AND operation.status='in-flight')))) AND member->>'kind'='structural') AS other_count
     FROM channel_connections AS connection
     LEFT JOIN channel_reconciliation_state AS run
       ON run.connection_id=connection.connection_id AND run.account_id=connection.account_id AND run.generation>0
     WHERE connection.account_id=$1 AND connection.connection_id=$2 AND connection.status<>'disconnected'";

pub const EDITS: &str = "SELECT item.channel_listing_id,member->>'decisionRevision' AS decision_revision,item.observed_fingerprint,
       item.expected_material_fingerprint,item.compared_values,listing.item_title,listing.item_subtitle,
       listing.product_summary,count(*) OVER ()::int AS total
     FROM channel_reconciliation_state AS run
     CROSS JOIN LATERAL jsonb_array_elements(run.drift_generation->'members') AS member
     JOIN channel_reconciliation_items AS item ON item.connection_id=run.connection_id
       AND item.channel_listing_id=substr(member->>'identity',9)
     LEFT JOIN channels_listing_publication_facts AS listing
       ON listing.listing_id=item.listing_id AND listing.account_id=run.account_id
     WHERE run.account_id=$1 AND run.connection_id=$2 AND member->>'kind'='foreign-edit' AND member->>'settlement'='open' AND member->>'identity'<>'finding:snapshot-age'
          AND (member->>'kind'='structural' OR (member->>'kind'='foreign-edit' AND (EXISTS (SELECT 1 FROM channel_reconciliation_items AS found
      JOIN channels_channel_listing_links AS link ON link.connection_id=found.connection_id
        AND link.channel_listing_id=found.channel_listing_id
        AND link.last_desired_state_hash=found.expected_material_fingerprint
      WHERE found.connection_id=run.connection_id AND found.channel_listing_id=substr(member->>'identity',9)
        AND found.classification='foreign-edit' AND found.compared_values IS NOT NULL
        AND found.observed_fingerprint=member->>'observedFingerprint'
        AND found.expected_material_fingerprint=member->>'expectedFingerprint')
    AND NOT EXISTS (SELECT 1 FROM channel_drift_decisions AS decision
      WHERE decision.connection_id=run.connection_id AND decision.channel_listing_id=substr(member->>'identity',9)
        AND decision.revision>(member->>'decisionRevision')::bigint)
    AND NOT EXISTS (SELECT 1 FROM channel_outbound_operations AS operation
      WHERE operation.connection_id=run.connection_id AND operation.channel_listing_id=substr(member->>'identity',9)
        AND operation.status='pending')
    AND NOT EXISTS (SELECT 1 FROM channel_outbound_operations AS operation
      WHERE operation.connection_id=run.connection_id AND operation.channel_listing_id=substr(member->>'identity',9)
        AND operation.status='in-flight'))))
     ORDER BY (item.compared_values#>>'{observed,quantity}')::bigint<(item.compared_values#>>'{expected,quantity}')::bigint,
       listing.item_title NULLS LAST,item.channel_listing_id
     LIMIT $3";

/// `LISTING_DIFFERENCES_PAGE_SIZE`
pub const PAGE: i64 = 50;

/// `GET /connections/{connectionId}/listing-differences`
pub async fn waiting(db: &Pool, account: &str, id: &str) -> Answer {
    match read(db, account, id).await {
        Ok(Some(told)) => Answer::ok(told),
        Ok(None) => coded(StatusCode::NOT_FOUND, "not-found"),
        Err(_) => coded(StatusCode::SERVICE_UNAVAILABLE, "unavailable"),
    }
}

async fn read(db: &Pool, account: &str, id: &str) -> Result<Option<Value>, Failed> {
    if let Some(told) = ebay::read(db, account, id).await? {
        return Ok(Some(told));
    }
    let connection = [Bind::Text(account), Bind::Text(id)];
    let compared = rows::all(db, COMPARED, &connection).await?;
    let Some(compared) = compared.first() else {
        return Ok(None);
    };
    let binds = [Bind::Text(account), Bind::Text(id), Bind::Whole(PAGE)];
    let edits = rows::all(db, EDITS, &binds).await?;
    let total = match edits.first() {
        Some(edit) => told(edit, "total")?,
        None => 0.into(),
    };
    let rows: Vec<Value> = edits.iter().map(told_of).collect::<Result<_, _>>()?;
    Ok(Some(json!({
        "providerKey": told(compared, "provider_key")?,
        "comparedAt": told(compared, "compared_at")?,
        "total": total,
        "otherCount": told(compared, "other_count")?,
        "incomplete": told(compared, "incomplete")?,
        "rows": rows,
    })))
}

/// One side of `ComparedValues`.
struct Side {
    told: Value,
    currency: Value,
    quantity: f64,
}

fn side(compared: &Value, name: &str) -> Option<Side> {
    let side = compared.get(name)?;
    let quantity = side.get("quantity")?;
    let price = js::to_fixed_2(side.get("amountMinor")?.as_f64()? / 100.0);
    Some(Side {
        told: json!({ "price": price, "quantity": quantity }),
        currency: side.get("currency")?.clone(),
        quantity: quantity.as_f64()?,
    })
}

fn told_of(row: &Row) -> Result<Value, Failed> {
    let given = |name: &str| column(row, name).map(Value::as_str);
    let need = |name: &str| given(name)?.ok_or_else(rows::unread);
    let compared = column(row, "compared_values")?;
    let side = |name| side(compared, name).ok_or_else(rows::unread);
    let (observed, expected) = (side("observed")?, side("expected")?);
    let key = format!(
        "{}.{}.{}.{}",
        whole(row.get("decision_revision"))?,
        need("observed_fingerprint")?,
        need("expected_material_fingerprint")?,
        need("channel_listing_id")?,
    );
    Ok(json!({
        "key": key,
        "title": told(row, "item_title")?,
        "detail": joined(&[given("item_subtitle")?, given("product_summary")?]),
        "currency": observed.currency,
        "onChannel": observed.told,
        "inChaseSets": expected.told,
        "maybeSold": observed.quantity < expected.quantity,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_difference_says_both_sides() {
        let row = json!({
            "channel_listing_id": "chl_1",
            "decision_revision": "2",
            "observed_fingerprint": "a",
            "expected_material_fingerprint": "b",
            "compared_values": {
                "observed": { "amountMinor": 1205, "currency": "USD", "quantity": 1 },
                "expected": { "amountMinor": 1000, "currency": "USD", "quantity": 3 },
            },
            "item_title": null,
            "item_subtitle": "Base Set",
            "product_summary": "Near Mint",
        });
        let told = told_of(row.as_object().unwrap()).unwrap();
        let wanted = json!({
            "key": "2.a.b.chl_1",
            "title": null,
            "detail": "Base Set \u{b7} Near Mint",
            "currency": "USD",
            "onChannel": { "price": "12.05", "quantity": 1 },
            "inChaseSets": { "price": "10.00", "quantity": 3 },
            "maybeSold": true,
        });
        assert_eq!(told, wanted);
        let mut unread = row.as_object().unwrap().clone();
        unread["compared_values"] = json!({});
        assert!(told_of(&unread).is_err());
    }
}
