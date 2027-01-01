//! What a checkout is worked out from, and what it would order: `previewCheckoutFulfillment`.

use super::{
    asked::{Asked, Line},
    fee::Quote,
    holds::{self, Hold},
    plan::{Draft, Plan, Postage, Ready, plan},
    promise::{Clocks, Shipment},
    supply::Supply,
    triage::{LIMIT_REACHED, Triage, Unavailable, triage},
};
use crate::{
    changes::Stop,
    number,
    postage::{self},
};
use chase_sets_api_mounts::rows;
use chase_sets_commercial_terms_public_fee_windows::Policy as FeePolicy;
use chase_sets_event_store::{Param, Pool, Type, column, now};
use chase_sets_ordering_offer_acceptance_runner::{
    money::Cents,
    rates::{self, Rates},
};
use chase_sets_projection_runner::{js, package_plan::Policy};
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};

/// `productionTaxQuoteProviderMissingMessage`
const NO_TAX: &str = "TAX_PROVIDER_BACKED_QUOTES_REQUIRED=true but no production tax quote provider is configured. Compose a provider-backed TaxQuoteResolver before collecting sales tax, or set the flag false only if Tax readiness confirms no jurisdiction requires collection.";
/// The databases a checkout is read from.
pub struct Sources {
    pub ordering: Pool,
    /// Whose holds a checkout has.
    pub checkout: Pool,
    /// Whose policy says what a check costs.
    pub terms: Pool,
    /// `createTaxQuoteHostPort`: whether tax must be quoted by a provider, of which there is none.
    pub needs_tax_quotes: bool,
}

/// All that a checkout is worked out from, read before any of it is.
pub struct Basis {
    pub asked: Asked,
    pub buyer: String,
    pub holds: Vec<Hold>,
    pub supply: Supply,
    pub postage: Postage,
    pub now: String,
    /// The policy of the check's fee, or why the stored one is none.
    check: Result<Value, String>,
    clocks: Clocks,
    needs_tax_quotes: bool,
}

impl Basis {
    /// Each database is asked in turn, so a request never holds two connections.
    pub async fn read(from: &Sources, asked: Asked, buyer: &str) -> Result<Self, Stop> {
        let holds = holds::read(&from.checkout, &asked, buyer).await?;
        let policy = postage::active(&from.ordering, None).await?;
        let policy = policy.and_then(|policy| policy.get("payload").cloned());
        let policy = Policy::stored(policy.as_ref()).map_err(|_| rows::unread())?;
        let document = active(&from.terms, FeePolicy::Authenticity.key()).await?;
        let check = match document {
            Some(document) => {
                let read = FeePolicy::Authenticity.decode(document);
                read.map_err(|error| error.to_string())
            }
            None => Ok(FeePolicy::Authenticity.launch()),
        };
        let rates = active(&from.ordering, rates::POLICY_KEY).await?;
        let rates = Rates::stored(rates).map_err(|_| rows::unread())?;
        let now = now();
        let mut session = from.ordering.session().await?;
        let clocks = Clocks::read(&mut session, &now).await?;
        let supply = Supply::load(&from.ordering, session, &asked, buyer, &holds).await?;
        Ok(Self {
            postage: Postage {
                option: asked.option,
                policy,
                rates,
            },
            asked,
            buyer: buyer.to_owned(),
            holds,
            supply,
            now,
            check,
            clocks,
            needs_tax_quotes: from.needs_tax_quotes,
        })
    }

    /// Works something out apart from the threads that answer requests, which a hard plan would hold.
    pub async fn work<T: Send + 'static>(
        self,
        of: impl FnOnce(&Self) -> Result<T, Stop> + Send + 'static,
    ) -> Result<(Self, T), Stop> {
        let worked = tokio::task::spawn_blocking(move || {
            let told = of(&self);
            told.map(|told| (self, told))
        });
        let failed = |_| Stop::Failed(chase_sets_api_mounts::Failed("a plan panicked".into()));
        worked.await.map_err(failed)?
    }

    /// The best plan for these lines, once the buyer may have it.
    pub fn plan(&self, ready: &[Ready<'_>]) -> Result<Plan, Stop> {
        let Self {
            supply,
            asked,
            postage,
            holds,
            ..
        } = self;
        let plan = plan(supply, ready, asked.goal, postage, holds)?;
        // `assertPlanPurchaseLimits`
        let is_over = |(listing, units): (usize, i64)| units > supply.listings[listing].allowed;
        if plan.units().into_iter().any(is_over) {
            return Err(Stop::refused(LIMIT_REACHED));
        }
        Ok(plan)
    }

    /// `applyTaxToPlan`, which adds nothing.
    pub fn taxed(&self, plan: &Plan) -> Result<(), Stop> {
        if self.needs_tax_quotes && !plan.drafts.is_empty() {
            return Err(Stop::threw(NO_TAX));
        }
        Ok(())
    }

    /// `resolveAuthenticityCheckOffer`: what a check of the one order costs. More than one has none.
    pub fn check(&self, plan: &Plan) -> Result<Option<Quote>, Stop> {
        let [draft] = &plan.drafts[..] else {
            return Ok(None);
        };
        let policy = self.check.as_ref().map_err(|told| Stop::threw(told))?;
        Quote::of(draft.quote.subtotal, policy, &self.now).map(Some)
    }

    pub fn preview(&self) -> Result<Value, Stop> {
        let Triage { ready, unavailable } = triage(&self.supply, &self.asked)?;
        if ready.is_empty() {
            return Ok(self.told(&Told {
                ready: Vec::new(),
                groups: Vec::new(),
                totals: json!({
                    "itemSubtotalAmount": "0.00",
                    "shippingAmount": "0.00",
                    "salesTaxAmount": "0.00",
                    "totalAmount": "0.00",
                    "packageCount": 0,
                }),
                changes: json!(["unavailable-lines"]),
                offer: Value::Null,
                unavailable: &unavailable,
            }));
        }
        let plan = self.plan(&ready)?;
        self.taxed(&plan)?;
        let offer = self.check(&plan)?;
        let keys = ready
            .iter()
            .enumerate()
            .map(|(at, ready)| ready.line.key(at));
        let keys: Vec<String> = keys.collect();
        let mut of_product: HashMap<&str, VecDeque<&str>> = HashMap::new();
        for (ready, key) in ready.iter().zip(&keys) {
            of_product
                .entry(ready.line.signature()?)
                .or_default()
                .push_back(key);
        }
        let is_locked = |key: &str| {
            let at = keys.iter().position(|other| other == key);
            at.is_some_and(|at| ready[at].locked.is_some())
        };
        let groups = plan.drafts.iter().map(|draft| {
            let mut key = |product: &str| of_product.get_mut(js::trim(product))?.pop_front();
            self.group(draft, &ready, &mut key, &is_locked)
        });
        let groups = groups.collect::<Result<_, _>>()?;
        let shipping = plan.drafts.iter().map(|draft| draft.quote.economics.charge);
        let checked = offer.as_ref().filter(|_| self.asked.check.is_some());
        let checked = checked.map(|offer| offer.fee).unwrap_or_default();
        let totals = json!({
            "itemSubtotalAmount": Cents::new(plan.subtotal)?,
            "shippingAmount": Cents::sum(shipping)?,
            "salesTaxAmount": Cents::default(),
            "totalAmount": Cents::new(plan.total)?.plus(checked)?,
            "packageCount": plan.drafts.len(),
        });
        let is_ready = |key: &String| unavailable.iter().all(|not| not.key != *key);
        Ok(self.told(&Told {
            ready: keys.iter().filter(|key| is_ready(key)).cloned().collect(),
            groups,
            totals,
            changes: json!([]),
            offer: offer.map_or(Value::Null, |offer| offer.told()),
            unavailable: &unavailable,
        }))
    }

    /// What one seller sends from one place.
    fn group<'a>(
        &self,
        draft: &'a Draft,
        ready: &[Ready<'a>],
        key: &mut dyn FnMut(&str) -> Option<&'a str>,
        is_locked: &dyn Fn(&str) -> bool,
    ) -> Result<Value, Stop>
    where
        Self: 'a,
    {
        let supply = &self.supply;
        let seller = &supply.places[draft.place].seller;
        let of_seller = |listing: usize| supply.listings[listing].seller == *seller;
        let named = (0..supply.listings.len()).find(|listing| of_seller(*listing));
        let quote = &draft.quote;
        let postage = &quote.package["postagePolicySnapshot"];
        let lines = draft.lines.iter().map(|sold| {
            let listing = &supply.listings[sold.listing];
            let key = key(&listing.product).unwrap_or(&listing.id);
            json!({
                "lineKey": key,
                "listingId": listing.id,
                "sellerAccountId": seller,
                "inventoryItemId": listing.item,
                "catalogItemId": listing.catalog,
                "productId": listing.product,
                "itemTitle": sold.title(supply, ready),
                "productSummary": sold.summary(supply, ready),
                "quantity": sold.units,
                "estimatedUnitPriceAmount": listing.price,
                "estimatedLineTotalAmount": sold.total,
                "priceState": if is_locked(key) { "locked" } else { "available" },
                "materialChangeReasons": [],
            })
        });
        let lines: Vec<Value> = lines.collect();
        Ok(json!({
            "sellerAccountId": seller,
            "sellerDisplayName": named.and_then(|at| supply.listings[at].seller_name.as_ref()),
            "itemSubtotalAmount": quote.subtotal,
            "shippingChargeAmount": quote.economics.charge,
            "salesTaxAmount": Cents::default(),
            "totalAmount": quote.total,
            "postageRequirements": requirements(postage),
            "deliveryEstimate": self.promise(draft)?,
            "lines": lines,
        }))
    }

    /// `fulfillmentDeliveryPromiseForDraft`
    fn promise(&self, draft: &Draft) -> Result<Value, Stop> {
        let package = &draft.quote.package;
        let policy = &package["postagePolicySnapshot"];
        let packages = package["packages"].as_array().ok_or_else(rows::unread)?;
        let levels = packages
            .iter()
            .map(|package| package["serviceLevel"].as_str());
        let mut levels: Vec<Option<&str>> = levels.collect();
        for (field, level) in [
            ("signatureRequired", "signature-required"),
            ("insuranceRequired", "insurance-required"),
        ] {
            levels.extend((policy[field] == true).then_some(Some(level)));
        }
        levels.push(policy["shippingEvidenceTier"].as_str());
        let levels = levels.into_iter().map(|level| level.map(str::to_owned));
        let shipment = Shipment {
            option: self.asked.option,
            packages: package["packageCount"].as_i64().ok_or_else(rows::unread)?,
            levels: levels.collect::<Option<_>>().ok_or_else(rows::unread)?,
            from: &self.supply.places[draft.place].origin,
            to: self.asked.address.as_ref(),
            is_checked: self.asked.check.is_some(),
        };
        Ok(shipment.promise(&self.clocks))
    }

    fn told(&self, told: &Told<'_>) -> Value {
        let not = told.unavailable.iter();
        let mut preview = json!({
            "optimizationGoal": self.asked.goal.name(),
            "readyLineKeys": told.ready,
            "unavailableLineKeys": not.map(|not| &not.key).collect::<Vec<_>>(),
            "sellerGroups": told.groups,
            "totals": told.totals,
            "unavailableLines": told.unavailable.iter().map(unsold).collect::<Vec<_>>(),
            "materialChangeReasons": told.changes,
            "authenticityCheckOffer": told.offer,
        });
        preview["revision"] = revision(&preview).into();
        preview
    }
}

/// The parts of a preview.
struct Told<'a> {
    ready: Vec<String>,
    groups: Vec<Value>,
    totals: Value,
    changes: Value,
    offer: Value,
    unavailable: &'a [Unavailable<'a>],
}

/// The value of the policy that is in force in this database.
async fn active(db: &Pool, key: &str) -> Result<Option<Value>, Stop> {
    let of: [Param<'_>; 1] = [(&key, Type::TEXT)];
    let mut session = db.session().await?;
    let documents = session.query(rates::ACTIVE_SQL, &of).await?;
    let document = documents.first().map(|document| column(document, 0));
    Ok(document.transpose()?)
}

fn unsold(not: &Unavailable<'_>) -> Value {
    let Line {
        catalog,
        product,
        title,
        summary,
        quantity,
        ..
    } = not.line;
    json!({
        "lineKey": not.key,
        "catalogItemId": catalog,
        "productId": product,
        "itemTitle": title,
        "productSummary": summary,
        "quantity": number(*quantity),
        "reason": not.reason,
    })
}

/// `postageRequirementsForDraft`
fn requirements(policy: &Value) -> Value {
    let kept = [
        "policyVersion",
        "parcelRequired",
        "parcelReasons",
        "signatureRequired",
        "signatureReasons",
        "insuranceRequired",
        "insuranceReasons",
        "insuredValueAmount",
        "shippingEvidenceTier",
    ];
    kept.iter()
        .map(|name| ((*name).to_owned(), policy[*name].clone()))
        .collect()
}

/// `previewRevision`: what a buyer agreed to, which a confirm compares with what it would order. The estimate's dates
/// and packages count, not the sentence on how they came about: that changes at the seller's midnight though the dates
/// stay.
fn revision(preview: &Value) -> String {
    let text = |value: &Value| match value {
        Value::Null => String::new(),
        Value::String(text) => text.clone(),
        value => js::stringify(value),
    };
    let joined = |values: &Value, with: &str| {
        let values = values.as_array().into_iter().flatten().map(text);
        values.collect::<Vec<_>>().join(with)
    };
    let groups = preview["sellerGroups"].as_array().into_iter().flatten();
    let groups = groups.map(|group| {
        let (postage, estimate) = (&group["postageRequirements"], &group["deliveryEstimate"]);
        let either = |field: &str, yes: &str, no: &str| {
            if postage[field] == true {
                yes.to_owned()
            } else {
                no.to_owned()
            }
        };
        let lines = group["lines"].as_array().into_iter().flatten().map(|line| {
            let line = [
                text(&line["lineKey"]),
                text(&line["listingId"]),
                text(&line["quantity"]),
                text(&line["estimatedUnitPriceAmount"]),
                text(&line["priceState"]),
                joined(&line["materialChangeReasons"], "+"),
            ];
            line.join(":")
        });
        let group = [
            text(&group["sellerAccountId"]),
            text(&group["sellerDisplayName"]),
            text(&group["totalAmount"]),
            text(&postage["policyVersion"]),
            either("parcelRequired", "parcel", "letter-eligible"),
            joined(&postage["parcelReasons"], "+"),
            either("signatureRequired", "signature", "no-signature"),
            joined(&postage["signatureReasons"], "+"),
            either("insuranceRequired", "insurance", "no-insurance"),
            joined(&postage["insuranceReasons"], "+"),
            text(&postage["insuredValueAmount"]),
            text(&postage["shippingEvidenceTier"]),
            text(&estimate["earliestDate"]),
            text(&estimate["latestDate"]),
            text(&estimate["packageCount"]),
            lines.collect::<Vec<_>>().join("|"),
        ];
        group.join("=")
    });
    let offer = match &preview["authenticityCheckOffer"] {
        Value::Null => "no-authenticity-check-offer".to_owned(),
        offer => text(&offer["quote_fingerprint"]),
    };
    let parts = [
        text(&preview["optimizationGoal"]),
        joined(&preview["readyLineKeys"], ","),
        joined(&preview["unavailableLineKeys"], ","),
        groups.collect::<Vec<_>>().join(";"),
        text(&preview["totals"]["totalAmount"]),
        offer,
    ];
    parts.join("#")
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::checkout::{promise, supply};

    /// What a buyer's body is worked out from, on a Friday morning.
    pub fn basis(asked: &Value, listings: &[Value], holds: Vec<Hold>) -> Basis {
        let mut body = json!({ "checkoutSessionId": "chk_1", "sourceType": "buy-now" });
        for (name, value) in asked.as_object().unwrap() {
            body[name] = value.clone();
        }
        let asked = Asked::read(&body, false).unwrap();
        Basis {
            postage: Postage {
                option: asked.option,
                policy: Policy::stored(Some(&postage::usual())).unwrap(),
                rates: Rates::stored(None).unwrap(),
            },
            asked,
            buyer: "acc_b".into(),
            holds,
            supply: supply::tests::supply(listings),
            now: "2026-01-02T15:00:00.000Z".into(),
            check: Ok(FeePolicy::Authenticity.launch()),
            clocks: promise::tests::clocks(2026, 1, 2, 600),
            needs_tax_quotes: false,
        }
    }

    #[test]
    fn a_preview_says_what_would_be_ordered() {
        let line = json!({ "productId": "p", "quantity": 2, "itemTitle": "Asked" });
        let gone = json!({ "listingId": "lst_9", "productId": "p", "quantity": 3 });
        let asked = json!({ "lines": [gone, line] });
        let basis = basis(&asked, &[json!({ "item_title": null })], Vec::new());
        let preview = basis.preview().unwrap();
        // The line's key has its place among the lines that can be sold.
        assert_eq!(preview["readyLineKeys"], json!(["p:0"]));
        assert_eq!(preview["unavailableLineKeys"], json!(["lst_9"]));
        assert_eq!(preview["unavailableLines"][0]["quantity"].to_string(), "3");
        let group = &preview["sellerGroups"][0];
        assert_eq!(group["sellerDisplayName"], "Shop");
        assert_eq!(group["lines"][0]["itemTitle"], "Asked");
        assert_eq!(group["lines"][0]["priceState"], "available");
        // The seller's allowance of 1.00 pays the protection of 0.20 and then the letter.
        assert_eq!(group["shippingChargeAmount"], "0.69");
        assert_eq!(preview["totals"]["totalAmount"], "20.69");
        assert_eq!(preview["authenticityCheckOffer"]["eligible"], false);
        assert_eq!(
            preview["revision"],
            "lowest-total#p:0#lst_9#acc_0=Shop=20.69=default-postage-policy-v3=letter-eligible==no-signature==no-insurance===letter-untracked=2026-01-09=2026-01-14=1=p:0:lst_0:2:10.00:available:#20.69#authenticity-check-fee-v1|ineligible|20.00|100.00|any|0.00"
        );
    }

    #[test]
    fn what_a_buyer_agreed_to_outlasts_the_seller_s_midnight_while_the_dates_stay() {
        let line = json!([{ "productId": "p", "quantity": 1 }]);
        let mut basis = basis(&json!({ "lines": line }), &[json!({})], Vec::new());
        let mut at = |day, minute| {
            basis.clocks = promise::tests::clocks(2026, 1, day, minute);
            let preview = basis.preview().unwrap();
            let estimate = preview["sellerGroups"][0]["deliveryEstimate"].clone();
            (preview["revision"].clone(), estimate)
        };
        let (sunday, monday) = (at(4, 1_439), at(5, 0));
        assert_ne!(sunday.1["basis"], monday.1["basis"]);
        assert_eq!(sunday.1["latestDate"], monday.1["latestDate"]);
        assert_eq!(sunday.0, monday.0);
        assert_ne!(at(5, 960).0, monday.0, "a day later");
    }

    #[test]
    fn a_check_is_paid_once_it_is_asked_for() {
        let line = json!([{ "lockedListingId": "lst_0", "productId": "p", "quantity": 1 }]);
        let listing = json!({ "price_amount": "100.00" });
        let total = |asked: Value| {
            let preview = basis(&asked, std::slice::from_ref(&listing), Vec::new())
                .preview()
                .unwrap();
            assert_eq!(preview["authenticityCheckOffer"]["fee_amount"], "10.00");
            assert_eq!(
                preview["sellerGroups"][0]["lines"][0]["priceState"],
                "locked"
            );
            let days = &preview["sellerGroups"][0]["deliveryEstimate"]["minimumTransitDays"];
            (
                preview["totals"]["totalAmount"]
                    .as_str()
                    .unwrap()
                    .to_owned(),
                days.as_i64(),
            )
        };
        let (plain, days) = total(json!({ "lines": line }));
        assert_eq!((plain.as_str(), days), ("100.99", Some(4)));
        let check = json!({ "selected": true, "quoteFingerprint": "any" });
        let (checked, days) = total(json!({ "lines": line, "authenticityCheckOptIn": check }));
        assert_eq!((checked.as_str(), days), ("110.99", Some(6)));
    }

    #[test]
    fn a_preview_of_nothing_says_only_why() {
        let preview = basis(&json!({}), &[], Vec::new()).preview().unwrap();
        assert_eq!(
            preview["materialChangeReasons"],
            json!(["unavailable-lines"])
        );
        assert_eq!(preview["totals"]["packageCount"], 0);
        assert_eq!(
            preview["revision"],
            "lowest-total####0.00#no-authenticity-check-offer"
        );
        let line = json!([{ "productId": "p", "quantity": 1 }]);
        let mut basis = basis(&json!({ "lines": line }), &[json!({})], Vec::new());
        basis.needs_tax_quotes = true;
        assert_eq!(basis.preview(), Err(Stop::threw(NO_TAX)));
    }
}
