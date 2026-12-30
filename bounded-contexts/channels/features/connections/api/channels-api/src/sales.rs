//! Whether a seller's TCGplayer sales are recorded by themselves, and the orders the seller has to look
//! at: `tcgplayer-orders/read-model/absorption.ts` and `orders-to-check.ts`. What changes them is in
//! `sale_changes.rs`.

use crate::{
    Row, coded, column, count, iso, joined, millis, read_on, refused, text, told, unkept, whole,
};
use chase_sets_api_mounts::{Answer, Caller, Failed, rows};
use chase_sets_event_store::{Param, Pool, Session, Type};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

pub const READING: &str = "SELECT s.last_read_at,
         CASE WHEN c.status<>'active' OR NOT EXISTS (
             SELECT 1 FROM channel_connector_pairings p WHERE p.connection_id=c.connection_id AND p.state='paired'
           ) THEN NULL
           WHEN b.mismatch_at IS NOT NULL OR s.status='wrong-seller' THEN 'wrong-seller'
           WHEN s.status='sign-in' THEN 'sign-in' END AS sign_in,
         (SELECT count(DISTINCT coalesce(o.order_reference,o.provider_event_id))::integer
           FROM channel_order_observations o
           WHERE o.connection_id=c.connection_id AND o.account_id=c.account_id AND o.state='gap'
             AND NOT EXISTS (SELECT 1 FROM channel_order_attention a
               WHERE a.connection_id=o.connection_id AND a.order_reference=o.order_reference
                 AND (a.resolved_at IS NULL OR a.answer IS NOT NULL))) AS open_gaps
       FROM channel_connections c
       LEFT JOIN channel_order_history_scans s ON s.connection_id=c.connection_id AND s.account_id=c.account_id
       LEFT JOIN channel_tcgplayer_seller_bindings b ON b.connection_id=c.connection_id AND b.account_id=c.account_id
       WHERE c.connection_id=$1 AND c.account_id=$2 AND c.provider_key='tcgplayer'";

pub const CUTOFF: &str = "SELECT absorb_from,interval_from,snapshot_captured_at,revision::text
       FROM channel_order_absorption WHERE connection_id=$1";

pub const CHECK: &str = "WITH open AS (
       SELECT order_reference,jsonb_agg(jsonb_build_object('reason',reason,'lines',affected_lines) ORDER BY reason) AS issues
       FROM channel_order_attention
       WHERE account_id=$1 AND connection_id=$2 AND resolved_at IS NULL GROUP BY order_reference
     )
     SELECT open.order_reference,open.issues,latest.record,(count(*) OVER ())::integer AS to_check
     FROM open LEFT JOIN LATERAL (
       SELECT o.record FROM channel_order_observations o
       WHERE o.account_id=$1 AND o.connection_id=$2 AND o.order_reference=open.order_reference
         AND o.record->>'kind'='order'
       ORDER BY (o.pull_id=$3) DESC NULLS LAST,o.sequence DESC LIMIT 1
     ) latest ON true
     ORDER BY (latest.record->>'soldAt')::timestamptz DESC NULLS LAST,open.order_reference LIMIT $4";

pub const NAMES: &str = "SELECT sku.id AS sku_id,exported.reference_columns,linked.item_title,linked.inventory_item_id
     FROM unnest($2::text[]) AS sku(id)
     LEFT JOIN LATERAL (
       SELECT entry.reference_columns FROM (
         SELECT snapshot_id,snapshot_generation FROM channel_inventory_snapshots
         WHERE connection_id=$1 AND surface='live' ORDER BY snapshot_generation DESC LIMIT $3
       ) recent JOIN channel_inventory_snapshot_rows entry
         ON entry.snapshot_id=recent.snapshot_id AND entry.external_key='product:'||sku.id
       ORDER BY recent.snapshot_generation DESC LIMIT 1
     ) exported ON true
     LEFT JOIN LATERAL (
       SELECT listing.item_title,listing.inventory_item_id FROM channels_channel_listing_links link
       JOIN channels_listing_publication_facts listing ON listing.listing_id=link.listing_id
       WHERE link.connection_id=$1 AND channel_tcgplayer_listing_sku(link.external_listing_id)=sku.id
         AND NOT (link.last_desired_intent='delist' AND link.publish_state='delisted')
       ORDER BY link.channel_listing_id LIMIT 1
     ) linked ON true";

/// `historyAbsorptionPullId`
pub const PULL: &str = "history-absorption.v1";

/// `tcgplayerSellerPortalUrl`: only ever followed by the seller's own browser.
const PORTAL: &str = "https://store.tcgplayer.com/";
pub(crate) const SITE: &str = PORTAL;

/// `shownOrders`, `shownItems` and `namedSnapshots`
const ORDERS: i64 = 20;
const ITEMS: usize = 5;
const SNAPSHOTS: i64 = 20;

/// `GET /connections/{connectionId}/automatic-sales`
pub async fn status(db: &Pool, caller: &Caller, id: &str) -> Result<Answer, Failed> {
    if !caller.may("orders.view") {
        return Ok(refused(StatusCode::FORBIDDEN, "authorization_forbidden"));
    }
    let told = read(&mut db.session().await?, &caller.account_id, id).await?;
    let missing = || coded(StatusCode::NOT_FOUND, "connection-not-found");
    Ok(unkept(told.map_or_else(missing, Answer::ok), "no-store"))
}

/// `readAutomaticSalesStatus`, on one connection, which may be in the transaction that changed it.
pub async fn read(session: &mut Session, account: &str, id: &str) -> Result<Option<Value>, Failed> {
    let binds: [Param<'_>; 2] = [(&id, Type::TEXT), (&account, Type::TEXT)];
    let reading = read_on(session, READING, &binds).await?;
    let Some(reading) = reading.first() else {
        return Ok(None);
    };
    let cutoff = read_on(session, CUTOFF, &binds[..1]).await?;
    let to_check = to_check(session, account, id).await?;
    told_of(reading, cutoff.first(), to_check).map(Some)
}

fn told_of(reading: &Row, cutoff: Option<&Row>, to_check: Value) -> Result<Value, Failed> {
    let kept = |name: &str| cutoff.map_or(Ok(Value::Null), |row| told(row, name));
    let from = kept("absorb_from")?;
    let sign_in = told(reading, "sign_in")?;
    let portal = (!sign_in.is_null()).then_some(PORTAL);
    Ok(json!({
        "enabled": !from.is_null(),
        "absorbFrom": from,
        "snapshotCapturedAt": kept("snapshot_captured_at")?,
        "revision": whole(Some(&kept("revision")?))?,
        "lastReadAt": told(reading, "last_read_at")?,
        "signIn": sign_in,
        "recoveryUrl": portal,
        "openGaps": count(reading, "open_gaps")?,
        "toCheck": to_check,
    }))
}

/// One order as `readOrdersToCheck` has it, with the lines its issues are about.
struct Order<'a> {
    row: &'a Row,
    lines: Vec<&'a Value>,
}

/// `lineIdentity`
fn identity(line: &Value) -> String {
    let named = |name: &str| line.get(name).cloned().unwrap_or_default();
    js::stringify(&json!([named("productId"), named("skuId")]))
}

fn list<'a>(value: &'a Value, name: &str) -> Result<&'a [Value], Failed> {
    let list = value.get(name).and_then(Value::as_array);
    list.map(Vec::as_slice).ok_or_else(rows::unread)
}

fn issues(row: &Row) -> Result<&[Value], Failed> {
    let issues = column(row, "issues")?.as_array();
    issues.map(Vec::as_slice).ok_or_else(rows::unread)
}

impl<'a> Order<'a> {
    fn of(row: &'a Row) -> Result<Self, Failed> {
        let record = column(row, "record")?;
        let lines = match record {
            Value::Null => &[],
            record => list(record, "lines")?,
        };
        let known: HashSet<String> = lines.iter().map(identity).collect();
        let mut named = HashSet::new();
        for issue in issues(row)? {
            for line in list(issue, "lines")? {
                let identity = line.get("identity").and_then(Value::as_str);
                named.insert(identity.ok_or_else(rows::unread)?);
            }
        }
        // An issue that names anything else is about the whole order.
        let is_whole = named.is_empty() || named.iter().any(|named| !known.contains(*named));
        let is_told = |line: &&Value| is_whole || named.contains(identity(line).as_str());
        Ok(Self {
            row,
            lines: lines.iter().filter(is_told).collect(),
        })
    }

    fn shown(&self) -> &[&'a Value] {
        &self.lines[..self.lines.len().min(ITEMS)]
    }

    fn told(&self, names: &HashMap<String, Name>) -> Result<Value, Failed> {
        let record = column(self.row, "record")?;
        let sold_at = match record {
            Value::Null => None,
            record => {
                let sold_at = record.get("soldAt").and_then(Value::as_str);
                Some(iso(millis(sold_at.ok_or_else(rows::unread)?)?)?)
            }
        };
        let mut reasons = Vec::new();
        for issue in issues(self.row)? {
            let reason = issue.get("reason").and_then(Value::as_str);
            let told = reason_of(reason.unwrap_or_default(), list(issue, "lines")?);
            if !reasons.contains(&told) {
                reasons.push(told);
            }
        }
        let items: Vec<Value> = self
            .shown()
            .iter()
            .map(|line| item(line, names))
            .collect::<Result<_, _>>()?;
        Ok(json!({
            "orderNumber": told(self.row, "order_reference")?,
            "soldAt": sold_at,
            "reasons": reasons,
            "items": items,
            "moreItems": self.lines.len().saturating_sub(ITEMS),
        }))
    }
}

/// `orderCheckReason`
fn reason_of(reason: &str, lines: &[Value]) -> &'static str {
    let is_place = |line: &Value| {
        let detail = line.get("detail").and_then(Value::as_str);
        detail.is_some_and(|detail| detail.starts_with("storage-location-"))
    };
    match reason {
        "tcgplayer-order-unmapped" | "channel-order-unmapped" => {
            match !lines.is_empty() && lines.iter().all(is_place) {
                true => "location",
                false => "unmapped",
            }
        }
        "tcgplayer-order-identity-ambiguous" => "unidentified",
        "tcgplayer-order-cancelled" => "cancelled",
        "tcgplayer-order-in-snapshot-interval" => "in-check",
        "backdated-sale" => "late",
        "channel-order-sale-absent" => "sale-absent",
        _ => "refused",
    }
}

fn item(line: &Value, names: &HashMap<String, Name>) -> Result<Value, Failed> {
    let name = sku(line).and_then(|sku| names.get(sku));
    let named = |name: &str| line.get(name).cloned().ok_or_else(rows::unread);
    Ok(json!({
        "title": name.and_then(|name| name.title.clone()),
        "description": name.map_or(Value::Null, |name| name.description.clone()),
        "inventoryItemId": name.map_or(Value::Null, |name| name.item.clone()),
        "productId": named("productId")?,
        "quantity": named("quantity")?,
    }))
}

fn sku(line: &Value) -> Option<&str> {
    line.get("skuId")?.as_str()
}

/// `SkuName`, no more of it than is told here.
struct Name {
    title: Option<String>,
    description: Value,
    item: Value,
}

impl Name {
    fn of(row: &Row) -> Result<Self, Failed> {
        let columns = column(row, "reference_columns")?;
        let given = |name: &str| {
            let value = columns.get(name).and_then(Value::as_str).map(js::trim);
            value.filter(|value| !value.is_empty())
        };
        let title = given("Product Name").or(column(row, "item_title")?.as_str());
        let words = ["Set Name", "Number", "Condition"].map(given);
        Ok(Self {
            title: title.map(str::to_owned),
            description: joined(&words),
            item: told(row, "inventory_item_id")?,
        })
    }
}

/// `readOrdersToCheck`
async fn to_check(session: &mut Session, account: &str, id: &str) -> Result<Value, Failed> {
    let binds: [Param<'_>; 4] = [
        (&account, Type::TEXT),
        (&id, Type::TEXT),
        (&PULL, Type::TEXT),
        (&ORDERS, Type::INT8),
    ];
    let found = read_on(session, CHECK, &binds).await?;
    let orders: Vec<Order<'_>> = found.iter().map(Order::of).collect::<Result<_, _>>()?;
    let mut skus: Vec<&str> = Vec::new();
    for sku in orders
        .iter()
        .flat_map(Order::shown)
        .filter_map(|line| sku(line))
    {
        if !skus.contains(&sku) {
            skus.push(sku);
        }
    }
    let mut names = HashMap::new();
    if !skus.is_empty() {
        let binds: [Param<'_>; 3] = [
            (&id, Type::TEXT),
            (&skus, Type::TEXT_ARRAY),
            (&SNAPSHOTS, Type::INT8),
        ];
        for row in read_on(session, NAMES, &binds).await? {
            names.insert(text(&row, "sku_id")?.to_owned(), Name::of(&row)?);
        }
    }
    let told: Vec<Value> = orders
        .iter()
        .map(|order| order.told(&names))
        .collect::<Result<_, _>>()?;
    let total = match found.first() {
        Some(row) => count(row, "to_check")?,
        None => 0,
    };
    Ok(json!({ "count": total, "orders": told }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(product: &str, sku: Option<&str>) -> Value {
        json!({ "productId": product, "skuId": sku, "quantity": 2 })
    }

    fn row(issues: Value, record: Value) -> Row {
        let row = json!({ "order_reference": "A-1", "issues": issues, "record": record });
        row.as_object().unwrap().clone()
    }

    fn record() -> Value {
        json!({
            "soldAt": "2026-12-01T00:00:00Z",
            "lines": [line("1", Some("11")), line("2", None), line("3", Some("33"))],
        })
    }

    #[test]
    fn an_issue_is_about_the_lines_it_names() {
        for (named, told) in [
            (vec![], vec!["1", "2", "3"]),
            (vec![r#"["2",null]"#], vec!["2"]),
            (vec![r#"["1","11"]"#, r#"["3","33"]"#], vec!["1", "3"]),
            (vec![r#"["1","11"]"#, "order"], vec!["1", "2", "3"]),
        ] {
            let lines: Vec<Value> = named
                .iter()
                .map(|identity| json!({ "identity": identity, "detail": null }))
                .collect();
            let issues = json!([{ "reason": "backdated-sale", "lines": lines }]);
            let row = row(issues, record());
            let order = Order::of(&row).unwrap();
            let lines: Vec<&str> = order
                .lines
                .iter()
                .map(|line| line["productId"].as_str().unwrap())
                .collect();
            assert_eq!(lines, told);
        }
    }

    #[test]
    fn an_order_nothing_was_read_of_is_told_without_its_lines() {
        let issues = json!([
            { "reason": "backdated-sale", "lines": [] },
            { "reason": "backdated-sale", "lines": [] },
        ]);
        let row = row(issues, Value::Null);
        let told = Order::of(&row).unwrap().told(&HashMap::new()).unwrap();
        let wanted = json!({
            "orderNumber": "A-1",
            "soldAt": null,
            "reasons": ["late"],
            "items": [],
            "moreItems": 0,
        });
        assert_eq!(told, wanted);
    }

    #[test]
    fn an_item_is_called_what_the_sellers_own_export_calls_it() {
        let row = json!({
            "sku_id": "11",
            "reference_columns": { "Product Name": " Pikachu ", "Set Name": "", "Number": "25", "Condition": "Near Mint" },
            "item_title": "Other",
            "inventory_item_id": "inv_1",
        });
        let name = Name::of(row.as_object().unwrap()).unwrap();
        let names = HashMap::from([("11".to_owned(), name)]);
        let told = item(&line("1", Some("11")), &names).unwrap();
        assert_eq!(told["title"], "Pikachu");
        assert_eq!(told["description"], "25 \u{b7} Near Mint");
        assert_eq!(told["inventoryItemId"], "inv_1");
        let unnamed = item(&line("1", None), &names).unwrap();
        assert_eq!(unnamed["title"], Value::Null);
    }

    #[test]
    fn a_reason_is_told_in_the_sellers_terms() {
        let place = json!({ "detail": "storage-location-missing" });
        let other = json!({ "detail": null });
        for (reason, lines, told) in [
            ("channel-order-unmapped", vec![place.clone()], "location"),
            ("channel-order-unmapped", vec![place, other], "unmapped"),
            ("tcgplayer-order-unmapped", vec![], "unmapped"),
            ("tcgplayer-order-cancelled", vec![], "cancelled"),
            ("insufficient-stock", vec![], "refused"),
        ] {
            assert_eq!(reason_of(reason, &lines), told);
        }
    }

    #[test]
    fn a_seller_who_never_turned_it_on_has_it_off() {
        let reading = json!({ "last_read_at": null, "sign_in": "sign-in", "open_gaps": 2 });
        let told = told_of(reading.as_object().unwrap(), None, json!([])).unwrap();
        assert_eq!(told["enabled"], false);
        assert_eq!(told["revision"], 0);
        assert_eq!(told["recoveryUrl"], PORTAL);
    }
}
