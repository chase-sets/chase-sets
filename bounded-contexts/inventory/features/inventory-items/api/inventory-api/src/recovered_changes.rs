//! What an operator finds out and decides about a card that came back to the facility:
//! `POST /recovered-items/{id}/actions` of `recovered-items/api/route.ts`, with
//! `domain/recovered-item.ts`.
//!
//! An action has no name to repeat it by. Of two made at once one is told that the other was first.

use crate::{
    distinct,
    mutations::{Adding, Making, Stop, Work, event},
    refused,
};
use chase_sets_api_mounts::{Answer, Call, Caller, Commits, Failed, coerce, instant, money};
use chase_sets_event_store::{Pool, Stored, Trace, now, read_stream};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};

/// More events than any card will ever have.
const MOST: usize = 10_000;

pub const DISPOSITIONS: [&str; 8] = [
    RETURN_TO_SELLER,
    RETURN_TO_BUYER,
    RESALE,
    "liquidation",
    "donation",
    "destruction",
    "carrier-claim",
    LOST,
];
const RETURN_TO_SELLER: &str = "return-to-original-seller";
const RETURN_TO_BUYER: &str = "return-to-buyer";
const RESALE: &str = "platform-resale";
const LOST: &str = "lost-unresolved";
pub const VALUES: [&str; 5] = [
    "resale-proceeds",
    "liquidation-proceeds",
    "carrier-claim",
    "postage-refund",
    "disposition-cost",
];
pub const OWNERS: [&str; 4] = [PLATFORM, "original-seller", "buyer", UNKNOWN];
const PLATFORM: &str = "platform";
const UNKNOWN: &str = "unknown";
pub const AUTHORITIES: [&str; 5] = [
    "terms-acceptance",
    "explicit-consent",
    "abandoned-property",
    "carrier-settlement",
    "legal-review",
];
pub const OUTCOMES: [&str; 3] = [AUTHENTIC, "not-authentic", "inconclusive"];
const AUTHENTIC: &str = "authentic";

/// Each event of a recovered item, without what they all begin with.
macro_rules! kinds {
    ($($name:ident $kind:literal;)+) => {
        $(const $name: &str = concat!("inventory.recovered-item.", $kind, ".v1");)+
        #[cfg(test)]
        pub const KINDS: &[&str] = &[$($name),+];
    };
}
kinds! {
    CREATED "created";
    IDENTIFIED "identified";
    INSPECTED "inspection-completed";
    REVIEW_REQUIRED "authenticity-review-required";
    REVIEWED "authenticity-review-completed";
    AUTHORIZED "disposition-authority-recorded";
    DECIDED "disposition-decided";
    SELLABLE "sellable";
    TRANSFERRED "transferred";
    DISPOSED "disposed";
    VALUED "value-reported";
    CORRECTED "source-corrected";
    MERGED "merged";
}

pub const NO_VALUE: &str = "Unsupported recovered value type.";
pub const NO_ACTION: &str = "Unsupported recovered item action.";
pub const NO_MONEY: &str = "Enter the amounts in dollars and cents.";

/// `POST /recovered-items/{id}/actions`
pub async fn act(dbs: [&Pool; 2], call: Call, id: &str) -> Result<Answer, Failed> {
    let caller = call.signed_in()?.clone();
    let body = match call.body.read().await {
        Ok(body) => body,
        Err(unread) => return Ok(unread),
    };
    let Some(body) = coerce::parse(&body) else {
        return Ok(refused(NO_ACTION));
    };
    done(dbs, &caller, call.trace, &call.commits, &body, id).await
}

/// Does what a body asks for, and answers what the card is then.
pub async fn done(
    dbs: [&Pool; 2],
    caller: &Caller,
    trace: Option<Trace>,
    commits: &Commits,
    body: &Value,
    id: &str,
) -> Result<Answer, Failed> {
    let Some(action) = Action::read(body, &caller.user_id) else {
        return Ok(refused(NO_ACTION));
    };
    if action.intent == Intent::Value && !VALUES.contains(&action.text("recoveryType")) {
        return Ok(refused(NO_VALUE));
    }
    let mut making = Making::new(dbs, caller, trace, None, commits, 0);
    let done = async {
        loop {
            let mut work = making.begin().await?;
            let done = make(&mut work, &action, id).await;
            if let Some(done) = making.finish(work, done).await? {
                return Ok::<_, Stop>(done);
            }
        }
    };
    match done.await {
        Ok((version, status)) => Ok(Answer::ok(json!({
            "recoveredItemId": id, "version": version, "status": status,
        }))),
        Err(stop) => stop.answer(),
    }
}

async fn make(
    work: &mut Work<'_>,
    action: &Action<'_>,
    id: &str,
) -> Result<(i64, Option<&'static str>), Stop> {
    let stream = format!("inventory.recovered-item-{id}");
    let history = read_stream(work.session(), &stream, MOST).await?;
    let mut item = Item::told(&history)?;
    let mut version = history.len() as i64;
    let events = action.decide(&item)?;
    if !events.is_empty() {
        for (kind, payload) in &events {
            item.hear(kind, payload)?;
        }
        let events = events.into_iter();
        let events: Vec<_> = events.map(|(kind, told)| event(kind, told)).collect();
        let more = events.len() as i64;
        let adding = Adding {
            stream,
            version,
            events,
        };
        work.append_all(&[adding]).await?;
        version += more;
    }
    Ok((version, item.status))
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Intent {
    Identify,
    Inspect,
    RequireReview,
    CompleteReview,
    Authorize,
    Decide,
    Value,
    Correct,
    Merge,
}

/// What an operator does with it, as the body says it.
struct Action<'a> {
    intent: Intent,
    body: &'a Value,
    by: &'a str,
    /// When it is done, where the body does not say when it was.
    now: String,
}

type Decided = (&'static str, Value);

/// `required`
fn needed<'a>(text: &'a str, message: &'static str) -> Result<&'a str, Stop> {
    assured(!text.is_empty(), message)?;
    Ok(text)
}

/// `assert`
fn assured(is_so: bool, message: &'static str) -> Result<(), Stop> {
    if is_so {
        Ok(())
    } else {
        Err(Stop::refused(message))
    }
}

fn text_of<'a>(value: &'a Value, name: &str) -> &'a str {
    let text = value.get(name).and_then(Value::as_str);
    text.map(js::trim).unwrap_or_default()
}

/// `money`
fn amount(text: &str) -> Result<String, Stop> {
    let cents = money::cents(text).filter(|_| !text.starts_with('-'));
    let cents = cents.ok_or(Stop::refused(NO_MONEY))?;
    Ok(money::amount(cents))
}

impl<'a> Action<'a> {
    fn read(body: &'a Value, by: &'a str) -> Option<Self> {
        let intent = match text_of(body, "intent") {
            "identify" => Intent::Identify,
            "inspect" => Intent::Inspect,
            "require-authenticity-review" => Intent::RequireReview,
            "complete-authenticity-review" => Intent::CompleteReview,
            "record-authority" => Intent::Authorize,
            "decide-disposition" => Intent::Decide,
            "record-value" => Intent::Value,
            "correct-source" => Intent::Correct,
            "merge" => Intent::Merge,
            _ => return None,
        };
        let now = now();
        Some(Self {
            intent,
            body,
            by,
            now,
        })
    }

    fn text(&self, name: &str) -> &'a str {
        text_of(self.body, name)
    }

    fn optional(&self, name: &str) -> Option<&'a str> {
        Some(self.text(name)).filter(|text| !text.is_empty())
    }

    fn needed(&self, name: &str, message: &'static str) -> Result<&'a str, Stop> {
        needed(self.text(name), message)
    }

    fn by(&self, message: &'static str) -> Result<&'a str, Stop> {
        needed(js::trim(self.by), message)
    }

    fn texts(&self, name: &str) -> impl Iterator<Item = &'a str> {
        let list = self.body.get(name).and_then(Value::as_array);
        list.into_iter().flatten().filter_map(Value::as_str)
    }

    /// `evidence`
    fn evidence(&self) -> Result<Vec<&'a str>, Stop> {
        let told = self.texts("evidenceReferences").map(js::trim);
        let told = distinct(told.filter(|text| !text.is_empty()));
        assured(!told.is_empty(), "Recovered item actions require evidence.")?;
        Ok(told)
    }

    /// `operatorTime`
    fn at(&self, message: &'static str) -> Result<&str, Stop> {
        let at = self.optional("occurredAt").unwrap_or(&self.now);
        assured(instant::is_iso(at), message)?;
        Ok(at)
    }

    /// `decideRecoveredItem`: what becomes of it, or the first thing that is wrong.
    fn decide(&self, item: &Item) -> Result<Vec<Decided>, Stop> {
        item.is_active()?;
        let one = match self.intent {
            Intent::Identify => self.identify(item)?,
            Intent::Inspect => self.inspect(item)?,
            Intent::RequireReview => self.require_review(item)?,
            Intent::CompleteReview => self.complete_review(item)?,
            Intent::Authorize => self.authorize()?,
            Intent::Decide => return self.dispose(item),
            Intent::Value => return self.value(item).map(|value| value.into_iter().collect()),
            Intent::Correct => self.correct(item)?,
            Intent::Merge => self.merge(item)?,
        };
        Ok(vec![one])
    }

    fn identify(&self, item: &Item) -> Result<Decided, Stop> {
        assured(
            !item.is_disposed,
            "A disposed recovered item cannot be reidentified.",
        )?;
        let options = self.body.get("selectedOptions").and_then(Value::as_array);
        let option = |option: &Value| -> Result<Value, Stop> {
            Ok(json!({
                "dimensionId": needed(
                    text_of(option, "dimensionId"),
                    "Selected option dimension is required.",
                )?,
                "optionId": needed(text_of(option, "optionId"), "Selected option is required.")?,
            }))
        };
        let told = json!({
            "catalogItemId": self.needed("catalogItemId", "Catalog item id is required.")?,
            "productId": self.needed("productId", "Product id is required.")?,
            "selectedOptions": options.into_iter().flatten().map(option).collect::<Result<Vec<_>, _>>()?,
            "identifiedByUserId": self.by("Identifying operator is required.")?,
            "evidenceReferences": self.evidence()?,
            "identifiedAt": self.at("Identification must record a timestamp.")?,
        });
        Ok((IDENTIFIED, told))
    }

    fn inspect(&self, item: &Item) -> Result<Decided, Stop> {
        assured(
            item.catalog_item.is_string(),
            "Recovered item must be identified before inspection completes.",
        )?;
        let told = json!({
            "conditionGrade": self.needed("conditionGrade", "Condition grade is required.")?,
            "inspectedByUserId": self.by("Inspecting operator is required.")?,
            "evidenceReferences": self.evidence()?,
            "inspectedAt": self.at("Inspection must record a timestamp.")?,
        });
        Ok((INSPECTED, told))
    }

    fn require_review(&self, item: &Item) -> Result<Decided, Stop> {
        assured(
            item.is_inspected,
            "Inspection must complete before authenticity policy is applied.",
        )?;
        let told = json!({
            "recoveredItemId": item.id,
            "returnShipmentId": item.shipment,
            "remedyId": item.remedy,
            "catalogItemId": item.catalog_item,
            "productId": item.product,
            "selectedOptions": item.options,
            "policyVersion": self.needed("policyVersion", "Authenticity policy version is required.")?,
            "reasonCode": self.needed("reasonCode", "Authenticity review reason is required.")?,
            "requestedByUserId": self.by("Requesting operator is required.")?,
            "evidenceReferences": self.evidence()?,
            "requestedAt": self.at("Authenticity request must record a timestamp.")?,
        });
        Ok((REVIEW_REQUIRED, told))
    }

    fn complete_review(&self, item: &Item) -> Result<Decided, Stop> {
        assured(
            item.needs_review,
            "Authenticity review was not required by policy.",
        )?;
        let outcome = self.text("outcome");
        assured(
            OUTCOMES.contains(&outcome),
            "Authenticity review outcome is unsupported.",
        )?;
        let told = json!({
            "outcome": outcome,
            "reviewReference": self.needed(
                "reviewReference",
                "Authenticity review reference is required.",
            )?,
            "reviewedByUserId": self.by("Reviewing operator is required.")?,
            "evidenceReferences": self.evidence()?,
            "reviewedAt": self.at("Authenticity review must record a timestamp.")?,
        });
        Ok((REVIEWED, told))
    }

    fn authorize(&self) -> Result<Decided, Stop> {
        let (owner, kind) = (self.text("legalOwner"), self.text("authorityKind"));
        assured(
            OWNERS.contains(&owner),
            "Disposition authority legal owner is unsupported.",
        )?;
        assured(
            AUTHORITIES.contains(&kind),
            "Disposition authority kind is unsupported.",
        )?;
        // Whatever else the list holds is left out before anybody looks at it.
        let allowed = self.texts("allowedDispositions");
        let allowed = distinct(allowed.filter(|one| DISPOSITIONS.contains(one)));
        assured(
            !allowed.is_empty(),
            "Disposition authority must allow at least one action.",
        )?;
        let told = json!({
            "legalOwner": owner,
            "authorityKind": kind,
            "allowedDispositions": allowed,
            "policyVersion": self.needed(
                "policyVersion",
                "Disposition authority policy version is required.",
            )?,
            "authorizedByUserId": self.by("Authorizing operator is required.")?,
            "evidenceReferences": self.evidence()?,
            "authorizedAt": self.at("Disposition authority must record a timestamp.")?,
        });
        Ok((AUTHORIZED, told))
    }

    /// What is to become of it, and that this is what became of it.
    fn dispose(&self, item: &Item) -> Result<Vec<Decided>, Stop> {
        assured(
            !item.is_disposed,
            "Recovered item disposition is already terminal or approved.",
        )?;
        let disposition = self.text("disposition");
        assured(
            DISPOSITIONS.contains(&disposition),
            "Unsupported recovered item disposition.",
        )?;
        let policy = self.text("policyVersion");
        let (to, place) = (
            self.optional("targetAccountId"),
            self.optional("storageLocationId"),
        );
        let evidence = self.evidence()?;
        let at = self.at("Disposition decision must record a timestamp.")?;
        let authority = &item.authority;
        if disposition != LOST {
            let allowed = authority["allowedDispositions"].as_array();
            let is_allowed = authority["legalOwner"] != UNKNOWN
                && allowed.is_some_and(|allowed| allowed.iter().any(|one| one == disposition))
                && authority["policyVersion"] == policy;
            assured(
                is_allowed,
                "Disposition requires explicit ownership and policy authority.",
            )?;
        }
        let is_return = [RETURN_TO_SELLER, RETURN_TO_BUYER].contains(&disposition);
        if disposition == RESALE {
            assured(
                authority["legalOwner"] == PLATFORM,
                "Only platform-owned recovered items can be resold.",
            )?;
            assured(
                item.catalog_item.is_string() && item.product.is_string(),
                "Resale requires identified product identity.",
            )?;
            assured(
                item.is_inspected,
                "Resale requires completed condition inspection.",
            )?;
            assured(
                place.is_some(),
                "Resale requires an Inventory custody location.",
            )?;
            assured(
                !item.needs_review || item.outcome == AUTHENTIC,
                "Authenticity review must be complete and authentic before resale.",
            )?;
        }
        if is_return {
            assured(
                to.is_some(),
                "A return disposition requires its target account.",
            )?;
        }
        let decided = json!({
            // The event keeps the name of the command that made it.
            "type": "DecideRecoveredItemDisposition",
            "disposition": disposition,
            "targetAccountId": to,
            "storageLocationId": place,
            "policyVersion": policy,
            "decidedByUserId": self.by("Deciding operator is required.")?,
            "evidenceReferences": evidence,
            "reasonCode": self.needed("reasonCode", "Disposition reason is required.")?,
            "decidedAt": at,
        });
        let became = json!({
            "recoveredItemId": item.id,
            "returnShipmentId": item.shipment,
            "remedyId": item.remedy,
            "disposition": disposition,
            "policyVersion": policy,
            "authorityKind": authority["authorityKind"],
            "evidenceReferences": evidence,
            "targetAccountId": to,
            "storageLocationId": place,
            "occurredAt": at,
        });
        let kind = match disposition {
            RESALE => SELLABLE,
            _ if is_return => TRANSFERRED,
            _ => DISPOSED,
        };
        Ok(vec![(DECIDED, decided), (kind, became)])
    }

    /// What it brought in or cost. The same again, under its own id, changes nothing.
    fn value(&self, item: &Item) -> Result<Option<Decided>, Stop> {
        assured(
            item.is_disposed,
            "Recovered value requires a recorded disposition.",
        )?;
        let (id, kind) = (self.text("recoveryId"), self.text("recoveryType"));
        let gross = amount(self.text("grossAmount"))?;
        let cost = amount(self.text("costAmount"))?;
        let currency = self.needed("currencyCode", "Recovery currency is required.")?;
        let currency = currency.to_uppercase();
        if let Some(known) = item.values.get(id) {
            let is_the_same = known["recoveryType"] == kind
                && known["grossAmount"] == gross
                && known["costAmount"] == cost
                && known["currencyCode"] == currency;
            assured(
                is_the_same,
                "Recovery id was reused with different value terms.",
            )?;
            return Ok(None);
        }
        assured(
            gross != "0.00" || cost != "0.00",
            "A recovery posting cannot be zero.",
        )?;
        self.by("Recording operator is required.")?;
        let told = json!({
            "factSchemaVersion": 1,
            "recoveredItemId": item.id,
            "returnShipmentId": item.shipment,
            "remedyId": item.remedy,
            "recoveryId": needed(id, "Recovery id is required.")?,
            "recoveryType": kind,
            "grossAmount": gross,
            "costAmount": cost,
            "currencyCode": currency,
            "policyVersion": self.needed("policyVersion", "Recovery policy version is required.")?,
            "evidenceReferences": self.evidence()?,
            "recordedAt": self.at("Recovery posting must record a timestamp.")?,
        });
        Ok(Some((VALUED, told)))
    }

    fn correct(&self, item: &Item) -> Result<Decided, Stop> {
        assured(
            !item.is_disposed,
            "A terminal disposition cannot change its intake source.",
        )?;
        let told = json!({
            "previousReturnShipmentId": item.shipment,
            "correctedReturnShipmentId": self.needed(
                "correctedReturnShipmentId",
                "Corrected return shipment is required.",
            )?,
            "reason": self.needed("reason", "Source correction reason is required.")?,
            "correctedByUserId": self.by("Correcting operator is required.")?,
            "evidenceReferences": self.evidence()?,
            "correctedAt": self.at("Source correction must record a timestamp.")?,
        });
        Ok((CORRECTED, told))
    }

    fn merge(&self, item: &Item) -> Result<Decided, Stop> {
        assured(
            !item.is_disposed,
            "A terminal disposition cannot be merged.",
        )?;
        let into = self.text("canonicalRecoveredItemId");
        assured(item.id != into, "Recovered item cannot merge into itself.")?;
        let told = json!({
            "canonicalRecoveredItemId": needed(into, "Canonical recovered item is required.")?,
            "reason": self.needed("reason", "Merge reason is required.")?,
            "mergedByUserId": self.by("Merging operator is required.")?,
            "evidenceReferences": self.evidence()?,
            "mergedAt": self.at("Merge must record a timestamp.")?,
        });
        Ok((MERGED, told))
    }
}

/// What a decision rests on: `RecoveredItemState`. Null is what is not known.
#[derive(Debug, Default)]
struct Item {
    id: Value,
    shipment: Value,
    remedy: Value,
    status: Option<&'static str>,
    catalog_item: Value,
    product: Value,
    options: Value,
    is_inspected: bool,
    needs_review: bool,
    /// Of the latest review that was needed.
    outcome: Value,
    authority: Value,
    is_disposed: bool,
    values: Map<String, Value>,
}

impl Item {
    fn told(history: &[Stored]) -> Result<Self, Failed> {
        let mut item = Self::default();
        for event in history {
            item.hear(&event.kind, &event.payload)?;
        }
        Ok(item)
    }

    fn is_active(&self) -> Result<(), Stop> {
        assured(!self.id.is_null(), "Recovered item must exist first.")?;
        assured(
            self.status != Some("merged"),
            "A merged recovered item cannot be changed.",
        )
    }

    /// `evolveRecoveredItem`
    fn hear(&mut self, kind: &str, told: &Value) -> Result<(), Failed> {
        let status = match kind {
            CREATED => {
                let is_known = told["observedItemReference"].is_string();
                *self = Self {
                    id: told["recoveredItemId"].clone(),
                    shipment: told["returnShipmentId"].clone(),
                    remedy: told["remedyId"].clone(),
                    options: json!([]),
                    ..Self::default()
                };
                if is_known && told["hasDiscrepancy"] == false {
                    "quarantined"
                } else {
                    "awaiting-identification"
                }
            }
            IDENTIFIED => {
                self.catalog_item = told["catalogItemId"].clone();
                self.product = told["productId"].clone();
                self.options = told["selectedOptions"].clone();
                "quarantined"
            }
            INSPECTED => {
                self.is_inspected = true;
                "inspection-complete"
            }
            REVIEW_REQUIRED => {
                (self.needs_review, self.outcome) = (true, Value::Null);
                "authenticity-review"
            }
            REVIEWED => {
                self.outcome = told["outcome"].clone();
                "inspection-complete"
            }
            AUTHORIZED => {
                self.authority = told.clone();
                if !self.is_inspected || self.needs_review && self.outcome.is_null() {
                    return Ok(());
                }
                "ready-for-disposition"
            }
            DECIDED => {
                self.is_disposed = true;
                return Ok(());
            }
            SELLABLE => "sellable",
            TRANSFERRED => "transferred",
            DISPOSED => "disposed",
            VALUED => {
                let id = told["recoveryId"].as_str().unwrap_or_default();
                self.values.insert(id.to_owned(), told.clone());
                return Ok(());
            }
            CORRECTED => {
                self.shipment = told["correctedReturnShipmentId"].clone();
                return Ok(());
            }
            MERGED => "merged",
            _ => {
                return Err(Failed(
                    "a stored event is not one of a recovered item".into(),
                ));
            }
        };
        self.status = Some(status);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const AT: &str = "2026-12-01T10:00:00Z";

    fn created() -> Item {
        let mut item = Item::default();
        let told = json!({
            "recoveredItemId": "rcv_1", "returnShipmentId": "rsh_1", "remedyId": "rmd_1",
            "observedItemReference": null, "hasDiscrepancy": false,
        });
        item.hear(CREATED, &told).unwrap();
        item
    }

    fn with(intent: &str, more: &Value) -> Value {
        let mut body = json!({
            "intent": intent, "evidenceReferences": [" att_1 ", "att_1", "", 5], "occurredAt": AT,
            "policyVersion": "v1", "reason": "Wrong box", "reasonCode": "high-value",
        });
        let fields = body.as_object_mut().unwrap();
        fields.extend(more.as_object().unwrap().clone());
        body
    }

    fn asked(item: &Item, intent: &str, more: &Value) -> Result<Vec<Decided>, Stop> {
        let body = with(intent, more);
        Action::read(&body, "usr_1").unwrap().decide(item)
    }

    /// Makes it so, and answers the status it has then.
    fn done(item: &mut Item, intent: &str, more: &Value) -> &'static str {
        for (kind, told) in asked(item, intent, more).unwrap() {
            item.hear(kind, &told).unwrap();
        }
        item.status.unwrap()
    }

    fn known() -> Value {
        let options = json!([{ "dimensionId": " form ", "optionId": "raw", "more": 1 }]);
        json!({ "catalogItemId": "cat_1", "productId": "prd_1", "selectedOptions": options })
    }

    fn ours() -> Value {
        json!({
            "legalOwner": "platform", "authorityKind": "terms-acceptance",
            "allowedDispositions": ["platform-resale", "platform-resale", " donation", 5, "return-to-buyer"],
        })
    }

    #[test]
    fn a_card_goes_from_the_facility_to_sale() {
        let mut item = created();
        assert_eq!(item.status, Some("awaiting-identification"));
        assert_eq!(done(&mut item, "identify", &known()), "quarantined");
        assert_eq!(
            item.options,
            json!([{ "dimensionId": "form", "optionId": "raw" }])
        );
        let grade = json!({ "conditionGrade": "near-mint" });
        assert_eq!(done(&mut item, "inspect", &grade), "inspection-complete");
        let none = json!({});
        assert_eq!(
            done(&mut item, "require-authenticity-review", &none),
            "authenticity-review"
        );
        assert_eq!(
            done(&mut item, "record-authority", &ours()),
            "authenticity-review"
        );
        let allowed = &item.authority["allowedDispositions"];
        assert_eq!(*allowed, json!(["platform-resale", "return-to-buyer"]));

        let sell = json!({ "disposition": "platform-resale", "storageLocationId": "loc_1" });
        let unsure = "Authenticity review must be complete and authentic before resale.";
        assert_eq!(
            asked(&item, "decide-disposition", &sell),
            Err(Stop::refused(unsure))
        );
        let real = json!({ "outcome": "authentic", "reviewReference": "rev_1" });
        assert_eq!(
            done(&mut item, "complete-authenticity-review", &real),
            "inspection-complete"
        );
        assert_eq!(
            done(&mut item, "record-authority", &ours()),
            "ready-for-disposition"
        );

        let made = asked(&item, "decide-disposition", &sell).unwrap();
        assert_eq!(
            made.iter().map(|(kind, _)| *kind).collect::<Vec<_>>(),
            [DECIDED, SELLABLE]
        );
        assert_eq!(made[0].1["type"], "DecideRecoveredItemDisposition");
        assert_eq!(made[0].1["evidenceReferences"], json!(["att_1"]));
        assert_eq!(made[1].1["authorityKind"], "terms-acceptance");
        assert_eq!(done(&mut item, "decide-disposition", &sell), "sellable");

        let sold = json!({
            "recoveryId": "rec_1", "recoveryType": "resale-proceeds", "grossAmount": " 12.5", "costAmount": "0",
            "currencyCode": "usd",
        });
        let made = asked(&item, "record-value", &sold).unwrap();
        assert_eq!(
            (&made[0].1["grossAmount"], &made[0].1["currencyCode"]),
            (&json!("12.50"), &json!("USD"))
        );
        assert_eq!(done(&mut item, "record-value", &sold), "sellable");
        assert_eq!(asked(&item, "record-value", &sold), Ok(vec![]));
        let mut other = sold.clone();
        other["costAmount"] = json!("0.01");
        let reused = "Recovery id was reused with different value terms.";
        assert_eq!(
            asked(&item, "record-value", &other),
            Err(Stop::refused(reused))
        );
        for bad in ["-1", "1.234", "", "10000000000.00", "1e3"] {
            other["costAmount"] = json!(bad);
            assert_eq!(
                asked(&item, "record-value", &other),
                Err(Stop::refused(NO_MONEY)),
                "{bad}"
            );
        }
    }

    #[test]
    fn a_lost_card_needs_no_authority_and_a_returned_one_its_owner() {
        let mut item = created();
        let lost = json!({ "disposition": "lost-unresolved", "policyVersion": " " });
        let made = asked(&item, "decide-disposition", &lost).unwrap();
        assert_eq!(
            (made[1].0, &made[1].1["authorityKind"]),
            (DISPOSED, &Value::Null)
        );
        let back = json!({ "disposition": "return-to-buyer" });
        let unasked = "Disposition requires explicit ownership and policy authority.";
        assert_eq!(
            asked(&item, "decide-disposition", &back),
            Err(Stop::refused(unasked))
        );
        assert_eq!(
            done(&mut item, "record-authority", &ours()),
            "awaiting-identification"
        );
        let whom = "A return disposition requires its target account.";
        assert_eq!(
            asked(&item, "decide-disposition", &back),
            Err(Stop::refused(whom))
        );
        let back = json!({ "disposition": "return-to-buyer", "targetAccountId": "acc_1" });
        assert_eq!(done(&mut item, "decide-disposition", &back), "transferred");
    }

    #[test]
    fn an_action_says_who_did_it_when_and_why() {
        let mut item = created();
        for (intent, more, message) in [
            ("identify", json!({}), "Catalog item id is required."),
            (
                "inspect",
                json!({}),
                "Recovered item must be identified before inspection completes.",
            ),
            (
                "record-value",
                json!({}),
                "Recovered value requires a recorded disposition.",
            ),
            (
                "record-authority",
                json!({}),
                "Disposition authority legal owner is unsupported.",
            ),
            (
                "merge",
                json!({ "canonicalRecoveredItemId": "rcv_1" }),
                "Recovered item cannot merge into itself.",
            ),
            ("merge", json!({}), "Canonical recovered item is required."),
            (
                "correct-source",
                json!({}),
                "Corrected return shipment is required.",
            ),
        ] {
            assert_eq!(
                asked(&item, intent, &more),
                Err(Stop::refused(message)),
                "{intent}"
            );
        }
        let mut told = known();
        for (name, value, message) in [
            (
                "evidenceReferences",
                json!([" ", 5]),
                "Recovered item actions require evidence.",
            ),
            (
                "evidenceReferences",
                json!("att_1"),
                "Recovered item actions require evidence.",
            ),
            (
                "occurredAt",
                json!("2026-02-30"),
                "Identification must record a timestamp.",
            ),
            (
                "occurredAt",
                json!("2026"),
                "Identification must record a timestamp.",
            ),
            (
                "selectedOptions",
                json!([5]),
                "Selected option dimension is required.",
            ),
        ] {
            let was = told.get(name).cloned();
            told[name] = value;
            assert_eq!(
                asked(&item, "identify", &told),
                Err(Stop::refused(message)),
                "{name}"
            );
            told.as_object_mut().unwrap().remove(name);
            if let Some(was) = was {
                told[name] = was;
            }
        }
        // Without a time it is done now.
        told["occurredAt"] = json!(5);
        assert!(asked(&item, "identify", &told).is_ok());

        let to = json!({ "correctedReturnShipmentId": "rsh_2" });
        done(&mut item, "correct-source", &to);
        assert_eq!(item.shipment, "rsh_2");
        assert_eq!(
            done(
                &mut item,
                "merge",
                &json!({ "canonicalRecoveredItemId": "rcv_2" })
            ),
            "merged"
        );
        let over = "A merged recovered item cannot be changed.";
        assert_eq!(asked(&item, "identify", &known()), Err(Stop::refused(over)));
        let nobody = "Recovered item must exist first.";
        assert_eq!(
            asked(&Item::default(), "identify", &known()),
            Err(Stop::refused(nobody))
        );
        for intent in ["", "sell", "Identify"] {
            assert!(Action::read(&json!({ "intent": intent }), "usr_1").is_none());
        }
        assert!(Action::read(&json!([]), "usr_1").is_none());
    }
}
