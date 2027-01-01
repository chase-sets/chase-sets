//! What a seller says of a listing's photos without sending one: what a photo shows, the order they come in,
//! and that one is shown no longer. The three routes of `route.ts`, and the commands of `domain.ts` behind them.

use crate::{
    NAME,
    attempts::is_id,
    authored_text::rejection,
    changes::{Maker, either, event, fields, text_of},
    listing,
    listing_changes::{Event, Refused, Stop, changed},
    photos, streams,
};
use chase_sets_api_mounts::{Answer, Body, Failed, coerce};
use chase_sets_event_store::{Append, Expected, Pool, append};
use chase_sets_marketplace_inventory_supply_runner::listing::{STREAM, Status};
use chase_sets_marketplace_offer_policy_runner::schema::datetime;
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};
use std::collections::HashSet;

/// What a route does.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Step {
    Classify,
    Reorder,
    Remove,
}

/// What its caller asks for.
#[derive(Debug, PartialEq)]
enum Asked<'a> {
    Classify { photo: &'a str, said: Said },
    Reorder(Vec<String>),
    Remove { photo: &'a str },
}

/// What a photo shows. What is left out is stored as none.
#[derive(Debug, Default, PartialEq)]
struct Said {
    slot: Option<String>,
    view: Option<String>,
    alt: Option<String>,
    captured: Option<String>,
}

/// One of the changes, of the listing `id` of the session's account. `photo` is the one the address names.
pub async fn change(
    db: &Pool,
    maker: &Maker,
    step: Step,
    id: &str,
    photo: &str,
    body: Body,
) -> Result<Answer, Failed> {
    let body = match step {
        Step::Remove => Value::Null,
        _ => match fields(body).await {
            Ok(body) => body,
            Err(refused) => return Ok(refused),
        },
    };
    changed(made(db, maker, step, id, photo, &body).await)
}

async fn made(
    db: &Pool,
    maker: &Maker,
    step: Step,
    id: &str,
    photo: &str,
    body: &Value,
) -> Result<Answer, Stop> {
    if !is_id(id) {
        return Err(Refused::Address.into());
    }
    let asked = Asked::read(step, photo, body)?;
    let stream = format!("{STREAM}{id}");
    let facts = streams::whole(db, &stream, None).await?.facts;
    let (listing, shown) = (listing::folded(&facts, id)?, photos::folded(&facts)?);
    let listing = listing.filter(|listing| listing.account == maker.account());
    let listing = listing.ok_or(Refused::Missing)?;
    if listing.status == Status::Withdrawn {
        return Err(Refused::Rejected.into());
    }
    let (kind, payload) = asked.decide(&shown)?;
    let stored = {
        let events = [event(kind, payload)];
        let appending = Append {
            stream: &stream,
            expected: Expected::Version(facts.len() as i64),
            context: &maker.context,
            events: &events,
        };
        let mut session = db.session().await.map_err(Failed::from)?;
        append(&mut session, appending).await?
    };
    maker.commits.record(NAME, &stored);
    let version = facts.len() + stored.len();
    let status = asked.status();
    Ok(Answer::ok(
        json!({ "id": id, "version": version, "status": status }),
    ))
}

impl<'a> Asked<'a> {
    fn read(step: Step, photo: &'a str, body: &Value) -> Result<Self, Stop> {
        Ok(match step {
            Step::Classify => {
                // `parseOptionalString`
                let said = |name| {
                    let said = text_of(body, name).map(js::trim);
                    said.filter(|said| !said.is_empty()).map(str::to_owned)
                };
                let said = Said {
                    slot: said("slotId"),
                    view: said("viewKind"),
                    alt: said("altText"),
                    captured: said("capturedAt"),
                };
                Self::Classify { photo, said }
            }
            Step::Reorder => {
                let given = either(body, "orderedPhotoIds", "ordered_photo_ids");
                Self::Reorder(ordered(given)?)
            }
            Step::Remove => Self::Remove { photo },
        })
    }

    /// What it is called once it is done.
    fn status(&self) -> &'static str {
        match self {
            Self::Classify { .. } => "photo-classified",
            Self::Reorder(_) => "photos-reordered",
            Self::Remove { .. } => "photo-removed",
        }
    }

    /// The event of it, over every photo the listing was ever given.
    fn decide(&self, photos: &[Value]) -> Result<Event, Stop> {
        let rejected = || Stop::from(Refused::Rejected);
        let mut shown = photos.iter().filter(|photo| photo["status"] == "active");
        Ok(match self {
            Self::Classify { photo, said } => {
                let shown = shown.find(|shown| shown["photoId"] == **photo);
                let shown = shown.ok_or_else(rejected)?;
                let mut tokens = [&said.slot, &said.view].into_iter().flatten();
                if !tokens.all(|token| is_token(token)) {
                    return Err(rejected());
                }
                // What it says already is not judged again.
                let alt = said.alt.as_deref();
                let alt = alt.filter(|alt| shown["altText"] != **alt);
                if let Some(unsafe_text) = alt.and_then(rejection) {
                    let (code, words) = unsafe_text.told();
                    let answer = Answer::error(StatusCode::BAD_REQUEST, code, words);
                    return Err(Stop::Told(answer));
                }
                if !said.captured.as_deref().is_none_or(datetime) {
                    return Err(rejected());
                }
                let payload = json!({
                    "photoId": photo,
                    "slotId": said.slot,
                    "viewKind": said.view,
                    "altText": said.alt,
                    "capturedAt": said.captured,
                });
                ("marketplace.listing.photo-classified", payload)
            }
            Self::Reorder(order) => {
                let named: HashSet<_> = order.iter().map(String::as_str).collect();
                let shown: Vec<_> = shown.map(|photo| photo["photoId"].as_str()).collect();
                let is_whole = named.len() == order.len()
                    && shown.len() == order.len()
                    && shown
                        .iter()
                        .all(|id| id.is_some_and(|id| named.contains(id)));
                if !is_whole {
                    return Err(rejected());
                }
                let payload = json!({ "orderedPhotoIds": order });
                ("marketplace.listing.photos-reordered", payload)
            }
            Self::Remove { photo } => {
                if !shown.any(|shown| shown["photoId"] == **photo) {
                    return Err(rejected());
                }
                let payload = json!({ "photoId": photo });
                ("marketplace.listing.photo-removed", payload)
            }
        })
    }
}

/// `orderedPhotoIds`: what is no list has no photos.
fn ordered(given: Option<&Value>) -> Result<Vec<String>, Failed> {
    let given = given.and_then(Value::as_array).into_iter().flatten();
    let mut order = Vec::new();
    for entry in given {
        let entry = coerce::string(entry);
        let entry = entry.ok_or_else(|| Failed("a photo has no text".into()))?;
        let entry = js::trim(&entry);
        if !entry.is_empty() {
            order.push(entry.to_owned());
        }
    }
    Ok(order)
}

/// `LISTING_PHOTO_SLOT_TOKEN_PATTERN`
pub fn is_token(text: &str) -> bool {
    let is_one = |byte: u8| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-';
    (2..=64).contains(&text.len())
        && text.starts_with(|first: char| first.is_ascii_lowercase())
        && text.bytes().all(is_one)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::photos::tests::photo;
    use chase_sets_marketplace_listing_photos::photos::hydrated;

    /// Two that are shown, and one that was removed.
    fn given() -> Vec<Value> {
        let mut photos = ["pho_1", "pho_2", "pho_3"].map(|id| hydrated(&photo(id)).unwrap());
        photos[0]["altText"] = "\u{202e}Front".into();
        photos[2]["status"] = "removed".into();
        photos.to_vec()
    }

    fn decided(step: Step, photo: &str, body: Value) -> Result<Value, Stop> {
        let asked = Asked::read(step, photo, &body)?;
        let (kind, payload) = asked.decide(&given())?;
        let kind = kind.strip_prefix("marketplace.listing.").unwrap();
        assert_eq!(kind, asked.status());
        Ok(payload)
    }

    fn rejected() -> Result<Value, Stop> {
        Err(Refused::Rejected.into())
    }

    #[test]
    fn a_photo_says_only_what_it_was_told_last() {
        let said = json!({ "slotId": " back ", "viewKind": "back-2", "altText": " Back\u{feff}", "capturedAt": " ", "more": 1 });
        assert_eq!(
            decided(Step::Classify, "pho_1", said),
            Ok(
                json!({ "photoId": "pho_1", "slotId": "back", "viewKind": "back-2", "altText": "Back", "capturedAt": null })
            )
        );
        let nothing = json!({ "photoId": "pho_2", "slotId": null, "viewKind": null, "altText": null, "capturedAt": null });
        for body in [
            json!({}),
            json!({ "slotId": 7, "altText": ["a"], "capturedAt": true }),
        ] {
            assert_eq!(decided(Step::Classify, "pho_2", body), Ok(nothing.clone()));
        }
        for slot in [
            "b",
            "Back",
            "2back",
            "-back",
            "ba ck",
            "back\n1",
            "b\u{e4}ck",
            &"b".repeat(65),
        ] {
            for name in ["slotId", "viewKind"] {
                let body = json!({ name: slot });
                assert_eq!(decided(Step::Classify, "pho_1", body), rejected(), "{slot}");
            }
        }
        assert!(is_token(&"b".repeat(64)));
    }

    #[test]
    fn a_text_is_judged_where_it_is_new() {
        let same = json!({ "altText": "\u{202e}Front" });
        assert!(decided(Step::Classify, "pho_1", same.clone()).is_ok());
        let Err(Stop::Told(refused)) = decided(Step::Classify, "pho_2", same) else {
            panic!("a text that hides its direction is new here");
        };
        assert_eq!(refused.status, StatusCode::BAD_REQUEST);
        assert_eq!(refused.body["error"]["code"], "text_direction_override");
        // What is wrong with its place is told first.
        let both = json!({ "altText": "\u{202e}", "slotId": "B" });
        assert_eq!(decided(Step::Classify, "pho_2", both), rejected());
    }

    /// An accepted offer keeps when a photo was taken as a date and time in UTC, so nothing else is stored.
    #[test]
    fn a_photo_is_taken_at_a_time_of_utc() {
        for at in ["2026-12-30T18:00:00Z", " 2026-12-30T18:00:00.123Z "] {
            let body = json!({ "capturedAt": at });
            let payload = decided(Step::Classify, "pho_1", body).unwrap();
            assert_eq!(payload["capturedAt"], at.trim());
        }
        for at in [
            "2026-12-30",
            "2026-12-30T18:00:00",
            "2026-12-30T18:00:00+00:00",
            "2026-02-30T18:00:00Z",
            "yesterday",
        ] {
            let body = json!({ "capturedAt": at });
            assert_eq!(decided(Step::Classify, "pho_1", body), rejected(), "{at}");
        }
        // The words are judged first.
        let both = json!({ "altText": "\u{202e}", "capturedAt": "yesterday" });
        assert!(matches!(
            decided(Step::Classify, "pho_2", both),
            Err(Stop::Told(_))
        ));
    }

    #[test]
    fn an_order_names_every_photo_that_is_shown_once() {
        for name in ["orderedPhotoIds", "ordered_photo_ids"] {
            let body = json!({ name: [" pho_2", "", ["pho_1"]] });
            assert_eq!(
                decided(Step::Reorder, "", body),
                Ok(json!({ "orderedPhotoIds": ["pho_2", "pho_1"] }))
            );
        }
        for order in [
            json!(["pho_1"]),
            json!(["pho_1", "pho_1"]),
            json!(["pho_1", "pho_2", "pho_2"]),
            json!(["pho_1", "pho_3"]),
            json!(["pho_1", "pho_2", "pho_3"]),
            json!(["pho_1", "pho_2", null]),
            json!([]),
            json!("pho_1"),
            Value::Null,
        ] {
            let body = json!({ "orderedPhotoIds": order });
            assert_eq!(decided(Step::Reorder, "", body), rejected(), "{order}");
        }
        let silent = json!({ "orderedPhotoIds": [{ "toString": 1 }] });
        assert!(matches!(
            decided(Step::Reorder, "", silent),
            Err(Stop::Failed(_))
        ));
    }

    #[test]
    fn a_photo_goes_once() {
        assert_eq!(
            decided(Step::Remove, "pho_1", Value::Null),
            Ok(json!({ "photoId": "pho_1" }))
        );
        for photo in ["pho_3", "pho_4", " pho_1", ""] {
            assert_eq!(decided(Step::Remove, photo, Value::Null), rejected());
        }
    }
}
