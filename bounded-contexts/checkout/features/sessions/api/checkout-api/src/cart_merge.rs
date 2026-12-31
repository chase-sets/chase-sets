//! A guest's cart taken into the cart of the account it signed in to: `cart-merge.ts`. The lines one
//! cart gains and the other loses are stored together, so a line is always in one of the two.

use crate::{
    NAME, Row,
    cart_attempt::Cart,
    cart_commands,
    cart_state::{
        CHECKED_OUT, Line, NOT_YOURS, NewLine, Refused, State, Wanted, event, is_locked, optional,
        required, seen,
    },
};
use chase_sets_api_mounts::{Answer, Commits, Failed};
use chase_sets_event_store::{
    Append, Context, Expected, NewEvent, Pool, StoreError, append_all, now,
};
use http::StatusCode;
use serde_json::{Value, json};

/// `CART_MERGE_MAX_REDECISIONS`
pub(crate) const DECIDED_AGAIN: usize = 3;
const FAILED: &str = "cart_merge_failed";

/// What each cart stores, and how many lines leave the guest's.
#[derive(Debug, Default)]
struct Merged {
    gained: Vec<NewEvent>,
    lost: Vec<NewEvent>,
    lines: usize,
}

/// `mergeCartIntoAccount`
pub async fn merge(
    db: &Pool,
    commits: &Commits,
    context: &Context,
    guest: &str,
) -> Result<Answer, Failed> {
    let account = &context.for_account_id;
    for _ in 0..=DECIDED_AGAIN {
        let source = Cart::read(db, guest).await?;
        let claimed_by = source.state.claimed_by.as_ref();
        if claimed_by.is_some_and(|claimed_by| claimed_by != account) {
            return Err(Failed(NOT_YOURS.into()));
        }
        if source.state.lines.is_empty() {
            return Ok(told(0));
        }
        let target = Cart::read(db, account).await?;
        let merged = decide(&source.state, target.state, guest, account).map_err(Failed)?;
        if merged.lines == 0 {
            return Ok(told(0));
        }
        let append = |stream, version, events| Append {
            stream,
            expected: Expected::Version(version),
            context,
            events,
        };
        let appends = [
            append(&target.stream, target.version, &merged.gained),
            append(&source.stream, source.version, &merged.lost),
        ];
        let stored = {
            let mut db = db.session().await?;
            append_all(&mut db, &appends).await
        };
        match stored {
            Ok(stored) => {
                for events in &stored {
                    commits.record(NAME, events);
                }
                return Ok(told(merged.lines));
            }
            Err(StoreError::Conflict) => {}
            Err(error) => return Err(error.into()),
        }
    }
    Err(StoreError::Conflict.into())
}

/// `decideMerge`: a line the account has already stays as the account has it, and one of the account's
/// own Listings stays with the guest.
fn decide(
    source: &State,
    mut target: State,
    guest: &str,
    account: &str,
) -> Result<Merged, Refused> {
    let mut merged = Merged::default();
    let mut moved = Vec::new();
    for line in &source.lines {
        if !target.lines.iter().any(|held| held.id == line.id) {
            if line.seller.as_deref() == Some(account) {
                continue;
            }
            let gained = gained(&target, line, account)?;
            let data = gained.payload.as_object();
            data.and_then(|data| target.take(gained.kind, data))
                .expect("an event this just made");
            merged.gained.push(gained);
        }
        moved.push(line.id.as_str());
    }
    merged.lines = moved.len();
    if moved.len() == source.lines.len() {
        let owner = source.filled_by.as_deref();
        let data = json!({ "buyerAccountId": owner, "checkedOutAt": now() });
        merged.lost.push(event(CHECKED_OUT, data));
    } else {
        let acting = source.claimed_by.as_deref().unwrap_or(guest);
        for line in moved {
            merged.lost.push(source.remove(acting, line)?);
        }
    }
    Ok(merged)
}

/// The line as the account's cart gains it. Its picture is the Catalog's to say.
fn gained(target: &State, line: &Line, account: &str) -> Result<NewEvent, Refused> {
    const STATES: [&str; 3] = ["unavailable", "changed", "waiting-for-supply"];
    let availability = line.said.get("availabilityState").and_then(Value::as_str);
    let availability = STATES
        .into_iter()
        .find(|state| availability == Some(*state));
    let line = new_line(line).ok_or("A line of the cart cannot be read.")?;
    let mut gained = target.add(account, line)?;
    gained.payload["availabilityState"] = availability.unwrap_or("available").into();
    Ok(gained)
}

fn new_line(line: &Line) -> Option<NewLine> {
    let said = &line.said;
    let text = |name| optional(said, name).map(|text| text.map(str::to_owned));
    Some(NewLine {
        id: line.id.clone(),
        item: line.item.clone(),
        product: line.product.clone(),
        language: text("itemLanguageCode")?,
        title: said.get("itemTitle")?.as_str()?.to_owned(),
        subtitle: text("itemSubtitle")?,
        picture: Default::default(),
        options: options(said)?,
        summary: text("productSummary")?,
        quantity: line.quantity,
        wanted: Wanted {
            is_locked: is_locked(said),
            listing: text("lockedListingId")?,
            preference: text("sellerPreferenceId")?,
            seen: seen(said)?,
        },
    })
}

/// `normalizeVersionSelection` of what a line says is chosen, as it is stored.
pub(crate) fn options(said: &Row) -> Option<Vec<(String, String)>> {
    let mut options: Vec<(String, String)> = Vec::new();
    for chosen in said.get("selectedOptions")?.as_array()? {
        let part = |name| required(chosen.get(name)?.as_str()?, "").ok();
        let (dimension, option) = (part("dimensionId")?, part("optionId")?);
        if options.iter().any(|(other, _)| other == dimension) {
            return None;
        }
        options.push((dimension.to_owned(), option.to_owned()));
    }
    Some(options)
}

pub fn told(lines: usize) -> Answer {
    Answer::ok(json!({ "mergedLineCount": lines }))
}

/// The buyer goes on with both carts. Nothing is stored, unless only the answer to the commit was lost.
pub fn failed(why: &Failed) -> Answer {
    tracing::warn!(
        r#type = "checkout.cart.merge-failed",
        reason = %why,
        "A guest's cart was not taken into an account's."
    );
    Answer::error(
        StatusCode::INTERNAL_SERVER_ERROR,
        FAILED,
        cart_commands::FAILED,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cart(events: &[(&str, Value)]) -> State {
        let mut state = State::default();
        for (kind, data) in events {
            state.take(kind, data.as_object().unwrap()).unwrap();
        }
        state
    }

    fn added(owner: &str, line: &str, more: &Value) -> (&'static str, Value) {
        let mut data = json!({
            "buyerAccountId": owner, "lineId": line, "catalogItemId": "cat_1", "productId": "cat_1::",
            "itemLanguageCode": "en", "itemTitle": "Weedle", "itemSubtitle": " ", "itemImageUrl": "x",
            "itemImageSrcSet": "y", "selectedOptions": [{ "dimensionId": "form", "optionId": "raw" }],
            "productSummary": null, "quantity": 2,
        });
        let more = more.as_object().unwrap().clone();
        data.as_object_mut().unwrap().extend(more);
        ("checkout.cart.line-added", data)
    }

    fn of_seller(seller: &str) -> Value {
        json!({
            "fulfillmentMode": "locked-listing", "lockedListingId": "lst_1", "sellerPreferenceId": null,
            "selectedListingSnapshot": {
                "listingId": "lst_1", "sellerAccountId": seller, "priceAmount": "3.5",
                "priceCurrencyCode": "USD", "listingStreamVersion": 2,
            },
            "availabilityState": "changed",
        })
    }

    fn kinds(events: &[NewEvent]) -> Vec<&str> {
        let kinds = events.iter().map(|event| event.kind);
        kinds
            .map(|kind| kind.strip_prefix("checkout.cart.").unwrap())
            .collect()
    }

    #[test]
    fn every_line_moves_as_it_is_now() {
        let mut chosen = of_seller("acc_2");
        chosen["lineId"] = "cli_2".into();
        let guest = cart(&[
            added("anon_1", "cli_1", &json!({})),
            added("anon_1", "cli_2", &json!({})),
            (
                "checkout.cart.line-quantity-set",
                json!({ "lineId": "cli_1", "quantity": 7 }),
            ),
            ("checkout.cart.line-fulfillment-set", chosen),
        ]);
        let merged = decide(&guest, State::default(), "anon_1", "acc_1").unwrap();
        assert_eq!(merged.lines, 2);
        assert_eq!(kinds(&merged.gained), ["line-added", "line-added"]);
        let first = &merged.gained[0].payload;
        assert_eq!(
            (&first["buyerAccountId"], &first["lineId"]),
            (&json!("acc_1"), &json!("cli_1"))
        );
        assert_eq!(first["quantity"], 7);
        assert_eq!(first["itemSubtitle"], Value::Null);
        for picture in ["itemImageUrl", "itemImageSrcSet", "itemImageLoadingUrl"] {
            assert_eq!(first[picture], Value::Null, "{picture}");
        }
        assert_eq!(first["availabilityState"], "available");
        let second = &merged.gained[1].payload;
        assert_eq!(second["fulfillmentMode"], "locked-listing");
        assert_eq!(second["selectedListingSnapshot"]["priceAmount"], "3.50");
        assert_eq!(second["availabilityState"], "changed");
        assert_eq!(kinds(&merged.lost), ["checked-out"]);
        assert_eq!(merged.lost[0].payload["buyerAccountId"], "anon_1");
    }

    #[test]
    fn a_line_the_account_has_is_only_removed_and_its_own_listing_stays() {
        let guest = cart(&[
            added("anon_1", "cli_1", &json!({})),
            added("anon_1", "cli_2", &of_seller(" acc_1 ")),
            added("anon_1", "cli_3", &of_seller("acc_2")),
        ]);
        let account = cart(&[added("acc_1", "cli_1", &json!({ "quantity": 5 }))]);
        let merged = decide(&guest, account.clone(), "anon_1", "acc_1").unwrap();
        assert_eq!(merged.lines, 2);
        assert_eq!(merged.gained.len(), 1);
        assert_eq!(merged.gained[0].payload["lineId"], "cli_3");
        assert_eq!(kinds(&merged.lost), ["line-removed", "line-removed"]);
        let own = cart(&[added("anon_1", "cli_2", &of_seller("acc_1"))]);
        assert_eq!(decide(&own, account, "anon_1", "acc_1").unwrap().lines, 0);
    }

    #[test]
    fn a_line_nobody_can_read_stops_all_of_it() {
        for odd in [
            json!({ "itemTitle": " " }),
            json!({ "itemTitle": 5 }),
            json!({ "itemSubtitle": 5 }),
            json!({ "quantity": 0 }),
            json!({ "selectedOptions": null }),
            json!({ "selectedOptions": [{ "dimensionId": "form" }] }),
            json!({ "selectedOptions": [{ "dimensionId": "a", "optionId": "b" }, { "dimensionId": " a", "optionId": "c" }] }),
        ] {
            let guest = cart(&[
                added("anon_1", "cli_1", &json!({})),
                added("anon_1", "cli_2", &odd),
            ]);
            let merged = decide(&guest, State::default(), "anon_1", "acc_1");
            assert!(merged.is_err(), "{odd}");
        }
    }
}
