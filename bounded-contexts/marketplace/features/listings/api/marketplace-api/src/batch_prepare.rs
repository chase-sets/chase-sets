//! What a form is about to ask for, recorded before the form is sent: `prepareListingRecovery` of
//! `listing-recovery.ts`, and `prepareListingBatch` of `listing-batch.ts`.
//!
//! Only the name of the change, its listings and hashes of what is asked for are kept. A browser that loses the
//! answer to its change finds them by the reference this answers with. One that comes with a reference it kept
//! gets that back only where the form is the same and may be sent again, else it is told what became of the change.

use crate::{
    batches::{self, COMMANDS, Entry, Family, Outcome, Preparation, Reference, Says, Vector},
    changes::{Maker, is_closed, sent},
    commands::Misnamed,
    listing_changes::{kept, number},
};
use chase_sets_api_mounts::{Answer, Body, Failed, coerce};
use chase_sets_event_store::Pool;
use chase_sets_marketplace_inventory_supply_runner::listing::SELLER;
use chase_sets_marketplace_listing_command_runner::{
    Key, Price,
    attempt::{
        AVAILABILITY, AWAY, Attempt, ORDER_CAPACITY, PAUSE, PUBLISH, PURCHASE_LIMITS, QUANTITY,
        WITHDRAW,
    },
};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::collections::HashSet;

/// `MAX_LISTING_RECOVERY_TARGETS`
const MOST: usize = 500;

/// `listingRecoveryFields`
pub const FIELDS: [&str; 14] = [
    "priceAmount",
    "priceCurrencyCode",
    "quantityCap",
    "maxUnitsPerOrder",
    "maxUnitsPerDay",
    "maxUnitsPerCustomerAccount",
    "reasonCategory",
    "availableAgainOn",
    "availableAgainAt",
    "scope",
    "awayWindowStartsAt",
    "awayWindowEndsAt",
    "awayWindowReasonCategory",
    "maxOpenOrders",
];

/// `listingRecoveryPreparationSchema`: a form as it was filled in.
struct Form<'a> {
    intent: &'a str,
    key: Option<&'a str>,
    listing: Option<&'a str>,
    listings: Vec<&'a str>,
    fields: &'a Value,
    /// What its browser kept of an earlier send.
    kept: Option<Reference<'a>>,
}

impl<'a> Form<'a> {
    fn read(body: &'a Value) -> Option<Self> {
        const KNOWN: [&str; 6] = [
            "intent",
            "idempotencyKey",
            "listingId",
            "listingIds",
            "fields",
            "retained",
        ];
        if !body.is_object() || !is_closed(body, &KNOWN) {
            return None;
        }
        let is_within = |text: &&str, most| text.chars().count() <= most;
        let text_or_null = |name| match body.get(name)? {
            Value::Null => Some(None),
            text => text.as_str().map(Some),
        };
        let listings = body.get("listingIds")?.as_array()?;
        let listings = listings.iter().map(|id| {
            let id = id.as_str();
            id.filter(|id| is_within(id, 512))
        });
        let listings: Vec<_> = listings.collect::<Option<_>>()?;
        let fields = body.get("fields")?;
        let is_filled =
            is_closed(fields, &FIELDS) && fields.as_object()?.values().all(Value::is_string);
        let intent = body.get("intent")?.as_str();
        let kept = match body.get("retained") {
            None => None,
            Some(kept) => Some(Reference::given(kept)?),
        };
        (is_filled && listings.len() <= MOST).then_some(Self {
            intent: intent.filter(|intent| is_within(intent, 128))?,
            key: text_or_null("idempotencyKey")?,
            listing: text_or_null("listingId")?,
            listings,
            fields,
            kept,
        })
    }

    fn text(&self, name: &str) -> &'a str {
        self.fields[name].as_str().unwrap_or_default()
    }

    /// `canonicalSellerFormText`
    fn trimmed(&self, name: &str) -> Option<&'a str> {
        Some(js::trim(self.text(name))).filter(|text| !text.is_empty())
    }

    /// A number as it was typed, or none where nothing was.
    fn limit(&self, name: &str) -> Option<f64> {
        self.trimmed(name).map(coerce::number_of)
    }

    /// The change of one listing, or of the whole account, as the change itself hashes it.
    fn attempt(&self, family: &Family, account: &str, key: &Key, id: &str) -> Option<Attempt> {
        let scope = |mut request: Value| {
            if let scope @ ("offers" | "both") = self.text("scope") {
                request["scope"] = scope.into();
            }
            request
        };
        let (mutation, request) = match family.name {
            "listing.update-price" => {
                let price = Price {
                    listing: id.to_owned(),
                    amount: self.text("priceAmount").to_owned(),
                    currency: self.text("priceCurrencyCode").to_owned(),
                };
                return Attempt::price(account, key, &price);
            }
            "listing.publish" => (&PUBLISH, json!({ "listingId": id })),
            "listing.withdraw" => (&WITHDRAW, json!({ "listingId": id })),
            "listing.pause" => (&PAUSE, json!({ "listingId": id, "reason": SELLER })),
            "listing.update-quantity" => (
                &QUANTITY,
                json!({
                    "listingId": id,
                    "quantityCap": number(self.limit("quantityCap")),
                    "purchaseLimits": null,
                }),
            ),
            "listing.update-purchase-limits" => {
                let limits = [
                    "maxUnitsPerOrder",
                    "maxUnitsPerDay",
                    "maxUnitsPerCustomerAccount",
                ];
                let limits = kept(&limits.map(|name| self.limit(name)));
                let request = json!({ "listingId": id, "purchaseLimits": limits });
                (&PURCHASE_LIMITS, request)
            }
            "seller.availability" if self.intent == "disable-listing-availability" => (
                &AVAILABILITY,
                scope(json!({
                    "status": "unavailable",
                    "reasonCategory": self.trimmed("reasonCategory"),
                    "availableAgainOn": self.trimmed("availableAgainOn"),
                    "availableAgainAt": self.trimmed("availableAgainAt"),
                })),
            ),
            "seller.availability" => (
                &AVAILABILITY,
                json!({
                    "status": "available",
                    "reasonCategory": null,
                    "availableAgainOn": null,
                    "availableAgainAt": null,
                }),
            ),
            "seller.away" if self.intent == "schedule-away-window" => (
                &AWAY,
                scope(json!({
                    "action": "schedule",
                    "startsAt": self.trimmed("awayWindowStartsAt"),
                    "endsAt": self.trimmed("awayWindowEndsAt"),
                    "reasonCategory": self.trimmed("awayWindowReasonCategory"),
                })),
            ),
            "seller.away" => (
                &AWAY,
                json!({ "action": "cancel", "startsAt": null, "endsAt": null, "reasonCategory": null }),
            ),
            "seller.order-capacity" => {
                let is_set = self.intent == "set-order-capacity";
                let most = is_set.then(|| coerce::number_of(self.text("maxOpenOrders")));
                (&ORDER_CAPACITY, json!({ "maxOpenOrders": number(most) }))
            }
            _ => return None,
        };
        Attempt::listing(mutation, account, key, id, &request)
    }

    /// `listingRecoveryForCommand`. The inner none is a form that is not kept.
    fn planned(&self, account: &'a str) -> Result<Option<Planned>, Misnamed> {
        let command = COMMANDS.iter().find(|(intent, ..)| *intent == self.intent);
        let Some((_, family, command, is_bulk)) = command else {
            return Ok(None);
        };
        let family = Family::named(family).ok_or(Misnamed::Unnamed)?;
        let key = self.key.filter(|key| batches::is_attempt(key));
        let key = key.and_then(|key| Key::given(&format!("{key}_{command}")));
        let key = key.ok_or(Misnamed::Unnamed)?;
        let mut seen = HashSet::new();
        let ids: Vec<_> = match (is_bulk, family.target()) {
            (true, _) => {
                let ids = self.listings.iter().copied();
                ids.filter(|id| seen.insert(*id)).collect()
            }
            (false, "seller") => vec![account],
            (false, _) => vec![self.listing.unwrap_or_default()],
        };
        let entries = ids.into_iter().map(|id| {
            let is_one = (1..=512).contains(&id.len()) && batches::is_plain(id);
            let attempt = is_one.then(|| self.attempt(family, account, &key, id))??;
            let (fingerprint, request) = attempt.hashes();
            Some(Entry {
                target: id.to_owned(),
                attempt: fingerprint.to_owned(),
                request: request.to_owned(),
                outcome: Outcome::Unknown,
                version: 0,
                is_no_op: false,
            })
        });
        let entries: Option<Vec<_>> = entries.collect();
        let entries = entries.filter(|entries| !entries.is_empty());
        Ok(Some(Planned {
            entries: entries.ok_or(Misnamed::Unnamed)?,
            family,
            is_bulk: *is_bulk,
            key,
        }))
    }

    async fn prepare(&self, db: &Pool, maker: &Maker) -> Result<Value, Misnamed> {
        let account = maker.account();
        let Some(kept) = &self.kept else {
            return Ok(match self.planned(account)? {
                None => json!({ "reference": null }),
                Some(planned) => {
                    planned.record(db, maker).await?;
                    json!({ "reference": planned.reference().told() })
                }
            });
        };
        let vector = batches::recorded(db, account, kept.family.name, kept.batch).await;
        let vector = vector.ok().flatten().filter(|vector| vector.version > 0);
        let Some(vector) = vector else {
            return Ok(json!({ "recovery": batches::told(None, &[]) }));
        };
        let planned = self.planned(account).ok().flatten();
        let planned = planned.filter(|planned| planned.is_kept(kept, &vector));
        let known = json!({ "reference": kept.told() });
        // Which of many are sent again is decided as they are.
        if let Some(planned) = planned.as_ref().filter(|_| kept.is_bulk) {
            planned.record(db, maker).await?;
            return Ok(known);
        }
        let items = batches::recovered(db, account, kept, &vector).await;
        let mut recovery = match &items {
            Some(items) => batches::told(Some(kept), items),
            None => batches::told(None, &[]),
        };
        match planned {
            Some(planned) if recovery.get("reentry").is_some() => {
                planned.record(db, maker).await?;
                return Ok(known);
            }
            None if recovery["phase"] != "ambiguous" => recovery["phase"] = "failed-safe".into(),
            _ => {}
        }
        Ok(json!({ "recovery": recovery }))
    }
}

/// A change under its name, and what it asks of each of its listings.
struct Planned {
    key: Key,
    family: &'static Family,
    is_bulk: bool,
    entries: Vec<Entry>,
}

impl Planned {
    fn reference(&self) -> Reference<'_> {
        Reference {
            batch: self.key.as_str(),
            family: self.family,
            is_bulk: self.is_bulk,
        }
    }

    /// Whether it is what was recorded under the name its browser kept.
    fn is_kept(&self, kept: &Reference<'_>, vector: &Vector) -> bool {
        let is_same = |(planned, recorded): (&Entry, &Entry)| {
            planned.target == recorded.target && planned.request == recorded.request
        };
        self.reference() == *kept
            && self.entries.len() == vector.entries.len()
            && self.entries.iter().zip(&vector.entries).all(is_same)
    }

    /// Whether a batch is of these changes and of no other.
    fn is_in(&self, vector: &Vector) -> bool {
        let is_same = |entry: &Entry| {
            let recorded = vector.of(&entry.target);
            recorded.is_some_and(|recorded| {
                recorded.request == entry.request && recorded.attempt == entry.attempt
            })
        };
        vector.entries.len() == self.entries.len() && self.entries.iter().all(is_same)
    }

    async fn recorded(&self, db: &Pool, account: &str) -> Result<Vector, Misnamed> {
        let read = batches::recorded(db, account, self.family.name, self.key.as_str()).await;
        read.ok().flatten().ok_or(Misnamed::Incomplete)
    }

    /// `prepareListingBatch`. What is recorded already keeps its outcomes.
    async fn record(&self, db: &Pool, maker: &Maker) -> Result<(), Misnamed> {
        let account = maker.account();
        let prior = self.recorded(db, account).await?;
        let is_new = prior.version == 0;
        if !is_new && !self.is_in(&prior) {
            return Err(Misnamed::Incomplete);
        }
        if prior.preparation == Preparation::Recorded {
            return Ok(());
        }
        let entries = if is_new {
            &self.entries
        } else {
            &prior.entries
        };
        let (name, says) = (self.key.as_str(), Says::Prepared);
        let version = prior.version;
        let stored = batches::record(db, maker, self.family, name, version, says, entries).await;
        if stored.is_ok() {
            return Ok(());
        }
        // Another send of the form may have been first, or this one after all.
        let first = self.recorded(db, account).await?;
        let is_so = first.preparation == Preparation::Recorded && self.is_in(&first);
        is_so.then_some(()).ok_or(Misnamed::Incomplete)
    }
}

/// `POST /account/listings/batch/prepare`
pub async fn prepare(db: &Pool, maker: &Maker, body: Body) -> Result<Answer, Failed> {
    let body = match sent(body).await {
        Ok(body) => body.unwrap_or_default(),
        Err(refused) => return Ok(refused),
    };
    let Some(form) = Form::read(&body) else {
        return Ok(Misnamed::Unnamed.told());
    };
    let prepared = form.prepare(db, maker).await;
    Ok(prepared.map_or_else(Misnamed::told, Answer::ok))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::tests::{ACCOUNT, NAME};

    fn form(changed: &[(&str, Value)]) -> Value {
        let mut form = json!({
            "intent": "pause",
            "idempotencyKey": NAME,
            "listingId": "lst_1",
            "listingIds": [],
            "fields": {},
        });
        for (name, value) in changed {
            form[*name] = value.clone();
        }
        form
    }

    fn planned(body: &Value) -> Result<Option<Planned>, Misnamed> {
        let form = Form::read(body).expect("a form");
        form.planned(ACCOUNT)
    }

    /// What a form asks of its one target.
    fn asked(intent: &str, fields: Value) -> String {
        let form = form(&[("intent", intent.into()), ("fields", fields)]);
        let planned = planned(&form).unwrap().unwrap();
        planned.entries[0].request.clone()
    }

    #[test]
    fn a_form_is_whole_and_says_nothing_else() {
        let long = |length: usize| "🐉".repeat(length);
        let kept = json!({ "batchId": NAME, "mutationKind": "listing.pause", "bulk": false });
        for changed in [
            ("intent", long(128).into()),
            ("idempotencyKey", Value::Null),
            ("listingId", Value::Null),
            ("listingIds", json!([long(512), ""])),
            ("listingIds", json!(vec!["lst_1"; 500])),
            ("fields", json!({ "scope": "", "priceAmount": "x" })),
            ("retained", kept),
        ] {
            assert!(
                Form::read(&form(std::slice::from_ref(&changed))).is_some(),
                "{changed:?}"
            );
        }
        for changed in [
            ("intent", long(129).into()),
            ("intent", Value::Null),
            ("idempotencyKey", json!(7)),
            ("listingId", json!(7)),
            ("listingIds", Value::Null),
            ("listingIds", json!([7])),
            ("listingIds", json!([long(513)])),
            ("listingIds", json!(vec!["lst_1"; 501])),
            ("fields", json!([])),
            ("fields", json!({ "scope": null })),
            ("fields", json!({ "note": "x" })),
            ("retained", Value::Null),
            ("note", json!("x")),
        ] {
            assert!(
                Form::read(&form(std::slice::from_ref(&changed))).is_none(),
                "{changed:?}"
            );
        }
        for name in [
            "intent",
            "idempotencyKey",
            "listingId",
            "listingIds",
            "fields",
        ] {
            let mut form = form(&[]);
            form.as_object_mut().unwrap().remove(name);
            assert!(Form::read(&form).is_none(), "{name}");
        }
        assert!(Form::read(&json!([])).is_none());
    }

    #[test]
    fn a_form_is_kept_under_the_name_of_its_command() {
        let one = planned(&form(&[])).unwrap().unwrap();
        assert_eq!(one.key.as_str(), format!("{NAME}_pauseListing"));
        let ids = json!(["lst_2", "lst_1", "lst_2"]);
        let many = [
            ("intent", "bulk-withdraw-listings".into()),
            ("listingIds", ids),
        ];
        let many = planned(&form(&many)).unwrap().unwrap();
        let targets: Vec<_> = many
            .entries
            .iter()
            .map(|entry| entry.target.as_str())
            .collect();
        assert_eq!(targets, ["lst_2", "lst_1"]);
        assert!(many.reference().reentry().is_some());
        let seller = planned(&form(&[("intent", "cancel-away-window".into())]));
        assert_eq!(seller.unwrap().unwrap().entries[0].target, ACCOUNT);
        assert!(
            planned(&form(&[("intent", "upload".into())]))
                .unwrap()
                .is_none()
        );
        for changed in [
            ("idempotencyKey", Value::Null),
            ("idempotencyKey", "short".into()),
            ("idempotencyKey", "a".repeat(120).into()),
            ("listingId", Value::Null),
            ("listingId", "lst:1".into()),
            ("listingId", " lst_1".into()),
            ("intent", "bulk-pause-listings".into()),
        ] {
            let refused = planned(&form(std::slice::from_ref(&changed)));
            assert_eq!(refused.err(), Some(Misnamed::Unnamed), "{changed:?}");
        }
    }

    #[test]
    fn a_form_asks_for_what_its_change_does() {
        let price = |amount: &str| {
            let fields = json!({ "priceAmount": amount, "priceCurrencyCode": "USD" });
            asked("update-price", fields)
        };
        assert_eq!(price("09.50"), price("9.5"));
        assert_ne!(price("9.5"), price("9.6"));
        let cap = |cap: &str| asked("update-quantity-cap", json!({ "quantityCap": cap }));
        assert_eq!(cap(" 5 "), cap("5.0"));
        assert_eq!(cap(""), asked("update-quantity-cap", json!({})));
        // What is no number is written as none is.
        assert_eq!(cap("five"), cap(""));
        assert_ne!(cap("0"), cap(""));
        let most = |most: &str| asked("set-order-capacity", json!({ "maxOpenOrders": most }));
        assert_eq!(most(""), most("0"));
        assert_ne!(most("0"), asked("clear-order-capacity", json!({})));
        let away = |scope: &str| {
            let fields = json!({ "awayWindowStartsAt": " x ", "scope": scope });
            asked("schedule-away-window", fields)
        };
        assert_eq!(away("listings"), away(""));
        assert_ne!(away("both"), away("offers"));
        let back = asked("enable-listing-availability", json!({ "scope": "both" }));
        assert_eq!(back, asked("enable-listing-availability", json!({})));
        assert_ne!(back, asked("disable-listing-availability", json!({})));
    }

    #[test]
    fn only_the_same_form_is_what_was_kept() {
        let plan = |ids: Value| {
            let many = [
                ("intent", "bulk-pause-listings".into()),
                ("listingIds", ids),
            ];
            planned(&form(&many)).unwrap().unwrap()
        };
        let recorded = |planned: Planned| Vector {
            version: 1,
            entries: planned.entries,
            preparation: Preparation::Recorded,
        };
        let two = plan(json!(["lst_1", "lst_2"]));
        let of = |ids| recorded(plan(ids));
        let (same, turned) = (of(json!(["lst_1", "lst_2"])), of(json!(["lst_2", "lst_1"])));
        assert!(two.is_in(&same) && two.is_kept(&two.reference(), &same));
        assert!(two.is_in(&turned) && !two.is_kept(&two.reference(), &turned));
        for other in [json!(["lst_1"]), json!(["lst_1", "lst_3"])] {
            let other = of(other);
            assert!(!two.is_in(&other) && !two.is_kept(&two.reference(), &other));
        }
        let other = Reference {
            is_bulk: false,
            ..two.reference()
        };
        assert!(!two.is_kept(&other, &same));
    }
}
