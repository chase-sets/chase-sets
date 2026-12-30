//! One listing of the account that asks, from its own events: `loadOwnedListingState` of `runtime.ts`.

use crate::streams::{self, History};
use chase_sets_api_mounts::{Answer, Failed};
use chase_sets_event_store::Pool;
use chase_sets_marketplace_inventory_supply_runner::{
    Stop,
    listing::{Listing, STREAM, Status},
};
use chase_sets_projection_runner::Fact;
use http::StatusCode;

pub const NOT_FOUND: &str = "Listing not found.";

pub const CREATED: &str = "marketplace.listing.created";

pub struct Owned {
    pub history: History,
    pub listing: Listing,
}

/// None for a listing that was never created and for another account's.
pub async fn owned(
    db: &Pool,
    id: &str,
    account: &str,
    most: Option<usize>,
) -> Result<Option<Owned>, Failed> {
    let history = streams::whole(db, &format!("{STREAM}{id}"), most).await?;
    let listing = folded(&history.facts, id)?.filter(|listing| listing.account == account);
    Ok(listing.map(|listing| Owned { history, listing }))
}

/// None for a listing that was never created.
pub fn folded(facts: &[Fact], id: &str) -> Result<Option<Listing>, Failed> {
    let created = facts.iter().rfind(|fact| fact.kind == CREATED);
    let item = created.and_then(|fact| fact.payload["inventoryItemId"].as_str());
    Listing::fold(facts, id, item.unwrap_or_default()).map_err(unread)
}

/// What is logged of events no command writes. No value is in it.
pub fn unread(_: Stop) -> Failed {
    Failed("a listing's events could not be read".into())
}

/// A `MarketplaceListingDomainError` of the code `listing-not-found`.
pub fn not_found() -> Answer {
    Answer::error(StatusCode::NOT_FOUND, "listing_not_found", NOT_FOUND)
}

pub fn status(listing: &Listing) -> &'static str {
    match listing.status {
        Status::Draft => "draft",
        Status::Active => "active",
        Status::Paused => "paused",
        Status::Withdrawn => "withdrawn",
    }
}

/// `publicationScope`: whether buyers here can have it, or only those of another marketplace.
pub fn scope(listing: &Listing) -> &'static str {
    if listing.native {
        "native"
    } else {
        "channel-only"
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use serde_json::{Value, json};

    /// A listing's events of these kinds.
    pub fn facts(events: &[(&str, Value)]) -> Vec<Fact> {
        let events = events.iter().zip(1..);
        events
            .map(|((kind, payload), version)| Fact {
                id: format!("evt_{version}"),
                stream: "marketplace.listing-lst_1".into(),
                version,
                position: version,
                kind: format!("marketplace.listing.{kind}"),
                payload: payload.clone(),
                recorded_at: "2026-12-01T00:00:00.000Z".into(),
                occurred_at: "2026-12-01T00:00:00.000Z".into(),
                trace_id: None,
            })
            .collect()
    }

    pub fn created() -> Value {
        json!({
            "listingId": "lst_1",
            "accountId": "acc_1",
            "inventoryItemId": "inv_1",
            "catalogItemId": "cat_1",
            "productId": "prd_1",
            "selectedOptions": [],
            "gradedCard": null,
            "priceAmount": "12.00",
            "priceCurrencyCode": "USD",
            "quantityCap": 2,
            "evidence": [],
        })
    }

    #[test]
    fn a_listing_is_the_one_its_events_say() {
        assert_eq!(folded(&[], "lst_1"), Ok(None));
        let history = facts(&[("created", created()), ("published", json!({}))]);
        let listing = folded(&history, "lst_1").unwrap().unwrap();
        assert_eq!(status(&listing), "active");
        assert_eq!(scope(&listing), "native");
        assert_eq!(listing.account, "acc_1");
        let strange = facts(&[("created", created()), ("renamed", json!({}))]);
        assert!(folded(&strange, "lst_1").is_err());
    }
}
