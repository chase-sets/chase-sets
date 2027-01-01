//! What a seller says of a listing's photos without sending one: what a photo shows, or several at once, the
//! order they come in, and that one is shown no longer. The four routes of `route.ts`, and the commands of
//! `domain.ts` behind them.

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
use std::collections::{HashMap, HashSet};

/// `decidedAgainOnConflict`
const PASSES: usize = 5;
/// The most photos a request says something of.
const MOST: usize = 200;

/// What a route does.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Step {
    Classify,
    View,
    Reorder,
    Remove,
}

/// What its caller asks for.
#[derive(Debug, PartialEq)]
enum Asked<'a> {
    Classify { photo: &'a str, said: Said },
    View(Vec<View>),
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

/// `ListingPhotoView`: the view a photo is chosen for.
#[derive(Debug, PartialEq)]
struct View {
    photo: String,
    slot: String,
    kind: Option<String>,
}

/// `ListingPhotoViewProblem`: why a photo cannot show what was said of it.
#[derive(Clone, Copy, Debug)]
enum Unfit {
    Gone,
    Taken,
    SamePicture,
}

impl Unfit {
    fn of(self, photo: &str) -> Stop {
        let (status, code, words) = match self {
            Self::Gone => (
                StatusCode::CONFLICT,
                "listing_photo_view_gone",
                "One of these photos isn't on the listing any more, so nothing was saved. Look at the photos again.",
            ),
            Self::Taken => (
                StatusCode::BAD_REQUEST,
                "listing_photo_view_taken",
                "Another photo is chosen for the same view, so nothing was saved. Choose one photo for each view.",
            ),
            Self::SamePicture => (
                StatusCode::BAD_REQUEST,
                "listing_photo_view_same_picture",
                "This is the same picture as another photo, and one picture can't show two views. Nothing was saved. \
                 Add another photo.",
            ),
        };
        let mut answer = Answer::error(status, code, words);
        answer.body["error"]["photoId"] = photo.into();
        Stop::Told(answer)
    }
}

/// What is refused here and nowhere else, by its name in the TypeScript.
#[cfg(test)]
pub fn refusals() -> [(&'static str, Answer); 3] {
    [
        ("photo-view-gone", Unfit::Gone),
        ("photo-view-taken", Unfit::Taken),
        ("photo-view-same-picture", Unfit::SamePicture),
    ]
    .map(|(name, unfit)| match unfit.of("pho_1") {
        Stop::Told(answer) => (name, answer),
        stop => panic!("{stop:?}"),
    })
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
    let mut passes = match step {
        Step::View => PASSES,
        _ => 1,
    };
    loop {
        passes -= 1;
        match once(db, maker, &asked, id).await {
            Err(stop) if passes > 0 && stop.is_passing() => {}
            done => return done,
        }
    }
}

async fn once(db: &Pool, maker: &Maker, asked: &Asked<'_>, id: &str) -> Result<Answer, Stop> {
    let stream = format!("{STREAM}{id}");
    let facts = streams::whole(db, &stream, None).await?.facts;
    let (listing, shown) = (listing::folded(&facts, id)?, photos::folded(&facts)?);
    let listing = listing.filter(|listing| listing.account == maker.account());
    let listing = listing.ok_or(Refused::Missing)?;
    if listing.status == Status::Withdrawn {
        return Err(Refused::Rejected.into());
    }
    let events = asked.decide(&shown)?;
    let stored = if events.is_empty() {
        Vec::new()
    } else {
        let events = events.into_iter();
        let events: Vec<_> = events.map(|(kind, payload)| event(kind, payload)).collect();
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
            Step::View => Self::View(views(body)?),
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
            Self::View(_) => "photos-classified",
            Self::Reorder(_) => "photos-reordered",
            Self::Remove { .. } => "photo-removed",
        }
    }

    /// The events of it, over every photo the listing was ever given. Only a request about several may have
    /// none, where each shows that already.
    fn decide(&self, photos: &[Value]) -> Result<Vec<Event>, Stop> {
        let rejected = || Stop::from(Refused::Rejected);
        let mut shown = photos.iter().filter(|photo| photo["status"] == "active");
        let event = match self {
            Self::View(views) => return viewed(views, &shown.collect::<Vec<_>>()),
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
                (CLASSIFIED, payload)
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
        };
        Ok(vec![event])
    }
}

const CLASSIFIED: &str = "marketplace.listing.photo-classified";

/// `photoViews`: each entry says which photo and which view.
fn views(body: &Value) -> Result<Vec<View>, Stop> {
    let given = body.get("views").and_then(Value::as_array);
    let given = given.filter(|given| (1..=MOST).contains(&given.len()));
    let given = given.ok_or(Refused::Rejected)?.iter();
    let views = given.map(|entry| {
        // `parseOptionalString`
        let said = |name| {
            let said = text_of(entry, name).map(js::trim);
            said.filter(|said| !said.is_empty()).map(str::to_owned)
        };
        Some(View {
            photo: said("photoId")?,
            slot: said("slotId")?,
            kind: said("viewKind"),
        })
    });
    let views: Option<Vec<_>> = views.collect();
    Ok(views.ok_or(Refused::Rejected)?)
}

/// `changedPhotoViews`, and the events of what it leaves. The whole request holds, or nothing of it is stored.
fn viewed(views: &[View], shown: &[&Value]) -> Result<Vec<Event>, Stop> {
    let chosen = views.iter().map(|view| (&*view.photo, &*view.slot));
    let chosen: HashMap<_, _> = chosen.collect();
    if chosen.len() != views.len() {
        return Err(Refused::Rejected.into());
    }
    let mut taken = HashSet::new();
    let mut changed = Vec::new();
    for view in views {
        let photo = shown.iter().find(|photo| photo["photoId"] == *view.photo);
        let photo = photo.ok_or_else(|| Unfit::Gone.of(&view.photo))?;
        if !taken.insert(&view.slot) {
            return Err(Unfit::Taken.of(&view.photo));
        }
        let is_elsewhere = |other: &&Value| {
            let chosen = other["photoId"].as_str().and_then(|id| chosen.get(id));
            let slot = chosen.copied().or_else(|| other["slotId"].as_str());
            slot.is_some_and(|slot| slot != view.slot)
                && other["assetSet"]["sourceHash"] == photo["assetSet"]["sourceHash"]
        };
        if shown.iter().any(is_elsewhere) {
            return Err(Unfit::SamePicture.of(&view.photo));
        }
        if photo["slotId"] != *view.slot || photo["viewKind"].as_str() != view.kind.as_deref() {
            changed.push((view, photo));
        }
    }
    let events = changed.into_iter().map(|(view, photo)| {
        if ![Some(&view.slot), view.kind.as_ref()]
            .into_iter()
            .flatten()
            .all(|token| is_token(token))
        {
            return Err(Refused::Rejected.into());
        }
        let payload = json!({
            "photoId": view.photo,
            "slotId": view.slot,
            "viewKind": view.kind,
            "altText": photo["altText"],
            "capturedAt": photo["capturedAt"],
        });
        Ok((CLASSIFIED, payload))
    });
    events.collect()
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
        let [(kind, payload)] = <[Event; 1]>::try_from(asked.decide(&given())?).unwrap();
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

    /// What is stored of several, by photo and view.
    fn seen(views: Value) -> Result<Vec<Value>, Stop> {
        let asked = Asked::read(Step::View, "", &json!({ "views": views }))?;
        assert_eq!(asked.status(), "photos-classified");
        let mut photos = given();
        photos[1]["assetSet"]["sourceHash"] = "another".into();
        photos[1]["slotId"] = Value::Null;
        photos[1]["capturedAt"] = "2026-12-01T10:00:00Z".into();
        let events = asked.decide(&photos)?.into_iter();
        let events = events.map(|(kind, payload)| {
            assert_eq!(kind, CLASSIFIED);
            payload
        });
        Ok(events.collect())
    }

    #[test]
    fn several_photos_say_what_changes() {
        let both = json!([
            { "photoId": " pho_1 ", "slotId": "back", "viewKind": " " },
            { "photoId": "pho_2", "slotId": " front ", "viewKind": "front-2", "altText": "not read" },
        ]);
        // What a photo says already stays as it is, and isn't judged again.
        let first = json!({ "photoId": "pho_1", "slotId": "back", "viewKind": null, "altText": "\u{202e}Front", "capturedAt": null });
        let second = json!({ "photoId": "pho_2", "slotId": "front", "viewKind": "front-2", "altText": null, "capturedAt": "2026-12-01T10:00:00Z" });
        assert_eq!(seen(both), Ok(vec![first, second.clone()]));
        // One that shows that already is passed over.
        let one = json!([{ "photoId": "pho_2", "slotId": "front", "viewKind": "front-2" }]);
        assert_eq!(seen(one), Ok(vec![second]));
        let same =
            json!([{ "photoId": "pho_1", "slotId": "front", "viewKind": given()[0]["viewKind"] }]);
        assert_eq!(seen(same), Ok(vec![]));
    }

    #[test]
    fn several_photos_hold_together_or_not_at_all() {
        let of = |photo: &str, slot: &str| json!({ "photoId": photo, "slotId": slot });
        for views in [
            Value::Null,
            json!({}),
            json!([]),
            json!([of("pho_1", "back"), null]),
            json!([of("pho_1", " ")]),
            json!([{ "photoId": 1, "slotId": "back" }]),
            json!([of("pho_1", "back"), of("pho_1", "front")]),
            json!([of("pho_1", "Back")]),
            json!([{ "photoId": "pho_1", "slotId": "back", "viewKind": "b" }]),
            vec![of("pho_1", "back"); MOST + 1].into(),
        ] {
            assert_eq!(
                seen(views.clone()),
                Err(Refused::Rejected.into()),
                "{views}"
            );
        }
        let told = |views: Value| match seen(views) {
            Err(Stop::Told(answer)) => {
                let error = &answer.body["error"];
                let text = |name: &str| error[name].as_str().unwrap().to_owned();
                (answer.status.as_u16(), text("code"), text("photoId"))
            }
            other => panic!("{other:?}"),
        };
        let is = |status, code: &str, photo: &str| {
            (
                status,
                format!("listing_photo_view_{code}"),
                photo.to_owned(),
            )
        };
        // A removed photo is none, and what is wrong with the first is told.
        let gone = json!([of("pho_3", "B"), of("pho_1", "B")]);
        assert_eq!(told(gone), is(409, "gone", "pho_3"));
        let taken = json!([of("pho_1", "back"), of("pho_2", "back")]);
        assert_eq!(told(taken), is(400, "taken", "pho_2"));
    }

    #[test]
    fn one_picture_shows_one_view() {
        let decided = |views: Value| {
            let asked = Asked::read(Step::View, "", &json!({ "views": views })).unwrap();
            // The first two are the same picture.
            asked.decide(&given())
        };
        let apart = json!([{ "photoId": "pho_1", "slotId": "back" }]);
        let Err(Stop::Told(answer)) = decided(apart) else {
            panic!("the other shows the front with the same picture")
        };
        let error = &answer.body["error"];
        assert_eq!(error["code"], "listing_photo_view_same_picture");
        assert_eq!(error["photoId"], "pho_1");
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
