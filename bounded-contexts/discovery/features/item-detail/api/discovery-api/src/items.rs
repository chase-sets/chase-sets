//! An item's page, and what its seller sees beside it.

use crate::told;
use chase_sets_api_mounts::{
    Answer, Caller, Failed,
    rows::{self, Bind, unread},
};
use chase_sets_discovery_item_page::{
    ItemPageLookupError, ItemPageRead, ItemPageSelect,
    reply::{ItemPageReadError, ItemPageResponse, read_public_item_page},
};
use chase_sets_event_store::Pool;
use discovery_seller_overlay::{
    OverlayRequest, ResolvedOverlayActor,
    collation::EnglishOfferCollation,
    projection::{
        BoundSelect, OfferCollation, ProjectionError, SellerOverlayProjection, SellerOverlaySelects,
    },
    seller_overlay,
};
use serde_json::{Map, Value};

/// The words of the refusals, by the keys the read models name them with.
pub const WORDS: [(&str, &str); 3] = [
    (
        "discovery.features.itemDetail.api.route.auth.required",
        "Sign in to view seller details.",
    ),
    (
        "discovery.features.itemDetail.api.route.item.not.found",
        "Item not found.",
    ),
    (
        "discovery.features.itemDetail.api.route.forbidden",
        "You do not have permission to view seller details.",
    ),
];

fn words(key: &'static str) -> String {
    let known = WORDS.iter().find(|(name, _)| *name == key);
    known.map_or(key, |(_, words)| words).to_owned()
}

/// What the item page's statements call reader views. No environment has those views, so each
/// statement brings along what they stand for.
const RELATIONS: &str = include_str!("item_page_relations.sql");

fn over_tables(statement: &str) -> String {
    let named = statement.replace("public.discovery_item_page_reader_", "reader_");
    format!("{RELATIONS}{named}")
}

struct Reads<'a>(&'a Pool);

/// The time an offer is ranked by is a number, where every other `BIGINT` stays text.
fn ranked(mut row: Map<String, Value>) -> Result<Map<String, Value>, Failed> {
    if let Some(at) = row.get_mut("rank_created_at_ms") {
        let number: Option<i64> = at.as_str().and_then(|text| text.parse().ok());
        *at = number.ok_or_else(unread)?.into();
    }
    Ok(row)
}

impl ItemPageRead for Reads<'_> {
    type Error = Failed;

    async fn rows(&self, statement: ItemPageSelect<'_>) -> Result<Vec<Value>, Failed> {
        let binds = statement.params().map(Bind::Text);
        let found = rows::all(self.0, &over_tables(statement.sql()), &binds).await?;
        let found = found.into_iter().map(|row| ranked(row).map(Value::Object));
        found.collect()
    }
}

impl SellerOverlaySelects for Reads<'_> {
    type Error = Failed;

    async fn rows<const N: usize>(
        &self,
        statement: BoundSelect<'_, N>,
    ) -> Result<Vec<Map<String, Value>>, Failed> {
        let binds = statement.params().map(Bind::Text);
        let found = rows::all(self.0, statement.sql(), &binds).await?;
        found.into_iter().map(ranked).collect()
    }
}

async fn found(
    db: &Pool,
    collation: &EnglishOfferCollation,
    reference: &str,
) -> Result<ItemPageResponse, Failed> {
    let compare = |left: &str, right: &str| collation.compare_text(left, right);
    let page = read_public_item_page(&Reads(db), reference, compare).await;
    page.map_err(|error| match error {
        ItemPageReadError::Projection(ItemPageLookupError::Read(failed)) => failed,
        ItemPageReadError::Projection(ItemPageLookupError::InvalidRow)
        | ItemPageReadError::Reply(_) => unread(),
    })
}

pub async fn page(
    db: &Pool,
    collation: &EnglishOfferCollation,
    reference: &str,
) -> Result<Answer, Failed> {
    let page = found(db, collation, reference).await?;
    told(page.status(), page.into_json(words).map_err(|_| unread())?)
}

/// The same page for a reader that tells something else of it. None where there is no such item.
pub async fn read(
    db: &Pool,
    collation: &EnglishOfferCollation,
    reference: &str,
) -> Result<Option<Value>, Failed> {
    let page = found(db, collation, reference).await?;
    if page == ItemPageResponse::NotFound {
        return Ok(None);
    }
    page.into_json(words).map(Some).map_err(|_| unread())
}

/// Whether there is such an item is said before whether the caller may see more of it.
pub async fn overlay(
    db: &Pool,
    collation: &EnglishOfferCollation,
    caller: Option<&Caller>,
    reference: &str,
    selected_listing_id: Option<&str>,
) -> Result<Answer, Failed> {
    let actor = caller.map(|caller| ResolvedOverlayActor {
        account_id: &caller.account_id,
        permissions: &caller.permissions,
    });
    let request = OverlayRequest {
        item_reference: reference,
        selected_listing_id,
    };
    let projection = SellerOverlayProjection::new(Reads(db), collation);
    let overlay = seller_overlay(&projection, actor, request).await;
    let overlay = overlay.map_err(|error| match error {
        ProjectionError::Read(failed) => failed,
        _ => unread(),
    })?;
    told(overlay.status(), overlay.into_json(words))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_the_ranking_time_becomes_a_number() {
        let row = |value: Value| value.as_object().unwrap().clone();
        let told = ranked(row(json!({"rank_created_at_ms": "-1", "count": "2"})));
        assert_eq!(
            told,
            Ok(row(json!({"rank_created_at_ms": -1, "count": "2"})))
        );
        assert_eq!(
            ranked(row(json!({"count": null}))),
            Ok(row(json!({"count": null})))
        );
        let none = ranked(row(json!({"rank_created_at_ms": null})));
        assert_eq!(none, Err(unread()));
    }
}
