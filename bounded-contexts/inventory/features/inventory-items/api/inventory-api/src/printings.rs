//! Which printing a card stands for: what an answer that confirms one is held to, and the one answer for many listings.
//! `printingRefusal` of `channel-sku-links/read-model/store.ts`, and `confirmPrintings` of its `api/runtime.ts`.

use crate::{
    channel_sku_changes::{Asked, LINKS, Why, choose, fields, invalid, misread, parsed},
    channel_skus::{PRINTING, candidates, card_key, is_sku},
    column,
    mutations::text as bind,
};
use chase_sets_api_mounts::{Answer, Call, Failed, rows};
use chase_sets_event_store::{Param, Pool, Session, Type, room};
use chase_sets_inventory_channel_sku_rematch_runner::resolution::{confirmation, same_number};
use chase_sets_inventory_order_reservation_runner::stock::whole;
use serde_json::{Map, Value, json};
use std::{
    collections::{HashMap, HashSet},
    sync::LazyLock,
};

/// `MAX_PAGE`: the listings of one answer.
pub const MOST: usize = 100;

/// One that asks about its printing again confirmed it for another card.
macro_rules! confirmed {
    () => {
        "(state = 'matched' OR (seller_selection @> $4::text::jsonb AND dimension_id IS DISTINCT FROM $5))"
    };
}
/// The seller's other listings of the card whose printing is known.
pub const PLACED: &str = concat!(
    "SELECT facts->>'printing' AS printing, ",
    confirmed!(),
    " AS confirmed FROM inventory_channel_sku_links \
    WHERE account_id = $1 AND provider_key = 'tcgplayer' AND catalog_item_id = $2 AND sku_id <> $3 \
        AND state IN ('matched', 'needs-you') AND (NOT ignored OR ",
    confirmed!(),
    ")"
);
/// Those nobody has matched yet that may be the card.
pub static OPEN: LazyLock<String> = LazyLock::new(|| {
    let (key, candidates) = (
        card_key("item.title", "item.card_number"),
        candidates("link"),
    );
    format!(
        "WITH product AS MATERIALIZED ( \
            SELECT split_part(external_key, ':', 2) AS id FROM inventory_catalog_external_catalog_item_references \
            WHERE provider_key = 'tcgplayer' AND catalog_item_id = $2 AND external_key LIKE 'product:%' \
        ), open AS ( \
            SELECT link.*, ('sku:' || link.sku_id IN (SELECT external_key FROM inventory_catalog_external_product_references \
                    WHERE provider_key = 'tcgplayer' AND catalog_item_id = $2) \
                OR coalesce(link.facts->>'productId', link.candidate_product_id, '') IN (SELECT id FROM product)) AS named \
            FROM inventory_channel_sku_links AS link \
            WHERE link.account_id = $1 AND link.provider_key = 'tcgplayer' AND link.state = 'matching' \
                AND link.sku_id <> $3 AND NOT link.ignored \
        ) \
        SELECT DISTINCT link.facts->>'printing' AS printing, link.named, link.listing->>'number' AS number \
        FROM open AS link \
        WHERE link.named OR (link.facts IS NULL \
            AND link.card_key = (SELECT {key} FROM inventory_catalog_items AS item \
                WHERE item.catalog_item_id = $2) \
            AND EXISTS (SELECT 1 {candidates} AND card.catalog_item_id = $2))"
    )
});
/// Stock of the card that no matched listing accounts for.
pub const STOCKED: &str = "SELECT EXISTS ( \
        SELECT 1 FROM inventory_items AS item \
        WHERE item.account_id = $1 AND item.catalog_catalog_item_id = $2 AND item.total_quantity > 0 \
            AND NOT EXISTS (SELECT 1 FROM inventory_channel_sku_links AS link \
                WHERE link.account_id = item.account_id AND link.provider_key = 'tcgplayer' \
                    AND link.catalog_item_id = item.catalog_catalog_item_id AND link.state = 'matched' \
                    AND link.product_id = item.product_id)) AS held";

/// What `hashtextextended` makes the lock of a card's printing from. The TypeScript takes the same.
pub fn lock_of(account: &str, card: &str) -> String {
    format!("inventory.channel-sku-printing:{account}:{card}")
}

/// A listing whose seller says which printing it is, and the card it becomes.
pub struct Confirmation<'a> {
    pub account: &'a str,
    pub card: &'a str,
    /// The number on the card.
    pub number: Option<&'a str>,
    pub sku: &'a str,
    pub printing: &'a str,
    /// In an answer for many listings the card may have no other printing at all.
    pub is_one_of_many: bool,
}

impl Confirmation<'_> {
    /// `printingRefusal`: why the card cannot stand for this printing. Whoever asks holds the card's printing lock.
    pub async fn refusal(&self, db: &mut Session) -> Result<Option<Why>, Failed> {
        let asked = confirmation(self.printing);
        let differs = |printing: Option<&str>| printing.is_some_and(|it| confirmation(it) != asked);
        let has_confirmed = json!([{ "dimensionId": PRINTING }]).to_string();
        let binds = [
            bind(&self.account),
            bind(&self.card),
            bind(&self.sku),
            bind(&has_confirmed),
            bind(&PRINTING),
        ];
        for row in &db.query(PLACED, &binds).await? {
            let is_confirmed = column::<Option<bool>>(row, "confirmed")? == Some(true);
            if differs(column(row, "printing")?) && (is_confirmed || self.is_one_of_many) {
                return Ok(Some(Why::AnotherPrinting));
            }
        }
        if !self.is_one_of_many {
            return Ok(None);
        }
        let mut is_unread = false;
        for row in &db.query(&OPEN, &binds[..3]).await? {
            let is_named = column::<Option<bool>>(row, "named")? == Some(true);
            if !is_named && !same_number(column(row, "number")?, self.number) {
                continue;
            }
            let printing: Option<&str> = column(row, "printing")?;
            if differs(printing) {
                return Ok(Some(Why::AnotherPrinting));
            }
            is_unread |= printing.is_none();
        }
        if is_unread {
            return Ok(Some(Why::StillMatching));
        }
        let rows = db.query(STOCKED, &binds[..2]).await?;
        let is_held: bool = column(rows.first().ok_or_else(rows::unread)?, "held")?;
        Ok(is_held.then_some(Why::OtherStock))
    }
}

/// The listings of a body with the revision of each. None of a body that names none so.
fn sent(body: &Map<String, Value>) -> Option<Vec<(&str, &Value)>> {
    let skus = body.get("skus")?.as_array()?.iter().map(|sku| {
        let revision = sku
            .get("revision")
            .filter(|revision| revision.is_number())?;
        Some((sku.get("skuId")?.as_str()?, revision))
    });
    skus.collect()
}

/// A page of them at most, each once and at a revision there can be.
fn page(sent: Vec<(&str, &Value)>) -> Option<Vec<(String, i64)>> {
    let names: HashSet<&str> = sent.iter().map(|(sku, _)| *sku).collect();
    if !(1..=MOST).contains(&sent.len()) || names.len() != sent.len() {
        return None;
    }
    let one = |(sku, revision): (&str, &Value)| {
        let revision = whole(revision).filter(|revision| *revision > 0)?;
        is_sku(sku).then(|| (sku.to_owned(), revision))
    };
    sent.into_iter().map(one).collect()
}

/// `POST /channel-skus/tcgplayer/confirm-printings`. Each listing is a transaction of its own, so what was confirmed
/// stays when a later one fails.
pub async fn confirm(db: &Pool, call: Call) -> Result<Answer, Failed> {
    let account = call.signed_in()?.account_id.clone();
    let body = match fields(call.body).await {
        Ok(body) => body.unwrap_or_default(),
        Err(unread) => return Ok(unread),
    };
    let Some(sent) = sent(&body) else {
        return Ok(misread());
    };
    let Some(page) = page(sent) else {
        return Ok(invalid());
    };
    let mut session = db.session().await?;
    let skus: Vec<&str> = page.iter().map(|(sku, _)| sku.as_str()).collect();
    let binds: [Param<'_>; 2] = [bind(&account), (&skus, Type::TEXT_ARRAY)];
    let links = session.query(LINKS, &binds).await?;
    let mut by_sku = HashMap::new();
    for link in &links {
        by_sku.insert(column::<&str>(link, "sku_id")?, link);
    }
    let (mut told, mut confirmed, mut changed) = (Vec::new(), 0, 0);
    for (sku, revision) in &page {
        let became = match by_sku.get(sku.as_str()) {
            None => Err(Why::Changed),
            Some(link) => {
                let options = parsed(column(link, "question_options")?)?;
                let option = options[0].as_str().filter(|option| !option.is_empty());
                let is_asked = column::<Option<&str>>(link, "dimension_id")? == Some(PRINTING)
                    && !column::<bool>(link, "ignored")?;
                match option.filter(|_| is_asked) {
                    None => Err(Why::Changed),
                    Some(option) => match Asked::read(Some(link), *revision, option)? {
                        Err(why) => Err(why),
                        // What was read for one listing is done with when the next begins.
                        Ok(asked) => {
                            let on = [account.as_str(), sku];
                            let work = async {
                                session.begin().await?;
                                let became = choose(&mut session, on, asked, option, true).await?;
                                session.commit().await?;
                                Ok::<_, Failed>(became)
                            };
                            room::step(work).await?
                        }
                    },
                }
            }
        };
        let outcome = outcome(became);
        confirmed += usize::from(outcome == "confirmed");
        changed += usize::from(outcome == "changed");
        told.push(json!({ "skuId": sku, "outcome": outcome }));
    }
    Ok(Answer::ok(json!({
        "kind": "confirmed",
        "confirmed": confirmed,
        "changed": changed,
        "needsLook": told.len() - confirmed - changed,
        "skus": told,
    })))
}

/// What became of one listing. One that Catalog has no card for any more is held out by now: its question is gone, not
/// answered.
fn outcome(became: Result<&'static str, Why>) -> &'static str {
    match became {
        Ok("excluded") => "changed",
        Ok(_) => "confirmed",
        Err(why @ (Why::AnotherPrinting | Why::StillMatching | Why::OtherStock)) => why.reason(),
        Err(_) => "changed",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_page_names_each_listing_once() {
        let read = |skus: Value| {
            let body = json!({ "skus": skus });
            sent(body.as_object().unwrap()).map(page)
        };
        for none in [
            json!(null),
            json!("7"),
            json!({}),
            json!([null]),
            json!([["7", 1]]),
            json!([{ "skuId": 7, "revision": 1 }]),
            json!([{ "skuId": "7" }]),
            json!([{ "skuId": "7", "revision": "1" }]),
        ] {
            assert_eq!(read(none.clone()), None, "{none}");
        }
        let one =
            |sku: &str, revision: f64| json!({ "skuId": sku, "revision": revision, "more": 1 });
        let many =
            |count: usize| -> Value { (1..=count).map(|n| one(&n.to_string(), 1.0)).collect() };
        for refused in [
            json!([]),
            many(MOST + 1),
            json!([one("7", 1.0), one("7", 2.0)]),
            json!([one("07", 1.0)]),
            json!([one("x", 1.0)]),
            json!([one("12345678901234567", 1.0)]),
            json!([one("7", 0.0)]),
            json!([one("7", 1.5)]),
            json!([one("7", 9_007_199_254_740_992.0)]),
        ] {
            assert_eq!(read(refused.clone()), Some(None), "{refused}");
        }
        assert_eq!(read(many(MOST)).unwrap().unwrap().len(), MOST);
        let two = read(json!([one("8", 3.0), one("7", 1.0)]))
            .unwrap()
            .unwrap();
        assert_eq!(two, [("8".to_owned(), 3), ("7".to_owned(), 1)]);
    }

    #[test]
    fn one_that_is_held_out_is_not_confirmed() {
        for (became, told) in [
            (Ok("matched"), "confirmed"),
            (Ok("needs-you"), "confirmed"),
            (Ok("excluded"), "changed"),
            (Err(Why::Changed), "changed"),
            (Err(Why::NotAsked), "changed"),
            (Err(Why::NotAllowed), "changed"),
            (Err(Why::AnotherPrinting), "another-printing"),
            (Err(Why::StillMatching), "still-matching"),
            (Err(Why::OtherStock), "other-stock"),
        ] {
            assert_eq!(outcome(became), told);
        }
    }
}
