//! The orders a seller had on TCGplayer before Chase Sets, or read from a file:
//! `tcgplayer-orders/read-model/history-summary.ts`.

pub mod file;
pub mod upload;

pub use upload::upload;

use crate::{Row, coded, column, count, refused, safe, told, unkept, whole};
use chase_sets_api_mounts::{
    Answer, Caller, Failed, Query, coerce,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

pub const SCAN: &str = "SELECT CASE WHEN c.status='paused' THEN 'paused'
       WHEN p.pairing_id IS NULL THEN 'unpaired'
       WHEN b.mismatch_at IS NOT NULL THEN 'wrong-seller'
       WHEN s.status IS NULL THEN 'waiting'
       WHEN s.status IN ('importing','sampled') AND (a.heartbeat_due_at IS NULL OR a.heartbeat_due_at < now()) THEN 'waiting'
       ELSE s.status END status,coalesce(s.checked,0) checked,s.total,s.last_attempt
     FROM channel_connections c LEFT JOIN channel_connector_pairings p ON p.connection_id=c.connection_id AND p.state='paired'
     LEFT JOIN channel_connector_liveness_authority a ON a.connection_id=c.connection_id AND a.live_pairing_id=p.pairing_id
     LEFT JOIN channel_order_history_scans s ON s.connection_id=c.connection_id AND s.account_id=c.account_id
     LEFT JOIN channel_tcgplayer_seller_bindings b ON b.connection_id=c.connection_id AND b.account_id=c.account_id
     WHERE c.provider_key='tcgplayer' AND c.account_id=$1 AND c.status IN ('active','paused')
     ORDER BY (c.status='active') DESC,(p.pairing_id IS NOT NULL) DESC,s.last_attempt DESC NULLS LAST,c.connection_id LIMIT 1";

pub const COUNT: &str = "SELECT count(*) AS count FROM channel_order_history h WHERE h.account_id=$1 AND NOT EXISTS(
       SELECT 1 FROM channel_order_observations live
       WHERE live.account_id=h.account_id AND live.order_reference=h.order_number AND live.order_reference IS NOT NULL
     )";

pub const PAGE: &str = "SELECT h.facts,h.revision,h.source FROM channel_order_history h WHERE h.account_id=$1 AND NOT EXISTS(
       SELECT 1 FROM channel_order_observations live
       WHERE live.account_id=h.account_id AND live.order_reference=h.order_number AND live.order_reference IS NOT NULL
     ) ORDER BY h.sold_at DESC,h.order_number LIMIT $2 OFFSET $3";

/// `pageSize`
const ROWS: i64 = 20;

/// `GET /order-history`
pub async fn orders(db: &Pool, caller: &Caller, query: &Query) -> Result<Answer, Failed> {
    if !caller.may("orders.view") || !caller.may("listings.view") {
        return Ok(refused(StatusCode::FORBIDDEN, "authorization_forbidden"));
    }
    let offset = query.get("offset").map_or(0.0, coerce::number_of);
    let offset = safe(offset).filter(|offset| (0..=1_000_000).contains(offset));
    let answer = match offset {
        None => coded(StatusCode::BAD_REQUEST, "invalid-input"),
        Some(offset) => Answer::ok(read(db, &caller.account_id, offset).await?),
    };
    Ok(unkept(answer, "no-store"))
}

async fn read(db: &Pool, account: &str, offset: i64) -> Result<Value, Failed> {
    let whose = Bind::Text(account);
    let scan = rows::all(db, SCAN, &[whose]).await?;
    let total = rows::all(db, COUNT, &[whose]).await?;
    let binds = [whose, Bind::Whole(ROWS + 1), Bind::Whole(offset)];
    let found = rows::all(db, PAGE, &binds).await?;
    let is_last = found.len() as i64 <= ROWS;
    let items = found.iter().take(ROWS as usize).map(item);
    Ok(json!({
        "history": progress(scan.first())?,
        "count": count(total.first().ok_or_else(rows::unread)?, "count")?,
        "items": items.collect::<Result<Vec<_>, _>>()?,
        "next": (!is_last).then_some(offset + ROWS),
        "previous": (offset > 0).then_some((offset - ROWS).max(0)),
    }))
}

/// `historyProgress`
fn progress(scan: Option<&Row>) -> Result<Value, Failed> {
    let Some(scan) = scan else {
        return Ok(json!({
            "status": "not-connected",
            "checked": 0,
            "total": null,
            "percent": null,
            "lastAttempt": null,
            "nextAction": null,
        }));
    };
    let status = crate::text(scan, "status")?;
    let checked = count(scan, "checked")?;
    let total = column(scan, "total")?.as_i64();
    let of = total.filter(|total| status == "importing" && *total > 0 && checked <= *total);
    let next = match status {
        "permission" => Some("allow"),
        "sign-in" | "wrong-seller" => Some("sign-in"),
        _ => None,
    };
    Ok(json!({
        "status": status,
        "checked": checked,
        "total": total,
        "percent": of.map(|total| 100 * checked / total),
        "lastAttempt": told(scan, "last_attempt")?,
        "nextAction": next,
    }))
}

/// `historicalRow`, and where the order was read.
fn item(row: &Row) -> Result<Value, Failed> {
    let facts = column(row, "facts")?;
    let named = |name: &str| facts.get(name).ok_or_else(rows::unread);
    let amount = |name: &str| -> Result<Value, Failed> {
        Ok(match named(name)? {
            Value::Null => Value::Null,
            cents => js::to_fixed_2(cents.as_f64().ok_or_else(rows::unread)? / 100.0).into(),
        })
    };
    let lines = named("lines")?.as_array().ok_or_else(rows::unread)?;
    let mut quantity = 0;
    let mut cents: i128 = 0;
    for line in lines {
        let sold = whole(Some(line.get("quantity").ok_or_else(rows::unread)?))?;
        let price = line.get("unitPriceAmount").and_then(Value::as_str);
        let price = price.and_then(|price| price.replacen('.', "", 1).parse::<i128>().ok());
        quantity += sold;
        cents += price.ok_or_else(rows::unread)? * i128::from(sold);
    }
    let items = format!("{}.{:02}", cents / 100, cents % 100);
    Ok(json!({
        "orderNumber": named("orderNumber")?,
        "soldAt": named("soldAt")?,
        "status": named("status")?,
        "quantity": quantity,
        "revision": told(row, "revision")?,
        "gross": amount("gross")?,
        "fees": amount("fees")?,
        "shipping": amount("shipping")?,
        "refund": amount("refund")?,
        "itemTotal": (!lines.is_empty()).then_some(items),
        "source": told(row, "source")?,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scan(status: &str, checked: i64, total: Option<i64>) -> Row {
        let row = json!({
            "status": status,
            "checked": checked,
            "total": total,
            "last_attempt": "2026-12-01T00:00:00.000Z",
        });
        row.as_object().unwrap().clone()
    }

    #[test]
    fn only_an_import_that_knows_its_length_has_a_percentage() {
        for (row, percent) in [
            (scan("importing", 2, Some(3)), json!(66)),
            (scan("importing", 3, Some(3)), json!(100)),
            (scan("importing", 4, Some(3)), json!(null)),
            (scan("importing", 0, Some(0)), json!(null)),
            (scan("importing", 2, None), json!(null)),
            (scan("waiting", 2, Some(3)), json!(null)),
        ] {
            assert_eq!(progress(Some(&row)).unwrap()["percent"], percent, "{row:?}");
        }
    }

    #[test]
    fn a_scan_that_waits_for_the_seller_says_for_what() {
        for (status, next) in [
            ("permission", json!("allow")),
            ("sign-in", json!("sign-in")),
            ("wrong-seller", json!("sign-in")),
            ("paused", json!(null)),
        ] {
            let told = progress(Some(&scan(status, 0, None))).unwrap();
            assert_eq!(told["nextAction"], next, "{status}");
        }
        assert_eq!(progress(None).unwrap()["status"], "not-connected");
    }

    fn order(lines: Value) -> Row {
        let facts = json!({
            "orderNumber": "A-1",
            "soldAt": "2026-12-01T00:00:00.000Z",
            "status": "completed",
            "lines": lines,
            "gross": 1205,
            "fees": 5,
            "shipping": 0,
            "refund": null,
        });
        let row = json!({ "facts": facts, "revision": 2, "source": "file" });
        row.as_object().unwrap().clone()
    }

    #[test]
    fn an_order_adds_up_its_lines() {
        let lines = json!([
            { "quantity": 3, "unitPriceAmount": "0.35" },
            { "quantity": 1, "unitPriceAmount": "11.00" },
        ]);
        let told = item(&order(lines)).unwrap();
        assert_eq!(
            (&told["quantity"], &told["itemTotal"]),
            (&json!(4), &json!("12.05"))
        );
        assert_eq!(
            (&told["gross"], &told["fees"]),
            (&json!("12.05"), &json!("0.05"))
        );
        assert_eq!(
            (&told["shipping"], &told["refund"]),
            (&json!("0.00"), &json!(null))
        );
        assert_eq!(item(&order(json!([]))).unwrap()["itemTotal"], Value::Null);
        assert!(item(&order(json!([{ "quantity": 1 }]))).is_err());
    }
}
