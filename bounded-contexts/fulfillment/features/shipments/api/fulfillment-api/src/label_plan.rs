//! The one label the orders of a package get: the planning of `domain/postage.ts` and of `postage.ts`, with
//! `package-rules.ts`. What the orders measure is planned as the worker plans an order it takes in.
//! A plan holds two addresses, so nothing prints it.

use crate::{
    packing::number,
    preferences::Preferences,
    recovery::hex,
    ship_to::{complete, normalized, printed},
};
use chase_sets_fulfillment_order_observation_runner::{Reads, distinct, products, record_by};
use chase_sets_projection_runner::{js, package_plan::Policy};
use serde_json::{Map, Value, json};
use std::collections::HashMap;

/// `channelPostageServices`
pub const SERVICES: [&str; 3] = [FIRST, GROUND, PRIORITY];
const FIRST: &str = "First";
const GROUND: &str = "GroundAdvantage";
const PRIORITY: &str = "Priority";

/// `letterValueLimitCents`
const LETTER_VALUE: i64 = 5_000;
/// `letterCardsReason`: the parcel reason a seller sets themselves.
const LETTER_CARDS: &str = "too-many-units-for-letter";
/// The carrier's own limit for a letter: `defaultPackagePlanPolicy.maxLetterWeightOunces`.
pub const LETTER_OUNCES: f64 = 3.5;
const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

/// `ChannelLabelPlan`
#[derive(Clone)]
pub struct Plan {
    pub service: &'static str,
    pub is_letter: bool,
    /// Why the package is no letter, and what it requires.
    pub parcel_reasons: Vec<String>,
    pub signature: bool,
    /// `QuoteUspsLabelRequest`, as EasyPost is asked.
    pub request: Value,
}

/// Why an order gets no label here: `excluded` of a `PlannedLabel`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Excluded {
    Package,
    ShipFrom,
    Insurance,
    Address,
    ChannelLabel,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Unplanned {
    Excluded(Excluded),
    /// What it is planned with cannot be read now.
    Unavailable,
}

impl From<Excluded> for Unplanned {
    fn from(why: Excluded) -> Self {
        Self::Excluded(why)
    }
}

pub type Planned = Result<Plan, Unplanned>;

/// `Boolean(value)` of what a snapshot holds.
pub fn is_truthy(value: &Value) -> bool {
    match value {
        Value::Null | Value::Bool(false) => false,
        Value::String(text) => !text.is_empty(),
        Value::Number(number) => number.as_f64() != Some(0.0),
        _ => true,
    }
}

/// `verifiedUsdCents`: the product value of an order in whole cents, or none where it cannot be verified.
pub fn verified_cents(record: &Value) -> Option<i64> {
    let amount = record["productAmount"].as_str()?;
    let (whole, cents) = match amount.split_once('.') {
        Some((whole, cents)) => (whole, cents),
        None => (amount, "0"),
    };
    let is_digits = |text: &str| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
    if record["currencyCode"] != "USD" || !is_digits(whole) || !is_digits(cents) || cents.len() > 2
    {
        return None;
    }
    let cents = cents.parse::<i64>().ok()? * if cents.len() == 1 { 10 } else { 1 };
    // More than that is no safe integer either.
    let whole = whole.trim_start_matches('0');
    let whole = if whole.is_empty() {
        0
    } else {
        whole.parse::<i64>().ok()?
    };
    let all = whole.checked_mul(100)?.checked_add(cents)?;
    (all <= MAX_SAFE_INTEGER).then_some(all)
}

/// `address`: a snapshot as the carrier is asked with it.
pub fn party(snapshot: &Value) -> Value {
    let mut party = Map::new();
    for (name, from, is_optional) in [
        ("name", "name", false),
        ("street1", "line1", false),
        ("street2", "line2", true),
        ("city", "city", false),
        ("state", "state", false),
        ("postalCode", "postalCode", false),
        ("country", "country", false),
        ("phone", "phone", true),
    ] {
        match snapshot.get(from) {
            Some(part) => party.insert(name.into(), part.clone()),
            None if is_optional => party.insert(name.into(), Value::Null),
            None => None,
        };
    }
    party.into()
}

/// `postageService`
fn service_of(package: &Value) -> Option<&'static str> {
    Some(match package["serviceLevel"].as_str()? {
        "letter" => FIRST,
        "standard-parcel" => GROUND,
        "expedited-parcel" | "priority-parcel" => PRIORITY,
        _ => return None,
    })
}

impl Plan {
    /// `channelLabelPlan`
    pub fn of(record: &Value) -> Result<Self, Excluded> {
        if record["label"] == "channel" {
            return Err(Excluded::ChannelLabel);
        }
        let list = |of: &Value| of.as_array().cloned().unwrap_or_default();
        let plan = &record["packagePlan"];
        let packages = list(&plan["packages"]);
        let is_one = plan["packageCount"].as_f64() == Some(1.0) && packages.len() == 1;
        if !list(&record["exceptions"]).is_empty() || !is_one || !is_truthy(&packages[0]) {
            return Err(Excluded::Package);
        }
        let package = &packages[0];
        let mut locations: Vec<&Value> = Vec::new();
        for line in record["lines"].as_array().into_iter().flatten() {
            let location = &line["storageLocationId"];
            if !locations.contains(&location) {
                locations.push(location);
            }
        }
        let origins = record["origins"].as_array().into_iter().flatten();
        let origins = origins.filter(|origin| locations.contains(&&origin["storageLocationId"]));
        let origins: Vec<&Value> = origins.map(|origin| &origin["shipFrom"]).collect();
        let from = origins.first().filter(|from| is_truthy(from));
        let from = *from.ok_or(Excluded::ShipFrom)?;
        let written = js::stringify(from);
        let is_same = |origin: &&Value| is_truthy(origin) && js::stringify(origin) == written;
        if origins.len() != locations.len() || !origins.iter().all(is_same) {
            return Err(Excluded::ShipFrom);
        }
        let policy = &plan["postagePolicySnapshot"];
        let is_insured = is_truthy(&policy["insuranceRequired"]);
        if is_insured && !is_truthy(&policy["insuredValueAmount"]) {
            return Err(Excluded::Insurance);
        }
        if !is_truthy(&record["shipTo"]) {
            return Err(Excluded::Address);
        }
        let by_value = match verified_cents(record) {
            None => Some("value-unverified"),
            Some(cents) if cents >= LETTER_VALUE => Some("declared-value-requires-parcel"),
            Some(_) => None,
        };
        let is_small = package["mailpieceClass"] == "letter";
        let is_letter = is_small && !is_truthy(&policy["parcelRequired"]) && by_value.is_none();
        let size = |name: &str| package[name].clone();
        let measured = if is_letter {
            json!({
                "mailpieceClass": "letter",
                "lengthInches": 9.5,
                "widthInches": 4.125,
                "heightInches": 0.25,
                "weightOunces": size("weightOunces"),
            })
        } else {
            json!({
                "mailpieceClass": "parcel",
                "lengthInches": size("lengthInches"),
                "widthInches": size("widthInches"),
                "heightInches": size("heightInches"),
                "weightOunces": size("weightOunces"),
            })
        };
        let service = match (is_letter, is_small) {
            (true, _) => FIRST,
            (false, true) => GROUND,
            // Nothing plans a package of any other kind.
            (false, false) => service_of(package).ok_or(Excluded::Package)?,
        };
        let mut parcel_reasons: Vec<String> = Vec::new();
        if !is_letter && record["label"] == "tracked" {
            parcel_reasons.push("channel-requires-tracking".into());
        } else if !is_letter {
            let reasons = policy["parcelReasons"].as_array().into_iter().flatten();
            for reason in reasons.filter_map(Value::as_str).chain(by_value) {
                if !parcel_reasons.iter().any(|known| known == reason) {
                    parcel_reasons.push(reason.to_owned());
                }
            }
        }
        let signature = is_truthy(&policy["signatureRequired"]);
        let insured = if is_insured {
            policy["insuredValueAmount"].clone()
        } else {
            Value::Null
        };
        Ok(Self {
            service,
            is_letter,
            parcel_reasons,
            signature,
            request: json!({
                "subjectKind": "channel-fulfillment-record",
                "subjectId": record["channelFulfillmentRecordId"],
                "serviceLevel": service,
                "deliveryConfirmation": signature.then_some("signature"),
                "insuranceAmount": insured,
                "labelSize": if is_letter { "7x3" } else { "4x6" },
                "sender": party(from),
                "recipient": party(&record["shipTo"]),
                "package": measured,
            }),
        })
    }

    /// `withoutInsurance`
    pub fn without_insurance(mut self) -> Self {
        self.request["insuranceAmount"] = Value::Null;
        self
    }

    /// `weighedPlan`
    pub fn weighing(mut self, ounces: f64, letter_ounces: f64) -> Self {
        let package = &mut self.request["package"];
        package["weightOunces"] = number(ounces);
        if self.is_letter && ounces > letter_ounces {
            for (name, least) in [
                ("lengthInches", 6.0),
                ("widthInches", 4.0),
                ("heightInches", 0.75),
            ] {
                let size = package[name].as_f64().unwrap_or_default();
                package[name] = number(size.max(least));
            }
            package["mailpieceClass"] = "parcel".into();
            self.is_letter = false;
            self.parcel_reasons = vec!["weighed-over-letter-limit".into()];
            self.request["labelSize"] = "4x6".into();
            return self.with(GROUND);
        }
        self
    }

    /// `withService`
    pub fn with(mut self, service: &'static str) -> Self {
        self.service = service;
        self.request["serviceLevel"] = service.into();
        self
    }

    /// `preferredService`
    fn preferred(self, option: &Value, preferences: Option<&Preferences>) -> Self {
        let preferences = preferences.filter(|_| option == "expedited" && !self.is_letter);
        match preferences {
            Some(preferences) => self.with(preferences.expedited),
            None => self,
        }
    }

    /// `serviceChoices`
    pub fn choices(
        &self,
        option: &Value,
        letter_ounces: f64,
        ounces: Option<f64>,
    ) -> Vec<&'static str> {
        if option == "priority" {
            return vec![self.service];
        }
        let is_by_cards = || {
            let mut reasons = self.parcel_reasons.iter();
            !self.parcel_reasons.is_empty() && reasons.all(|reason| reason == LETTER_CARDS)
        };
        let may_be_letter = !self.signature
            && !is_truthy(&self.request["insuranceAmount"])
            && ounces.unwrap_or_default() <= letter_ounces
            && (self.is_letter || is_by_cards());
        if may_be_letter {
            SERVICES.to_vec()
        } else {
            vec![GROUND, PRIORITY]
        }
    }

    pub fn inputs(&self) -> String {
        inputs(&self.request)
    }

    /// `printedSender`: the sender as a slip prints it.
    pub fn sender(&self) -> Value {
        let mut sender = self.request["sender"].clone();
        for (name, from) in [("line1", "street1"), ("line2", "street2")] {
            sender[name] = sender[from].take();
        }
        printed(&sender)
    }
}

/// `shipmentInputs`: one hash of everything a label is bought with.
pub fn inputs(request: &Value) -> String {
    let parts = [
        "sender",
        "recipient",
        "package",
        "serviceLevel",
        "deliveryConfirmation",
        "insuranceAmount",
        "labelSize",
    ];
    hex(js::stringify(&json!(parts.map(|name| &request[name]))))
}

/// `addressKey` of an order's record.
pub fn address_key(record: &Value) -> Value {
    let to = &record["shipTo"];
    if !is_truthy(to) {
        return "null".into();
    }
    let parts = [
        "name",
        "line1",
        "line2",
        "city",
        "state",
        "postalCode",
        "country",
    ];
    let parts = parts.map(|name| normalized(to[name].as_str().unwrap_or_default()));
    js::stringify(&json!(parts)).into()
}

/// `combineKey`: orders with the same one may share a package.
pub fn combine_key(tenant: &str, record: &Value, plan: &Plan) -> String {
    js::stringify(&json!([
        tenant,
        record["sellerAccountId"],
        record["connectionId"],
        record["providerKey"],
        record["shippingOption"],
        address_key(record),
        plan.request["sender"],
    ]))
}

/// `combinedOrder`: one order with every line of these, named by the first.
fn combined(records: &[&Value]) -> Option<Map<String, Value>> {
    let lead = records.first().filter(|_| records.len() > 1)?;
    let mut cents: i64 = 0;
    for record in records {
        cents = cents.checked_add(verified_cents(record)?)?;
    }
    if cents > MAX_SAFE_INTEGER {
        return None;
    }
    let lines = records
        .iter()
        .filter_map(|record| record["lines"].as_array());
    let mut order = Map::new();
    order.insert("accountId".into(), lead["sellerAccountId"].clone());
    for name in [
        "connectionId",
        "providerKey",
        "externalOrderReference",
        "status",
        "orderedAt",
        "acceptedAt",
        "shippingOption",
        "shipTo",
        "label",
        "shippingAmount",
    ] {
        if let Some(value) = lead.get(name) {
            order.insert(name.into(), value.clone());
        }
    }
    order.insert("lines".into(), lines.flatten().cloned().collect());
    let amount = format!("{}.{:02}", cents / 100, cents % 100);
    order.insert("productAmount".into(), amount.into());
    order.insert("currencyCode".into(), "USD".into());
    Some(order)
}

/// `senderKey`: one value for the sender a label was bought with, as its slip prints it.
pub fn sender_key(record: &str, sender: &Value) -> String {
    let line2 = Some(&sender["line2"]).filter(|line| is_truthy(line));
    hex(js::stringify(&json!([
        record,
        sender["name"],
        sender["line1"],
        line2,
        sender["city"],
        sender["state"],
        sender["postalCode"],
        sender["country"],
    ])))
}

/// `PackageRules`: what a package is planned with besides the policy in force.
#[derive(Clone, Copy, Default)]
pub struct Rules<'a> {
    pub preferences: Option<&'a Preferences>,
    /// Stands in for the seller's letter limit once they chose the package's service themselves.
    pub letter_cards: Option<f64>,
}

/// `letterWeightLimit`
pub fn letter_limit(policy: &Policy) -> f64 {
    policy.max_letter_weight.min(LETTER_OUNCES)
}

/// `preferredPolicy`
fn preferred(policy: &Policy, rules: Rules<'_>) -> Policy {
    let mut policy = policy.clone();
    policy.max_letter_weight = letter_limit(&policy);
    if let Some(preferences) = rules.preferences {
        policy.max_letter_units = preferences.letter_cards;
        policy.envelope_weight = preferences.envelope;
        policy.packaging_weight = preferences.parcel;
    }
    if let Some(cards) = rules.letter_cards {
        policy.max_letter_units = cards;
    }
    policy
}

/// `PostageSources`: what the packages of one request are planned with, read once for all its orders.
pub struct Sources {
    /// The postage policy in force. None where it cannot be read now.
    pub policy: Option<Policy>,
    /// Catalog's measure of each product it has. None where they cannot be read now.
    pub measures: Option<HashMap<String, Value>>,
    /// Inventory's ship-from address of each place it has. None where they cannot be read now.
    pub origins: Option<HashMap<String, Value>>,
}

impl Sources {
    /// `planWithRules`: the package of an order. None where what it needs cannot be read or is not whole.
    fn package(&self, order: &Map<String, Value>, rules: Rules<'_>) -> Option<Value> {
        let (policy, measures, origins) = (
            self.policy.as_ref()?,
            self.measures.as_ref()?,
            self.origins.as_ref()?,
        );
        let of = |found: &HashMap<String, Value>, ids: Vec<&str>| {
            let found = ids.into_iter().map(|id| (id, found.get(id)));
            let found = found.filter_map(|(id, value)| Some((id.to_owned(), Some(value?.clone()))));
            found.collect::<Vec<_>>()
        };
        let reads = Reads {
            policy: None,
            measures: of(measures, products(order).ok()?),
            origins: of(origins, distinct(order, "storageLocationId").ok()?),
        };
        record_by(order, preferred(policy, rules), &reads).ok()
    }

    /// `labelPlan`: the one label of these orders' package, or why there is none.
    pub fn plan(&self, records: &[&Value], rules: Rules<'_>) -> Planned {
        let whole = if let [single] = records {
            let recorded = Plan::of(single)?;
            if rules.preferences.is_none() && rules.letter_cards.is_none() {
                return Ok(recorded);
            }
            let mut order = single.as_object().cloned().unwrap_or_default();
            order.insert("accountId".into(), single["sellerAccountId"].clone());
            let planned = self.package(&order, rules).map(|mut planned| {
                order.remove("accountId");
                order.insert("packagePlan".into(), planned["packagePlan"].take());
                Value::Object(order)
            });
            planned.ok_or(Unplanned::Unavailable)?
        } else {
            let order = combined(records).ok_or(Excluded::Package)?;
            self.package(&order, rules).ok_or(Unplanned::Unavailable)?
        };
        let plan = Plan::of(&whole)?;
        Ok(plan.preferred(&whole["shippingOption"], rules.preferences))
    }

    /// `chosenPlan`: the package planned as `planned`, sent with the service its seller chose.
    pub fn chosen(
        &self,
        records: &[&Value],
        planned: Plan,
        service: &'static str,
        preferences: Option<&Preferences>,
    ) -> Planned {
        let is_letter = service == FIRST;
        let mut plan = if planned.is_letter == is_letter {
            planned
        } else {
            let cards = if is_letter {
                MAX_SAFE_INTEGER as f64
            } else {
                0.0
            };
            let letter_cards = Some(cards);
            self.plan(
                records,
                Rules {
                    preferences,
                    letter_cards,
                },
            )?
        };
        if plan.is_letter != is_letter {
            return Err(Excluded::Package.into());
        }
        plan.parcel_reasons.retain(|reason| reason != LETTER_CARDS);
        Ok(plan.with(service))
    }

    /// `reviewedPlan`: a confirmed package's label planned again exactly as it was reviewed.
    pub fn reviewed(
        &self,
        package: &Value,
        records: &[&Value],
        preferences: Option<&Preferences>,
        letter_ounces: f64,
    ) -> Planned {
        let rules = Rules {
            preferences,
            letter_cards: None,
        };
        let mut plan = self.plan(records, rules)?;
        if is_truthy(&package["chosen"]) {
            let service = SERVICES
                .into_iter()
                .find(|known| package["service"] == *known);
            let service = service.ok_or(Excluded::Package)?;
            plan = self.chosen(records, plan, service, preferences)?;
        }
        let ounces = package["weightOunces"].as_f64();
        Ok(match ounces.filter(|_| is_truthy(&package["weighed"])) {
            Some(ounces) => plan.weighing(ounces, letter_ounces),
            None => plan,
        })
    }

    /// `labelSender`: the address a package's label was bought to ship from, or none when that can no longer
    /// be told. `records` have the addresses of today, `recorded` those the orders arrived with.
    pub fn sender(
        &self,
        package: &Value,
        records: &[&Value],
        recorded: &[&Value],
        preferences: Option<&Preferences>,
    ) -> Option<Value> {
        let id = package["recordId"].as_str()?;
        if let Some(sender) = package["sender"]
            .as_str()
            .filter(|sender| !sender.is_empty())
        {
            let origins = records.iter().chain(recorded);
            let mut origins = origins
                .filter_map(|record| record["origins"].as_array())
                .flatten();
            return origins.find_map(|origin| {
                let from = Some(&origin["shipFrom"]).filter(|from| is_truthy(from))?;
                let from = printed(from);
                (sender_key(id, &from) == sender).then_some(from)
            });
        }
        let as_recorded = match (records, recorded.first()) {
            ([single], Some(first)) => {
                let mut single = (*single).clone();
                single["origins"] = first["origins"].clone();
                Some(single)
            }
            _ => None,
        };
        let inputs = package["inputs"]
            .as_str()
            .filter(|inputs| !inputs.is_empty());
        let as_recorded = as_recorded.as_ref().map(|record| [record]);
        // A batch confirmed before its inputs were kept bought each single order as it was recorded.
        let ways = inputs.map(|_| records).into_iter();
        for members in ways.chain(as_recorded.as_ref().map(|one| &one[..])) {
            let Ok(plan) = self.reviewed(package, members, preferences, LETTER_OUNCES) else {
                continue;
            };
            if inputs.is_none_or(|inputs| plan.inputs() == inputs) {
                return Some(plan.sender());
            }
        }
        None
    }
}

/// Whether an address has all a slip prints.
pub fn is_complete(address: Option<&Value>) -> bool {
    address.is_some_and(complete)
}
