//! The cards that were added from an eBay listing which has sold or ended since, and the seller's word that one is
//! still there (`readMissingCards` and `confirmCardStillHere` of `ebay-card-origins/read-model/store.ts`).

use crate::{Of, Sellers, Stop, sales::reason, within};
use chase_sets_api_mounts::Failed;
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::postgres::row::node_row;
use serde_json::{Value, json};

/// `managedSql`: its sales at eBay are counted here.
macro_rules! managed {
    () => {
        "EXISTS (SELECT 1 FROM channels_ebay_sale_links managed
  WHERE managed.account_id=origin.account_id AND managed.inventory_item_id=origin.item_id
    AND managed.variation<>'added')"
    };
}
/// `orderAskedSql`: an order of it is still being recorded or asked about.
macro_rules! asked {
    () => {
        concat!(
            "EXISTS (SELECT 1 FROM channels_ebay_sale_links link
  JOIN channels_ebay_order_lines line ON line.connection_id=link.connection_id
    AND line.external_listing_id=link.external_listing_id AND line.variation=link.variation
  WHERE link.account_id=origin.account_id AND link.inventory_item_id=origin.item_id
    AND link.variation='added' AND line.checked_at IS NULL
    AND (line.state IN ('pending','recording') OR ",
            reason!(),
            " IS NOT NULL))"
        )
    };
}
/// `reachableSql`: a check of the listings can still say what became of it.
macro_rules! reachable {
    () => {
        "(origin.external_listing_id IS NOT NULL AND EXISTS (SELECT 1 FROM channels_ebay_seller_bindings binding
  WHERE binding.binding_id=origin.binding_id AND binding.current_connection_id IS NOT NULL))"
    };
}
/// `seenSql`: what the seller's answer repeats, to the microsecond.
macro_rules! seen {
    () => {
        "(extract(epoch FROM origin.missing_at)*1000000)::bigint::text"
    };
}

pub const MISSING: &str = concat!(
    r#"SELECT origin.item_id AS "itemId",here.item_title AS title,here.item_subtitle AS subtitle,
       here.graded_card->>'certificationNumber' AS certificate,origin.external_listing_id AS "externalListingId",
       CASE WHEN origin.missing_at IS NULL THEN 'unknown' ELSE 'ended' END AS state,origin.missing_at AS "missingAt","#,
    seen!(),
    r#" AS seen,
       here.listing_id AS "listingId",here.listing_status AS "listingStatus",
       NOT (origin.missing_at IS NOT NULL OR (origin.managed_at IS NULL AND NOT "#,
    reachable!(),
    r#")) AS "staysOnSale",count(*) OVER ()::int AS total
     FROM channels_ebay_card_origins origin
     JOIN channels_inventory_item_facts item ON item.item_id=origin.item_id AND item.account_id=origin.account_id
       AND item.total_quantity>0
     LEFT JOIN LATERAL (SELECT * FROM channels_listing_publication_facts listing
       WHERE listing.inventory_item_id=origin.item_id AND listing.account_id=origin.account_id
         AND listing.listing_status<>'withdrawn'
       ORDER BY listing.listing_status='active' DESC,listing.listing_id LIMIT 1) here ON true
     WHERE origin.account_id=$1 AND NOT (origin.confirmed_at IS NOT NULL OR "#,
    managed!(),
    ") AND (origin.missing_at IS NOT NULL OR NOT ",
    reachable!(),
    ")
       AND NOT ",
    asked!(),
    "
     ORDER BY origin.missing_at DESC NULLS LAST,origin.item_id LIMIT 100"
);
pub const CONFIRM: &str = concat!(
    "UPDATE channels_ebay_card_origins origin SET confirmed_at=coalesce(origin.confirmed_at,greatest(now(),origin.missing_at)),
       retry_at=now(),attempts=0
     WHERE origin.account_id=$1 AND origin.item_id=$2 AND ",
    seen!(),
    " IS NOT DISTINCT FROM $3 AND NOT ",
    asked!(),
    "
       AND (origin.confirmed_at IS NOT NULL OR origin.missing_at IS NOT NULL OR NOT ",
    reachable!(),
    ")
     RETURNING origin.item_id"
);

/// `GET /missing-cards`: the cards in stock that wait for the seller's word, the latest first.
pub async fn shown(db: &Pool, account: String) -> Result<Value, Stop> {
    let mut cards = within(db, async move |handler| {
        let rows = handler.rows(MISSING, &[&account]).await?;
        let rows: Result<Vec<_>, _> = rows.iter().map(node_row).collect();
        Ok(Ok(rows?))
    })
    .await?;
    let mut total = json!(0);
    for card in &mut cards {
        let all = card.shift_remove("total");
        total = all.ok_or_else(|| Stop::Failed(Failed("the cards are not counted".into())))?;
    }
    Ok(json!({ "total": total, "cards": cards }))
}

/// Which card the seller says is still there.
#[derive(Debug, PartialEq)]
struct Said {
    item: String,
    /// What they were shown of it. None for one nobody knows the end of.
    seen: Option<String>,
}

/// `parseConfirmation`
fn said(sent: &Value) -> Option<Said> {
    let item = sent.get("itemId")?.as_str()?;
    let is_name = !item.is_empty() && item.encode_utf16().count() <= 256;
    let is_confirmed = sent.get("confirm") == Some(&Value::Bool(true));
    let seen = match sent.get("seen")? {
        Value::Null => None,
        seen => {
            let seen = seen.as_str()?;
            let is_digits = seen.bytes().all(|it| it.is_ascii_digit());
            Some((is_digits && (1..=18).contains(&seen.len())).then(|| seen.to_owned())?)
        }
    };
    (is_name && is_confirmed).then(|| Said {
        item: item.to_owned(),
        seen,
    })
}

/// `POST /missing-cards`
pub async fn confirmed(of: &Sellers, which: Of, sent: &Value) -> Result<Value, Stop> {
    let Said { item, seen } = said(sent).ok_or(Stop::Refused("invalid-selection"))?;
    let account = which.account.clone();
    within(&of.channels, async move |handler| {
        let rows = handler.rows(CONFIRM, &[&account, &item, &seen]).await?;
        Ok(if rows.is_empty() {
            Err("generation-conflict")
        } else {
            Ok(())
        })
    })
    .await?;
    shown(&of.channels, which.account).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_seller_says_that_one_card_is_still_there() {
        let long = "é".repeat(256);
        let good = json!({ "itemId": long, "seen": "1".repeat(18), "confirm": true, "more": 1 });
        let whole = Said {
            item: long.clone(),
            seen: Some("1".repeat(18)),
        };
        assert_eq!(said(&good), Some(whole));
        let mut unknown = good.clone();
        unknown["seen"] = Value::Null;
        assert_eq!(said(&unknown).map(|said| said.seen), Some(None));
        for (member, value) in [
            ("itemId", json!("")),
            ("itemId", json!(format!("{long}a"))),
            // Each counts as two.
            ("itemId", json!("🂡".repeat(129))),
            ("itemId", json!(1)),
            ("itemId", Value::Null),
            ("seen", json!("")),
            ("seen", json!("1".repeat(19))),
            ("seen", json!("-1")),
            ("seen", json!("1\n")),
            ("seen", json!("\u{661}")),
            ("seen", json!(1)),
            ("confirm", json!(false)),
            ("confirm", json!("true")),
        ] {
            let mut sent = good.clone();
            sent[member] = value;
            assert_eq!(said(&sent), None, "{sent}");
        }
        for member in ["itemId", "seen", "confirm"] {
            let mut sent = good.clone();
            sent.as_object_mut().unwrap().shift_remove(member);
            assert_eq!(said(&sent), None, "{sent}");
        }
        for sent in [json!([good]), json!("a"), Value::Null] {
            assert_eq!(said(&sent), None, "{sent}");
        }
    }
}
