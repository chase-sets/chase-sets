//! An offer as its own events have it, which is never behind them: whose it is, and which policy it follows.
//! `recovery-codec.ts` and `evidence-snapshot-schema.ts` of the offers.

use crate::{Row, batches::sha256, streams};
use chase_sets_api_mounts::Failed;
use chase_sets_event_store::Pool;
use chase_sets_marketplace_managed_offer_work_runner::offer::{
    self, ACCEPTED, PAUSED, RESUMED, SUBMITTED, WITHDRAWN, fold, moment, submitted,
};
use chase_sets_marketplace_offer_policy_runner::schema::datetime;
use chase_sets_projection_runner::{Fact, js};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

/// `MAX_MARKETPLACE_RECOVERY_HISTORY_EVENTS`
pub const MOST_EVENTS: usize = 10_000;

#[derive(Clone, Debug, PartialEq)]
pub struct Offer {
    pub id: String,
    pub buyer: String,
    /// The policy it was bound to, which is for good.
    pub policy: Option<String>,
    pub version: i64,
}

/// The offers one request has read, each once. None for one there is not, and for one whose events cannot be
/// read.
#[derive(Default)]
pub struct Offers(HashMap<String, Option<Offer>>);

impl Offers {
    /// Reads those of these offers that are not read yet.
    pub async fn read(&mut self, db: &Pool, ids: &[&str]) -> Result<(), Failed> {
        let mut seen = HashSet::new();
        let ids = ids.iter().copied();
        let ids: Vec<&str> = ids
            .filter(|id| !self.0.contains_key(*id) && seen.insert(*id))
            .collect();
        for ids in ids.chunks(streams::AT_ONCE) {
            let names: Vec<String> = ids.iter().map(|id| stream(id)).collect();
            let named: Vec<&str> = names.iter().map(String::as_str).collect();
            let found = streams::several(db, &named, MOST_EVENTS).await?;
            for (id, name) in ids.iter().zip(&names) {
                let facts = found.get(name).and_then(Option::as_deref);
                self.0
                    .insert((*id).to_owned(), facts.and_then(read).flatten());
            }
        }
        Ok(())
    }

    /// Those of these offers that are this buyer's.
    pub fn of<'a>(&'a self, ids: &[&str], buyer: &str) -> Vec<&'a Offer> {
        let found = ids.iter().filter_map(|id| self.0.get(*id)?.as_ref());
        found.filter(|offer| offer.buyer == buyer).collect()
    }
}

/// The stream of an offer.
pub fn stream(id: &str) -> String {
    format!("marketplace.offer-{id}")
}

/// An offer as whoever changes it has to know it.
#[derive(Debug, PartialEq)]
pub struct Standing {
    pub offer: offer::Offer,
    /// `OfferStatus`
    pub status: &'static str,
}

/// None for a history no command writes, and in it none for an offer never submitted.
pub fn standing(facts: &[Fact]) -> Option<Option<Standing>> {
    // The runner leaves an acceptance unchecked.
    let mut accepted = facts.iter().filter(|fact| fact.kind == ACCEPTED);
    if !accepted.all(|fact| fact.payload.as_object().is_some_and(is_accepted)) {
        return None;
    }
    let told = facts
        .iter()
        .rev()
        .find_map(|fact| match fact.kind.as_str() {
            SUBMITTED | RESUMED => Some("submitted"),
            PAUSED => Some("paused"),
            WITHDRAWN => Some("withdrawn"),
            ACCEPTED => Some("accepted"),
            _ => None,
        });
    let offer = fold(facts).ok()?;
    let standing = offer.zip(told);
    Some(standing.map(|(offer, status)| Standing { offer, status }))
}

fn read(facts: &[Fact]) -> Option<Option<Offer>> {
    let standing = standing(facts)?;
    Some(standing.map(|Standing { offer, .. }| Offer {
        id: offer.id,
        buyer: offer.buyer,
        policy: offer.policy,
        version: offer.version,
    }))
}

/// An acceptance: the submission again, who sells what, and the evidence the listing had.
fn is_accepted(data: &Row) -> bool {
    let sold = ["sellerAccountId", "listingId", "inventoryItemId"];
    let amounts = ["marketplaceSalesFeeUnitAmount", "sellerNetUnitAmount"];
    let at = data.get("acceptedAt").and_then(Value::as_str);
    submitted(data).is_some()
        && sold.iter().all(|name| is_text(data.get(*name), 1_024))
        && amounts.iter().all(|name| is_amount(data.get(*name)))
        && whole(data.get("listingVersion")).is_some_and(|version| version > 0.0)
        && whole(data.get("shippingAllowancePercentageBps")).is_some_and(|share| share >= 0.0)
        && at.is_some_and(moment)
        && data.get("listingEvidenceSnapshot").is_some_and(is_evidence)
}

/// `offerEvidenceSnapshotSchema`
fn is_evidence(snapshot: &Value) -> bool {
    let named = [
        "schemaVersion",
        "policyHash",
        "snapshotHash",
        "createdAt",
        "evidence",
    ];
    let Some(told) = closed(snapshot, &named) else {
        return false;
    };
    let photos = told["evidence"].as_array();
    let kept = json!({
        "schemaVersion": 1,
        "policyHash": told["policyHash"],
        "evidence": told["evidence"],
    });
    whole(told.get("schemaVersion")) == Some(1.0)
        && is_text_or_none(&told["policyHash"])
        && is_time(&told["createdAt"])
        && photos.is_some_and(|photos| photos.len() <= 100 && photos.iter().all(is_photo))
        && told["snapshotHash"] == format!("sha256:{}", sha256(&js::identity(&kept)))
}

fn is_photo(photo: &Value) -> bool {
    let named = [
        "photoId",
        "slotId",
        "viewKind",
        "sortOrder",
        "sourceHash",
        "assetRevision",
        "capturedAt",
        "uploadedAt",
        "assets",
    ];
    let Some(photo) = closed(photo, &named) else {
        return false;
    };
    let texts = ["photoId", "sourceHash", "assetRevision"];
    let assets = photo["assets"].as_array();
    texts.iter().all(|name| is_text(photo.get(*name), LONG))
        && is_text_or_none(&photo["slotId"])
        && is_text_or_none(&photo["viewKind"])
        && whole(photo.get("sortOrder")).is_some()
        && (photo["capturedAt"].is_null() || is_time(&photo["capturedAt"]))
        && is_time(&photo["uploadedAt"])
        && assets.is_some_and(|assets| assets.len() <= 20 && assets.iter().all(is_asset))
}

fn is_asset(asset: &Value) -> bool {
    let named = [
        "role",
        "storageKey",
        "publicUrl",
        "width",
        "height",
        "density",
        "mediaType",
        "byteSize",
    ];
    let Some(asset) = closed(asset, &named) else {
        return false;
    };
    let texts = ["role", "storageKey", "publicUrl"];
    let sides = ["width", "height"];
    let is_side = |name| whole(asset.get(name)).is_some_and(|side| side > 0.0);
    texts.iter().all(|name| is_text(asset.get(*name), LONG))
        && sides.into_iter().all(is_side)
        && (asset["density"].is_null() || matches!(whole(asset.get("density")), Some(1.0 | 2.0)))
        && asset["mediaType"] == "image/webp"
        && whole(asset.get("byteSize")).is_some_and(|size| size >= 0.0)
}

/// The longest text of the evidence.
const LONG: usize = 4_096;

/// An object of these members and no other.
fn closed<'a>(value: &'a Value, named: &[&str]) -> Option<&'a Row> {
    let object = value.as_object()?;
    let is_whole = named.iter().all(|name| object.contains_key(*name));
    (is_whole && object.len() == named.len()).then_some(object)
}

/// Its length is counted in code points, as zod does.
fn is_text(value: Option<&Value>, most: usize) -> bool {
    let text = value.and_then(Value::as_str);
    text.is_some_and(|text| (1..=most).contains(&text.chars().count()))
}

fn is_text_or_none(value: &Value) -> bool {
    value.is_null() || is_text(Some(value), LONG)
}

fn is_time(value: &Value) -> bool {
    value.as_str().is_some_and(datetime)
}

/// `/^\d+\.\d{2}$/`
fn is_amount(value: Option<&Value>) -> bool {
    let amount = value.and_then(Value::as_str);
    let parts = amount.and_then(|amount| amount.split_once('.'));
    let is_number = |part: &str| !part.is_empty() && part.bytes().all(|one| one.is_ascii_digit());
    parts.is_some_and(|(whole, cents)| is_number(whole) && is_number(cents) && cents.len() == 2)
}

/// A whole number that is exact.
fn whole(value: Option<&Value>) -> Option<f64> {
    let number = value?.as_number()?.as_f64()?;
    (number.fract() == 0.0 && number.abs() <= 9_007_199_254_740_991.0).then_some(number)
}

#[cfg(test)]
pub mod tests {
    use super::*;

    pub fn fact(kind: &str, version: i64, payload: Value) -> Fact {
        Fact {
            id: format!("evt_{version}"),
            stream: "marketplace.offer-off_1".into(),
            version,
            position: version,
            kind: kind.into(),
            payload,
            recorded_at: "2026-12-01T00:00:00.000Z".into(),
            occurred_at: "2026-12-01T00:00:00.000Z".into(),
            trace_id: None,
        }
    }

    fn submission() -> Value {
        json!({
            "offerId": "off_1",
            "buyerAccountId": "acc_1",
            "priceAmount": "10.00",
            "priceCurrencyCode": "USD",
            "catalogItemId": "cat_1",
            "productId": "prd_1",
            "itemTitle": "Ray",
            "itemSubtitle": null,
            "selectedOptions": [],
            "productSummary": null,
            "quantityRequested": 1,
            "shippingDestinationSnapshot": {
                "name": "A", "line1": "1 Road", "city": "B", "state": "CA", "postalCode": "9", "country": "US",
            },
        })
    }

    fn sealed(photos: Value) -> Value {
        let mut snapshot =
            json!({ "schemaVersion": 1, "policyHash": "sha256:p", "evidence": photos });
        let hash = format!("sha256:{}", sha256(&js::identity(&snapshot)));
        snapshot["snapshotHash"] = hash.into();
        snapshot["createdAt"] = "2026-12-01T00:00:00.000Z".into();
        snapshot
    }

    fn photo() -> Value {
        json!({
            "photoId": "pho_1",
            "slotId": "front",
            "viewKind": null,
            "sortOrder": 0,
            "sourceHash": "h",
            "assetRevision": "r",
            "capturedAt": null,
            "uploadedAt": "2026-12-01T00:00:00Z",
            "assets": [{
                "role": "gallery", "storageKey": "k", "publicUrl": "u", "width": 10, "height": 20,
                "density": 2, "mediaType": "image/webp", "byteSize": 0,
            }],
        })
    }

    fn acceptance() -> Value {
        let mut data = submission();
        let sold = json!({
            "sellerAccountId": "acc_2",
            "listingId": "lst_1",
            "inventoryItemId": "itm_1",
            "listingVersion": 3,
            "acceptedAt": "2026-12-02T00:00:00+01:00",
            "marketplaceSalesFeeUnitAmount": "1.00",
            "sellerNetUnitAmount": "9.00",
            "shippingAllowancePercentageBps": 500,
            "listingEvidenceSnapshot": sealed(json!([photo()])),
        });
        let sold = sold.as_object().unwrap().clone();
        data.as_object_mut().unwrap().extend(sold);
        data
    }

    fn bound() -> Value {
        json!({ "offerId": "off_1", "buyerAccountId": "acc_1", "policyId": "bop_1" })
    }

    #[test]
    fn an_offer_is_told_by_its_events() {
        let mut facts = vec![
            fact("marketplace.offer.submitted", 1, submission()),
            fact("marketplace.offer.buyer-policy-bound", 2, bound()),
        ];
        let offer = Offer {
            id: "off_1".into(),
            buyer: "acc_1".into(),
            policy: Some("bop_1".into()),
            version: 2,
        };
        assert_eq!(read(&facts), Some(Some(offer.clone())));
        facts.push(fact(ACCEPTED, 3, acceptance()));
        assert_eq!(
            read(&facts),
            Some(Some(Offer {
                version: 3,
                ..offer
            }))
        );
        assert_eq!(read(&[]), Some(None));
        assert_eq!(read(&facts[1..2]), Some(None));
        facts.push(fact("marketplace.offer.renamed", 4, json!({})));
        assert_eq!(read(&facts), None);
    }

    #[test]
    fn an_acceptance_no_command_writes_is_not_read() {
        let good = acceptance();
        assert!(is_accepted(good.as_object().unwrap()));
        let snapshot = "/listingEvidenceSnapshot";
        let asset = "/listingEvidenceSnapshot/evidence/0/assets/0";
        for (pointer, name, value) in [
            ("", "sellerAccountId", json!("")),
            ("", "listingId", json!("a".repeat(1_025))),
            ("", "listingVersion", json!(0)),
            ("", "acceptedAt", json!("2026-12-02")),
            ("", "sellerNetUnitAmount", json!("9.0")),
            ("", "shippingAllowancePercentageBps", json!(-1)),
            ("", "itemTitle", json!("")),
            ("", "listingEvidenceSnapshot", Value::Null),
            (snapshot, "schemaVersion", json!(2)),
            (snapshot, "snapshotHash", json!("sha256:0")),
            (snapshot, "createdAt", json!("2026-12-02T00:00:00+01:00")),
            (snapshot, "note", json!("a")),
            (asset, "width", json!(11)),
        ] {
            let mut data = good.clone();
            data.pointer_mut(pointer).unwrap()[name] = value;
            assert!(!is_accepted(data.as_object().unwrap()), "{pointer} {name}");
        }
    }

    #[test]
    fn a_photo_no_command_writes_is_not_evidence() {
        assert!(is_evidence(&sealed(json!([]))));
        for (pointer, name, value) in [
            ("", "sortOrder", json!(0.5)),
            ("", "capturedAt", json!("yesterday")),
            ("", "slotId", json!("")),
            ("", "sourceHash", Value::Null),
            ("", "assets", json!({})),
            ("/assets/0", "density", json!(3)),
            ("/assets/0", "mediaType", json!("image/png")),
            ("/assets/0", "height", json!(0)),
            ("/assets/0", "byteSize", json!(-1)),
            ("/assets/0", "note", json!(1)),
        ] {
            let mut photo = photo();
            photo.pointer_mut(pointer).unwrap()[name] = value;
            assert!(!is_evidence(&sealed(json!([photo]))), "{pointer} {name}");
        }
        assert!(!is_evidence(&sealed(json!(vec![photo(); 101]))));
    }

    #[test]
    fn an_offer_of_another_buyer_is_left_out() {
        let offer = |buyer: &str| Offer {
            id: "off_1".into(),
            buyer: buyer.into(),
            policy: None,
            version: 1,
        };
        let offers = Offers(HashMap::from([
            ("off_1".into(), Some(offer("acc_1"))),
            ("off_2".into(), Some(offer("acc_2"))),
            ("off_3".into(), None),
        ]));
        let found = offers.of(&["off_3", "off_2", "off_1"], "acc_1");
        assert_eq!(found, [&offer("acc_1")]);
    }
}
