//! A review of the labels of a seller's orders before any is bought: `preview`, `resume`, `review` and
//! `rates` of `postage.ts`. It asks the carrier for prices and buys nothing. An address is asked with and
//! never in the answer, an event, an error or a log.

use crate::{
    Row,
    batches::{BEGINS, PREFIX, batch_id, label_key},
    channel_labels::Hinders,
    label_orders::{Addressed, Order, Place},
    label_plan::{
        Excluded, LETTER_OUNCES, Plan, Rules, SERVICES, Sources, Unplanned, combine_key,
        letter_limit, sender_key, verified_cents,
    },
    label_slips::reasons,
    label_words::{Reason, named},
    packages::{read, uuid},
    pick_list::{CHOSEN, UNSENT},
    pick_queue::is_hex,
    pick_session,
    pick_sources::{request, safe, sales},
    postage::{KEPT, Package, Postage, stale},
    preferences::{self, Preferences},
    recovery::{has_gap, hex, payload, said},
    review_words::{self as words, Named},
    ship_to::{is_correctable, refused},
};
use chase_sets_api_mounts::{
    Answer, Body, Failed, coerce,
    rows::{Bind, all, unread},
};
use chase_sets_easypost::{EasyPost, Order as Parcel};
use chase_sets_event_store::{Append, Expected, NewEvent, Param, Type, append_all, now};
use chase_sets_projection_runner::js;
use futures_util::{StreamExt, stream};
use http::StatusCode;
use serde_json::{Map, Value, json};
use std::{
    collections::{HashMap, HashSet},
    time::{Duration, Instant},
};

/// What was kept of a review, each with whether the prices it has still stand: `quoteFreshMs`. Both hosts
/// write a time alike, so the later one is also the later text.
const EVENTS: &str = "\
SELECT stream_version, event_type, tenant_id, for_account_id, payload,
  COALESCE((payload->>'quotedAt') COLLATE \"C\" >= to_char(
    ($2::text::timestamptz - interval '15 minutes') AT TIME ZONE 'UTC',
    'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'
  ), false) AS is_fresh
FROM event_store_events
WHERE stream_id = $1
ORDER BY stream_version";

/// Whether a batch was confirmed, by whomever.
const CONFIRMED: &str = "\
SELECT 1 AS found
FROM event_store_events
WHERE stream_id = $1
  AND event_type = ANY($2)
LIMIT 1";

/// `reviewPrefix`
const REVIEW: &str = "fulfillment.channel-postage-review-";
const QUOTED: &str = "fulfillment.channel-postage-review.quoted";
const SELECTED: &str = "fulfillment.channel-postage-review.selection-kept";

/// `quotesPerEvent`
const QUOTES_AT_ONCE: usize = 400;
/// `quoteBudgetMs`: a few hundred packages take minutes, so a review asks in turns of this long.
const BUDGET: Duration = Duration::from_secs(20);
/// How many prices are asked for at once.
const ASKED_AT_ONCE: usize = 8;
/// `maxPostageOrders`
const MOST_ORDERS: usize = 500;
/// `maxPackageWeightOunces`
const MOST_OUNCES: f64 = 1_120.0;

const REPLACEMENT: &str = "replacement";
/// `anotherLabelReasons`
const REASONS: [&str; 2] = [REPLACEMENT, "second-box"];

/// What a seller asks to review, or confirms as they reviewed it.
#[derive(Debug, Default, PartialEq)]
pub struct Asked {
    pub records: Vec<String>,
    /// Those to ship on their own.
    separate: Vec<String>,
    /// What the seller's scale read of a package, by its first order.
    weights: HashMap<String, f64>,
    services: HashMap<String, &'static str>,
    pub attempt: Option<String>,
    /// Why it is one more label for its order.
    pub another: Option<&'static str>,
}

#[derive(Debug, PartialEq)]
enum Request {
    /// The review that was kept when the wallet could not cover it.
    Kept(String),
    Review(Asked),
}

fn is_record(id: &str) -> bool {
    id.strip_prefix("cfr_")
        .is_some_and(|digest| digest.len() == 64 && is_hex(digest))
}

/// `weighedOunces`, of a weight that is written to the tenth.
fn is_weight(ounces: f64) -> bool {
    let tenths = (ounces * 10.0 + 0.5).floor();
    ounces > 0.0
        && ounces <= MOST_OUNCES
        && (tenths - ounces * 10.0).abs() < 1e-6
        && tenths / 10.0 == ounces
}

fn service(named: &Value) -> Option<&'static str> {
    SERVICES.into_iter().find(|service| named == service)
}

fn reason(named: &Value) -> Option<&'static str> {
    REASONS.into_iter().find(|reason| named == reason)
}

impl Request {
    fn read(body: Option<&Value>) -> Option<Self> {
        let fields = body?.as_object()?;
        let attempt = || uuid(fields, "attempt").map(str::to_owned);
        if fields.len() == 1 && fields.contains_key("attempt") {
            return attempt().map(Self::Kept);
        }
        Asked::read(fields, &[]).map(Self::Review)
    }
}

/// What a selection may say of itself.
const SAID: [&str; 6] = [
    "recordIds",
    "separate",
    "weights",
    "services",
    "attempt",
    "another",
];

impl Asked {
    /// A selection that says nothing but what is known of one, and `more`.
    pub fn read(fields: &Map<String, Value>, more: &[&str]) -> Option<Self> {
        let is_known = |name: &str| SAID.contains(&name) || more.contains(&name);
        if !fields.keys().all(|name| is_known(name)) {
            return None;
        }
        let ids = |value: &Value| -> Option<Vec<String>> {
            let ids = value.as_array().filter(|ids| ids.len() <= MOST_ORDERS)?;
            let ids = ids.iter().map(|id| id.as_str().filter(|id| is_record(id)));
            ids.map(|id| id.map(str::to_owned)).collect()
        };
        let records = ids(fields.get("recordIds")?)?;
        let once: HashSet<&String> = records.iter().collect();
        if records.is_empty() || once.len() != records.len() {
            return None;
        }
        let separate = fields.get("separate").map_or(Some(Vec::new()), ids)?;
        let of = |name: &str| -> Option<Vec<(String, &Value)>> {
            let Some(given) = fields.get(name) else {
                return Some(Vec::new());
            };
            let given = given.as_object().filter(|it| it.len() <= MOST_ORDERS)?;
            let given = given.iter();
            given
                .map(|(id, value)| is_record(id).then(|| (id.clone(), value)))
                .collect()
        };
        let weights = of("weights")?.into_iter().map(|(id, value)| {
            let ounces = value.as_f64().filter(|ounces| is_weight(*ounces))?;
            Some((id, ounces))
        });
        let weights = weights.collect::<Option<_>>()?;
        let services = of("services")?.into_iter();
        let services = services.map(|(id, value)| Some((id, service(value)?)));
        let services = services.collect::<Option<_>>()?;
        let another = match fields.get("another") {
            None => None,
            // It is for the one order selected, on its own.
            Some(another) => {
                let is_one = records.len() == 1 && separate.is_empty();
                let another = another.as_object().filter(|it| it.len() == 1 && is_one)?;
                Some(reason(another.get("reason")?)?)
            }
        };
        let attempt = if fields.contains_key("attempt") {
            Some(uuid(fields, "attempt")?.to_owned())
        } else {
            None
        };
        Some(Self {
            records,
            separate,
            weights,
            services,
            attempt,
            another,
        })
    }

    /// `KeptSelection`: what a review was made of. What ships on its own, was weighed or had its service
    /// chosen names its order by its place, so that the most orders fit in one event. `separate` is what
    /// the review says of it.
    fn kept(&self, separate: &[&str]) -> Value {
        let places = || (0..).zip(&self.records);
        let place = |id: &str| places().find(|(_, record)| *record == id);
        let separate = separate.iter().filter_map(|id| place(id));
        let separate: Vec<i32> = separate.map(|(at, _)| at).collect();
        let weights = places().filter_map(|(at, id)| Some(json!([at, self.weights.get(id)?])));
        let services = places().filter_map(|(at, id)| Some(json!([at, self.services.get(id)?])));
        let mut kept = json!({
            "recordIds": self.records,
            "separate": separate,
            "weights": weights.collect::<Vec<_>>(),
            "services": services.collect::<Vec<_>>(),
        });
        if let Some(reason) = self.another {
            kept["another"] = json!({ "reason": reason });
        }
        kept
    }

    /// What was kept, to be reviewed again under its attempt.
    fn again(kept: &Value, attempt: String) -> Option<Self> {
        let list = |name: &str| Some(kept[name].as_array()?.iter());
        let records = list("recordIds")?.map(|id| id.as_str().map(str::to_owned));
        let records: Vec<String> = records.collect::<Option<_>>()?;
        let at = |place: &Value| records.get(usize::try_from(safe(place)?).ok()?).cloned();
        let weight = |pair: &Value| Some((at(&pair[0])?, pair[1].as_f64()?));
        let chosen = |pair: &Value| Some((at(&pair[0])?, service(&pair[1])?));
        let another = match &kept["another"] {
            Value::Null => None,
            another => Some(reason(&another["reason"])?),
        };
        let separate = list("separate")?.map(at).collect::<Option<_>>()?;
        let weights = list("weights")?.map(weight).collect::<Option<_>>()?;
        let services = list("services")?.map(chosen).collect::<Option<_>>()?;
        Some(Self {
            records,
            separate,
            weights,
            services,
            attempt: Some(attempt),
            another,
        })
    }
}

/// Why there is no review.
pub enum Stop {
    /// Some of the orders are not to be shipped any more, or are not the seller's.
    Stale,
    /// What a label is planned with cannot be read now.
    Unavailable,
    /// The channel has to be asked for an address, which only the TypeScript API does.
    Relayed,
    Failed(Failed),
}

impl From<Failed> for Stop {
    fn from(why: Failed) -> Self {
        Self::Failed(why)
    }
}

impl Stop {
    pub fn told(self) -> Result<Answer, Failed> {
        match self {
            Self::Stale => Ok(stale()),
            Self::Unavailable => {
                let (status, code) = (StatusCode::SERVICE_UNAVAILABLE, "sources_unavailable");
                Ok(refused(status, code, words::NO_RATES, words::TRY_AGAIN).retry_after(5))
            }
            Self::Relayed => Ok(Answer::relayed()),
            Self::Failed(why) => Err(why),
        }
    }
}

/// A review of the orders of a batch.
#[derive(Default)]
pub struct Review {
    pub told: Value,
    /// Its packages as their seller would confirm them, and how many of them the wallet pays for, from the
    /// first.
    pub frozen: Vec<Value>,
    pub covered: usize,
    /// What it was planned with.
    pub preferences: Option<Preferences>,
    /// `AnotherLabelIntent`, of one more label for an order.
    pub another: Option<Value>,
}

impl From<Value> for Review {
    fn from(told: Value) -> Self {
        Self {
            told,
            ..Self::default()
        }
    }
}

/// One more label for an order that has one: `AnotherLabelIntent`, with how many it has.
struct Another {
    reason: &'static str,
    /// Names the labels it has.
    basis: String,
    replaces: Option<String>,
    count: usize,
}

/// `standingLabelsBasis`, of names in their order.
pub fn basis(ids: &[String]) -> String {
    hex(format!("channel-postage-standing/v1\n{}", ids.join("\n")))
}

/// The orders of a review, in the order they were asked for.
struct Selection<'a> {
    asked: &'a Asked,
    orders: &'a [Order],
    /// Each as it ships now.
    records: &'a [Value],
    now: &'a Addressed,
    plans: &'a Sources,
    preferences: Option<&'a Preferences>,
    letter_ounces: f64,
    another: Option<&'a Another>,
}

/// One package, with the places of its orders in the selection.
struct Unit {
    members: Vec<usize>,
    plan: Plan,
    is_weighed: bool,
    is_chosen: bool,
    choices: Vec<&'static str>,
    /// The service it ships with where its seller chooses none.
    planned: &'static str,
    /// What is said of a service that was chosen and is not used.
    unused: Vec<String>,
}

/// The orders that may have a label, by their place, with its plan, and what is told of the others.
type Candidates = (Vec<(usize, Plan)>, Vec<Value>);

impl<'a> Selection<'a> {
    fn id(&self, at: usize) -> &'a str {
        self.orders[at].id()
    }

    fn named(&self, at: usize) -> Named<'a> {
        Named::of(&self.records[at])
    }

    fn place(&self, at: usize) -> Option<&'a Place> {
        self.now.places.get(self.id(at))
    }

    /// Whether its seller may correct its address: not while it has a label.
    fn is_open(&self, at: usize) -> bool {
        self.another.is_none() && is_correctable(&self.records[at])
    }

    fn plan(&self, members: &[usize]) -> Result<Plan, Unplanned> {
        let records: Vec<&Value> = members.iter().map(|at| &self.records[*at]).collect();
        let rules = Rules {
            preferences: self.preferences,
            letter_cards: None,
        };
        self.plans.plan(&records, rules)
    }

    /// The orders that can get a label, each planned on its own, and why the others get none. `held` are
    /// those that have a label, or one that is being bought.
    fn candidates(&self, held: &HashMap<String, bool>) -> Result<Candidates, Stop> {
        let mut candidates = Vec::new();
        let mut excluded = Vec::new();
        for (at, order) in self.orders.iter().enumerate() {
            let is_bought = held.get(order.id()).copied();
            let is_bought = if order.is_labeled {
                Some(true)
            } else {
                is_bought
            };
            let told = match is_bought {
                Some(true) => self.excluded(at, &words::LABELED),
                Some(false) => self.excluded(at, &words::BUSY),
                None => match self.plan(&[at]) {
                    // Nothing is reviewed as if its seller had no preferences.
                    Err(Unplanned::Unavailable) => return Err(Stop::Unavailable),
                    planned => match (self.unaddressed(at), planned) {
                        (Some(told), _) => told,
                        (None, Ok(plan)) => {
                            candidates.push((at, plan));
                            continue;
                        }
                        (None, Err(Unplanned::Excluded(why))) => self.excluded(at, told(why)),
                        (None, Err(Unplanned::Unavailable)) => continue,
                    },
                },
            };
            excluded.push(told);
        }
        Ok((candidates, excluded))
    }

    fn excluded(&self, at: usize, why: &Reason) -> Value {
        self.named(at).excluded(self.id(at), why, false)
    }

    /// Why an order has no address to ship to, where its channel or its seller has to do something first.
    fn unaddressed(&self, at: usize) -> Option<Value> {
        let place = self.place(at)?;
        if place.is_on_hold {
            return Some(self.excluded(at, &words::ON_HOLD));
        }
        // Neither the marketplace's address nor the corrected one is used until the seller chooses.
        let why = if place.is_changed {
            &words::ADDRESS_CHANGED
        } else if place.is_lapsed {
            &words::ADDRESS_EXPIRED
        } else {
            return None;
        };
        let (named, id) = (self.named(at), self.id(at));
        Some(match self.another {
            Some(_) => named.held(id, why),
            None => named.excluded(id, why, true),
        })
    }

    /// The packages of these orders. Those that go to the same place on the same connection share one,
    /// unless one of them is to ship on its own: then all of them do, and are added to `apart`. A group that
    /// cannot be planned as one ships separately too.
    fn units(
        &self,
        candidates: Vec<(usize, Plan)>,
        apart: &mut HashSet<&'a str>,
    ) -> Result<Vec<Unit>, Stop> {
        let mut groups: Vec<Vec<(usize, Plan)>> = Vec::new();
        let mut known: HashMap<String, usize> = HashMap::new();
        for (at, plan) in candidates {
            let record = &self.records[at];
            // The value of a package with one that is not verified could not be known.
            let key = match verified_cents(record) {
                Some(_) => combine_key(&self.orders[at].tenant, record, &plan),
                None => self.id(at).to_owned(),
            };
            let group = *known.entry(key).or_insert(groups.len());
            if group == groups.len() {
                groups.push(Vec::new());
            }
            groups[group].push((at, plan));
        }
        let mut units = Vec::new();
        for group in groups {
            let members: Vec<usize> = group.iter().map(|(at, _)| *at).collect();
            let is_split = members.iter().any(|at| apart.contains(self.id(*at)));
            if is_split {
                // Any of them reviewed again, such as those not bought, still ships on its own.
                apart.extend(members.iter().map(|at| self.id(*at)));
            }
            let is_shared = members.len() > 1 && !is_split;
            let shared = is_shared.then(|| self.plan(&members));
            match shared.and_then(Result::ok) {
                Some(plan) => units.push(self.unit(members, plan)?),
                None => {
                    for (at, plan) in group {
                        units.push(self.unit(vec![at], plan)?);
                    }
                }
            }
        }
        // A package keeps the place of its first order.
        units.sort_by_key(|unit| unit.members[0]);
        Ok(units)
    }

    /// A package as its seller weighed it, with the service they chose where it can be sent with that.
    fn unit(&self, members: Vec<usize>, planned: Plan) -> Result<Unit, Stop> {
        let lead = self.id(members[0]);
        let option = &self.records[members[0]]["shippingOption"];
        let ounces = self.asked.weights.get(lead).copied();
        let weigh = |plan: Plan| match ounces {
            Some(ounces) => plan.weighing(ounces, self.letter_ounces),
            None => plan,
        };
        let choices = planned.choices(option, self.letter_ounces, ounces);
        let usual = weigh(planned.clone()).service;
        let chosen = self.asked.services.get(lead).copied();
        let chosen = chosen.filter(|service| *service != usual && choices.contains(service));
        let (mut plan, mut is_chosen) = (planned, false);
        if let Some(service) = chosen {
            let records: Vec<&Value> = members.iter().map(|at| &self.records[*at]).collect();
            let preferences = self.preferences;
            match self
                .plans
                .chosen(&records, plan.clone(), service, preferences)
            {
                Ok(chosen) => (plan, is_chosen) = (chosen, true),
                Err(Unplanned::Unavailable) => return Err(Stop::Unavailable),
                Err(Unplanned::Excluded(_)) => {}
            }
        }
        plan = weigh(plan);
        // A box more is bought without knowing which cards are in it, so it buys no insurance.
        if self.another.is_some_and(|it| it.reason != REPLACEMENT) {
            plan = plan.without_insurance();
        }
        let unused = members.iter().filter(|at| {
            let chosen = self.asked.services.get(self.id(**at));
            chosen.is_some_and(|service| *service != plan.service)
        });
        let unused = unused.map(|at| self.named(*at).unused_service()).collect();
        Ok(Unit {
            members,
            plan,
            is_weighed: ounces.is_some(),
            is_chosen,
            choices,
            planned: usual,
            unused,
        })
    }

    /// `FrozenBatchPackage`: a package at this price, as its seller would confirm it.
    fn frozen(&self, unit: &Unit, key: &str, cents: i64, batch: &str) -> Value {
        let order = |at: &usize| {
            json!({
                "recordId": self.id(*at),
                "externalOrderReference": self.records[*at]["externalOrderReference"],
                "version": self.orders[*at].version,
            })
        };
        let (lead, plan) = (unit.members[0], &unit.plan);
        let mut frozen = json!({
            "recordId": self.id(lead),
            "externalOrderReference": self.records[lead]["externalOrderReference"],
            "tenantId": self.orders[lead].tenant,
            "version": self.orders[lead].version,
            "mailpiece": if plan.is_letter { "letter" } else { "parcel" },
            "service": plan.service,
            "amountCents": cents,
            "currency": "USD",
            "parcelReasons": plan.parcel_reasons,
            "signature": plan.signature,
            "orders": unit.members.iter().map(order).collect::<Vec<_>>(),
            "inputs": key,
            "weightOunces": plan.request["package"]["weightOunces"],
        });
        if unit.is_weighed {
            frozen["weighed"] = true.into();
        }
        if self.another.is_some() {
            // `anotherPackageId`: each further label is a package of its own.
            let id = format!("cfp_{}", label_key(batch, self.id(lead)));
            frozen["packageId"] = id.into();
        }
        if unit.is_chosen {
            frozen["chosen"] = true.into();
        }
        // Its slip names this sender, however the package would be planned later.
        let is_usual = unit.members.len() == 1 && self.preferences.is_none();
        if !is_usual || unit.is_weighed || unit.is_chosen || self.another.is_some() {
            frozen["sender"] = sender_key(self.id(lead), &plan.sender()).into();
        }
        frozen
    }

    /// `PostagePackageView` of a package in a review. Which orders ship to a corrected address, and which
    /// can be corrected, is told here only.
    fn view(&self, unit: &Unit, frozen: &Value) -> Result<Value, Failed> {
        let package = Package::read(frozen).ok_or_else(unread)?;
        let mut told = package.view(&named(&package.orders))?;
        told.insert("serviceChoices".into(), json!(unit.choices));
        told.insert("plannedService".into(), unit.planned.into());
        // What was not used is said first.
        let mut notes: Vec<Value> = unit.unused.iter().map(|note| json!(note)).collect();
        let others = told.get("notes").and_then(Value::as_array);
        notes.extend(others.into_iter().flatten().cloned());
        told.insert("notes".into(), notes.into());
        let orders = told.get_mut("orders").and_then(Value::as_array_mut);
        for (order, at) in orders.into_iter().flatten().zip(&unit.members) {
            if self.place(*at).is_some_and(|place| place.is_corrected) {
                order["addressCorrected"] = true.into();
            }
            if self.is_open(*at) {
                order["canCorrectAddress"] = true.into();
            }
        }
        Ok(told.into())
    }
}

fn told(why: Excluded) -> &'static Reason {
    match why {
        Excluded::Package => &words::PACKAGE,
        Excluded::ShipFrom => &words::SHIP_FROM,
        Excluded::Insurance => &words::INSURANCE,
        Excluded::Address => &words::ADDRESS,
        Excluded::ChannelLabel => &words::CHANNEL_LABEL,
    }
}

/// `postageDigest`: one value for exactly what a seller reviewed.
fn digest(
    funding: &str,
    packages: &[Value],
    covered: Option<&[&Value]>,
    preferences: Option<&Preferences>,
    another: Option<&Another>,
) -> String {
    let mut sorted: Vec<&Value> = packages.iter().collect();
    sorted.sort_by(|left, right| left["recordId"].as_str().cmp(&right["recordId"].as_str()));
    let packages = sorted.into_iter().map(|package| {
        let orders = package["orders"].as_array().into_iter().flatten();
        let orders = orders.map(|order| json!([order["recordId"], order["version"]]));
        json!([
            package["recordId"],
            package["version"],
            package["service"],
            package["amountCents"],
            package["currency"],
            orders.collect::<Vec<_>>(),
            package["inputs"],
        ])
    });
    let mut of = vec![json!(funding), packages.collect()];
    of.extend(covered.map(|covered| json!(covered)));
    of.extend(preferences.map(|preferences| preferences.told()));
    of.extend(
        another
            .map(|another| json!({ "another": [another.reason, another.basis, another.replaces] })),
    );
    hex(js::stringify(&of.into()))
}

/// What every review says, before its packages.
fn preview(attempt: &str, digest: String, asked: &Asked, funding: Value) -> Value {
    json!({
        "attempt": attempt,
        "digest": digest,
        "recordIds": asked.records,
        "packages": [],
        "excluded": [],
        "packageCount": 0,
        "totalCents": 0,
        "currency": "USD",
        "byService": [],
        "funding": funding,
        "canBuy": false,
        "combinedPackageCount": 0,
        "combinedOrderCount": 0,
        "separate": [],
    })
}

fn cents(package: &Value) -> i64 {
    package["amountCents"].as_i64().unwrap_or_default()
}

/// The packages of each service, in the order they first come, with what they cost.
fn by_service(packages: &[Value]) -> Vec<Value> {
    let mut lines: Vec<(&Value, i64, i64)> = Vec::new();
    for package in packages {
        match lines.iter_mut().find(|line| *line.0 == package["service"]) {
            Some(line) => (line.1, line.2) = (line.1 + 1, line.2 + cents(package)),
            None => lines.push((&package["service"], 1, cents(package))),
        }
    }
    let lines = lines.into_iter();
    lines
        .map(|(service, count, cents)| {
            json!({ "service": service, "count": count, "totalCents": cents })
        })
        .collect()
}

/// How many of these packages this much money pays for, from the first to the first it does not cover, and
/// what they cost.
fn covered(packages: &[Value], spendable: i64) -> (usize, i64) {
    let mut paid = (0, 0);
    for package in packages {
        if cents(package) > spendable - paid.1 {
            break;
        }
        paid = (paid.0 + 1, paid.1 + cents(package));
    }
    paid
}

/// The account at the carrier whose prices a review tells.
pub struct Carrier<'a> {
    pub easypost: &'a EasyPost,
    /// Labels that cost money are sold here. Asking for a price creates a shipment, so otherwise a real
    /// account is not asked.
    pub is_live: bool,
}

impl Carrier<'_> {
    /// What this label costs, in cents. None where the carrier gives no price for it.
    async fn price(&self, key: String, request: &Value) -> (String, Option<i64>) {
        let price = match Parcel::quoted(request) {
            Some(parcel) => self.easypost.quote(&parcel).await.ok(),
            None => None,
        };
        let price = price.filter(|(cents, currency)| currency == "USD" && *cents >= 0);
        (key, price.map(|(cents, _)| cents))
    }
}

/// The prices these events have for what is wanted. One the carrier did not give is none.
fn prices(events: &[&Row], wanted: &[(&str, &Value)]) -> HashMap<String, Option<i64>> {
    let mut known = HashMap::new();
    for event in events {
        let is_quoted = said(event, "event_type") == Ok(QUOTED);
        if !is_quoted || event.get("is_fresh") != Some(&Value::Bool(true)) {
            continue;
        }
        let quotes = payload(event)["quotes"].as_array();
        for quote in quotes.into_iter().flatten() {
            let key = quote["key"].as_str();
            let key = key.filter(|key| wanted.iter().any(|(of, _)| of == key));
            let price = match quote.get("amountCents") {
                Some(Value::Null) => Some(None),
                amount => {
                    let cents = amount.and_then(safe).filter(|cents| *cents >= 0);
                    cents.map(Some)
                }
            };
            if let Some((key, price)) = key.zip(price) {
                known.insert(key.to_owned(), price);
            }
        }
    }
    known
}

impl Postage<'_> {
    /// `readReadyChannelRecords`
    pub async fn ready_orders(&self, records: &[&str]) -> Result<Vec<Order>, Failed> {
        let seller = self.seller();
        let binds = [Bind::Text(seller), Bind::Texts(records)];
        let chosen = all(self.db, CHOSEN, &binds).await?;
        let chosen: Vec<&Row> = chosen.iter().collect();
        let mut orders = self.orders(0, &chosen, &UNSENT).await?;
        let lines = orders.iter().flat_map(|order| {
            let lines = order.lines().iter();
            lines.map(|line| request(&order.record, line))
        });
        let sold = sales(&self.sources.channels, seller, lines.collect()).await?;
        let mut sold = sold.into_iter();
        orders.retain(|order| {
            let lines = order.lines().len();
            sold.by_ref().take(lines).filter(Option::is_some).count() == lines
        });
        Ok(orders)
    }

    /// What is made of the events of a review that are this seller's.
    async fn kept<T>(
        &self,
        batch: &str,
        make: impl FnOnce(&[&Row]) -> Result<T, Failed>,
    ) -> Result<T, Failed> {
        let (stream, at) = (format!("{REVIEW}{batch}"), now());
        let of: [Param<'_>; 2] = [(&stream, Type::TEXT), (&at, Type::TEXT)];
        let context = self.labels.context;
        let is_own = |event: &&Row| {
            said(event, "for_account_id") == Ok(context.for_account_id.as_str())
                && said(event, "tenant_id") == Ok(context.tenant_id.as_str())
        };
        let made = read(self.db, EVENTS, &of, |events| {
            if has_gap(&events) {
                return Err(unread());
            }
            let own: Vec<&Row> = events.iter().filter(is_own).collect();
            make(&own)
        });
        made.await
    }

    async fn keep(&self, batch: &str, events: &[NewEvent]) -> Result<(), Failed> {
        let append = Append {
            stream: &format!("{REVIEW}{batch}"),
            expected: Expected::Any,
            context: self.labels.context,
            events,
        };
        let mut session = self.db.session().await?;
        append_all(&mut session, &[append]).await?;
        Ok(())
    }

    /// `keptSelection`: the one that was kept last, or none.
    async fn selected(&self, batch: &str) -> Result<Option<Value>, Failed> {
        let last = self.kept(batch, |events| {
            let mut events = events.iter().rev();
            let last = events.find(|event| said(event, "event_type") == Ok(SELECTED));
            Ok(last.map(|event| payload(event).clone()))
        });
        last.await
    }

    /// `rates`: the price of each label by what it is bought with, or none where the carrier gave none. One
    /// that is missing was not asked for yet. A price that was asked for is kept, so that a later request
    /// and the confirmation do not ask again: where that fails there is no review.
    async fn rates(
        &self,
        carrier: &Carrier<'_>,
        batch: &str,
        wanted: &[(&str, &Value)],
    ) -> Result<HashMap<String, Option<i64>>, Failed> {
        let mut known = self
            .kept(batch, |events| Ok(prices(events, wanted)))
            .await?;
        // Two packages may be bought with exactly the same.
        let mut seen: HashSet<&str> = HashSet::new();
        let mut missing: Vec<(String, &Value)> = Vec::new();
        for (key, request) in wanted {
            if !known.contains_key(*key) && seen.insert(*key) {
                missing.push(((*key).to_owned(), *request));
            }
        }
        if missing.is_empty() {
            return Ok(known);
        }
        // A price is as old as the moment its request began.
        let (at, began) = (now(), Instant::now());
        let mut asked = Vec::with_capacity(missing.len());
        for (key, request) in missing {
            asked.push(async move {
                if began.elapsed() > BUDGET {
                    return None;
                }
                Some(carrier.price(key, request).await)
            });
        }
        let got = stream::iter(asked).buffer_unordered(ASKED_AT_ONCE);
        let got: Vec<Option<(String, Option<i64>)>> = got.collect().await;
        let got: Vec<(String, Option<i64>)> = got.into_iter().flatten().collect();
        let events = got.chunks(QUOTES_AT_ONCE).map(|got| {
            let quotes = got.iter();
            let quotes = quotes.map(|(key, cents)| json!({ "key": key, "amountCents": cents }));
            NewEvent {
                kind: QUOTED,
                payload: json!({ "quotedAt": at, "quotes": quotes.collect::<Vec<_>>() }),
                metadata: Value::Null,
            }
        });
        let events: Vec<NewEvent> = events.collect();
        if !events.is_empty() {
            self.keep(batch, &events).await?;
        }
        known.extend(got);
        Ok(known)
    }

    /// One more label for an order, and why it cannot have it where it cannot.
    async fn another(
        &self,
        order: &Order,
        reason: &'static str,
    ) -> Result<(Another, Option<&'static Reason>), Failed> {
        let labels = self.labels.standing(order.id(), None).await?;
        let count = labels.ids.len();
        let is_replacement = reason == REPLACEMENT;
        let why = if order.is_labeled || order.is_dispatched {
            Some(&words::SHIPPED)
        } else if !reasons(&order.record["providerKey"]).contains(&reason) {
            Some(&words::EBAY_BOX)
        } else {
            match labels.hinders {
                Some(Hinders::None) => Some(&words::NO_LABEL),
                Some(Hinders::Busy) => Some(&words::UNFINISHED),
                Some(Hinders::Shared) => Some(&words::SHARED),
                Some(Hinders::Voiding) => Some(&words::VOIDING),
                None => (is_replacement && count > 1).then_some(&words::SEVERAL),
            }
        };
        let another = Another {
            reason,
            basis: basis(&labels.ids),
            replaces: labels.ids.into_iter().next().filter(|_| is_replacement),
            count,
        };
        Ok((another, why))
    }

    /// `review`: these orders as one batch under this attempt. Until every package has a price it says how
    /// many do, and offers nothing to buy.
    pub async fn review(
        &self,
        carrier: &Carrier<'_>,
        asked: &Asked,
        attempt: &str,
    ) -> Result<Review, Stop> {
        let ids: Vec<&str> = asked.records.iter().map(String::as_str).collect();
        let mut orders = self.ready_orders(&ids).await?;
        if orders.len() != ids.len() {
            return Err(Stop::Stale);
        }
        let places: HashMap<&str, usize> = ids.iter().copied().zip(0..).collect();
        orders.sort_by_key(|order| places.get(order.id()).copied());
        let now = self.addressed(&orders).await.map_err(|error| {
            tracing::warn!(%error, "Where the orders of a review ship could not be read.");
            Stop::Unavailable
        })?;
        let now = now.ok_or(Stop::Relayed)?;
        if now.origins.is_none() {
            return Err(Stop::Unavailable);
        }
        let plans = self.plans(&orders, &now).await;
        // Only a weight the seller entered is held to the limit here: a planned one was when it was planned.
        let letter_ounces = if asked.weights.is_empty() {
            LETTER_OUNCES
        } else {
            letter_limit(plans.policy.as_ref().ok_or(Stop::Unavailable)?)
        };
        let saved = preferences::saved(self.db, self.seller()).await?;
        let preferences = saved.map(|(preferences, _)| preferences);
        let records = orders.iter().map(|order| {
            let address = now.places.get(order.id()).map(|place| &place.address);
            now.order(order, address.cloned().unwrap_or_default())
        });
        let records: Vec<Value> = records.collect();
        let long = records.iter().map(|record| record.to_string().len());
        self.keeps(2 * KEPT * long.sum::<usize>()).await?;

        let is_real = self.labels.mode == "production";
        let kind = if is_real { "wallet" } else { "test" };
        let mut another = None;
        if let Some(reason) = asked.another {
            let (label, why) = self.another(&orders[0], reason).await?;
            if let Some(why) = why {
                // The digest of one that is not offered says why.
                let of = format!("another-{}", why.name);
                let digest = digest(&of, &[], None, None, None);
                let mut told = preview(attempt, digest, asked, json!({ "kind": kind }));
                told["blocker"] = Named::of(&orders[0].record).no_other(why);
                told["another"] = label.told(Vec::new());
                return Ok(told.into());
            }
            another = Some(label);
        }
        // Another label is bought beside the one that the usual review refuses the order for.
        let held = if another.is_some() {
            HashMap::new()
        } else {
            self.labels.holding(&ids).await?
        };
        let selection = Selection {
            asked,
            orders: &orders,
            records: &records,
            now: &now,
            plans: &plans,
            preferences: preferences.as_ref(),
            letter_ounces,
            another: another.as_ref(),
        };
        let (candidates, mut excluded) = selection.candidates(&held)?;
        let mut apart: HashSet<&str> = asked.separate.iter().map(String::as_str).collect();
        let units = selection.units(candidates, &mut apart)?;
        let separate: Vec<&str> = ids
            .iter()
            .copied()
            .filter(|id| apart.contains(id))
            .collect();

        let spendable = self.labels.spendable().await?;
        let is_refused = is_real && !carrier.is_live;
        let keys: Vec<String> = units.iter().map(|unit| unit.plan.inputs()).collect();
        let batch = batch_id(self.seller(), attempt);
        let known = if is_refused {
            HashMap::new()
        } else {
            let wanted = keys.iter().zip(&units);
            let wanted = wanted.map(|(key, unit)| (key.as_str(), &unit.plan.request));
            let wanted: Vec<(&str, &Value)> = wanted.collect();
            self.rates(carrier, &batch, &wanted).await?
        };
        let quoted = keys.iter().filter(|key| known.contains_key(*key)).count();
        if !is_refused && quoted < units.len() {
            let digest = digest("quoting", &[], None, None, None);
            let mut told = preview(attempt, digest, asked, json!({ "kind": kind }));
            told["excluded"] = excluded.into();
            told["separate"] = json!(separate);
            told["quoting"] = json!({ "quotedCount": quoted, "packageCount": units.len() });
            if let Some(another) = &another {
                told["another"] = another.told(Vec::new());
            }
            if let Some(preferences) = preferences {
                told["preferences"] = preferences.told();
            }
            return Ok(told.into());
        }

        let (mut frozen, mut packages) = (Vec::new(), Vec::new());
        for (unit, key) in units.iter().zip(&keys).filter(|_| !is_refused) {
            let Some(cents) = known.get(key).copied().flatten() else {
                excluded.extend(unit.members.iter().map(|at| {
                    let (named, id) = (selection.named(*at), selection.id(*at));
                    named.excluded(id, &words::RATE, selection.is_open(*at))
                }));
                continue;
            };
            let package = selection.frozen(unit, key, cents, &batch);
            packages.push(selection.view(unit, &package)?);
            frozen.push(package);
        }
        let total: i64 = frozen.iter().map(cents).sum();
        let mut funding = json!({ "kind": kind });
        // The confirmation pays for exactly these packages, in their order.
        let mut paid = frozen.len();
        if let Some(spendable) = spendable {
            let (count, cost) = covered(&frozen, spendable);
            funding["availableCents"] = spendable.into();
            funding["balanceAfterCents"] = (spendable - total).into();
            if count < frozen.len() {
                funding["coversCount"] = count.into();
                funding["coversCents"] = cost.into();
                funding["shortfallCents"] = (total - spendable).into();
            }
            paid = count;
        }
        let paid_for: Vec<&Value> = frozen[..paid].iter().map(|it| &it["recordId"]).collect();
        let digest = digest(
            kind,
            &frozen,
            Some(&paid_for),
            preferences.as_ref(),
            another.as_ref(),
        );
        let blocker = if is_refused {
            Some(&words::NOT_LIVE)
        } else {
            frozen.is_empty().then_some(&words::NOTHING)
        };
        let orders_in = |package: &Value| package["orders"].as_array().map_or(0, Vec::len);
        let combined = frozen.iter().map(orders_in).filter(|orders| *orders > 1);
        let combined: Vec<usize> = combined.collect();

        let mut told = preview(attempt, digest, asked, funding);
        told["packages"] = packages.into();
        told["excluded"] = excluded.into();
        told["packageCount"] = frozen.len().into();
        told["totalCents"] = total.into();
        told["byService"] = by_service(&frozen).into();
        told["canBuy"] = (blocker.is_none() && paid > 0).into();
        told["combinedPackageCount"] = combined.len().into();
        told["combinedOrderCount"] = combined.iter().sum::<usize>().into();
        told["separate"] = json!(separate);
        if let Some(blocker) = blocker {
            told["blocker"] = words::blocker(blocker);
        }
        if let Some(another) = &another {
            let notes = frozen.first().map(|label| {
                let is_letter = label["mailpiece"] == "letter";
                let is_replacement = another.reason == REPLACEMENT;
                let named = selection.named(0);
                named.another(is_replacement, is_letter, another.count)
            });
            told["another"] = another.told(notes.unwrap_or_default());
        }
        if let Some(preferences) = preferences {
            told["preferences"] = preferences.told();
        }
        Ok(Review {
            told,
            frozen,
            covered: paid,
            preferences,
            another: another.map(|another| another.intent()),
        })
    }

    /// Whether this batch was confirmed, by whomever.
    pub async fn is_confirmed(&self, batch: &str) -> Result<bool, Failed> {
        let stream = format!("{PREFIX}{batch}");
        let binds = [Bind::Text(&stream), Bind::Texts(&BEGINS)];
        Ok(!all(self.db, CONFIRMED, &binds).await?.is_empty())
    }

    /// `preview`: a review under the attempt it names, unless that one was confirmed already. One that the
    /// wallet cannot cover in full is kept, so that its seller finds it after adding funds.
    async fn preview(&self, carrier: &Carrier<'_>, asked: &Asked) -> Result<Value, Stop> {
        if asked.another.is_some() && asked.records.len() != 1 {
            return Err(Stop::Stale);
        }
        let mut attempt = asked.attempt.clone();
        if let Some(named) = &attempt {
            if self.is_confirmed(&batch_id(self.seller(), named)).await? {
                attempt = None;
            }
        }
        let attempt = attempt.unwrap_or_else(pick_session::uuid);
        let told = self.review(carrier, asked, &attempt).await?.told;
        if !told["funding"]["shortfallCents"].is_null() {
            let separate = told["separate"].as_array().into_iter().flatten();
            let separate: Vec<&str> = separate.filter_map(Value::as_str).collect();
            let kept = asked.kept(&separate);
            let batch = batch_id(self.seller(), &attempt);
            let last = self.selected(&batch).await?;
            if last.is_none_or(|last| identity(&last) != identity(&kept)) {
                let event = NewEvent {
                    kind: SELECTED,
                    payload: kept,
                    metadata: Value::Null,
                };
                self.keep(&batch, &[event]).await?;
            }
        }
        Ok(told)
    }
}

impl Another {
    /// What is kept of it.
    fn intent(&self) -> Value {
        let mut intent = json!({ "reason": self.reason, "basis": self.basis });
        if let Some(replaces) = &self.replaces {
            intent["replaces"] = replaces.as_str().into();
        }
        intent
    }

    fn told(&self, notes: Vec<String>) -> Value {
        json!({ "reason": self.reason, "labelCount": self.count, "notes": notes })
    }
}

/// What two selections are compared by.
fn identity(kept: &Value) -> String {
    let parts = ["recordIds", "separate", "weights", "services"];
    let reason = &kept["another"]["reason"];
    js::stringify(&json!([parts.map(|name| &kept[name]), reason]))
}

/// Reviews the labels of orders for a caller who may. Without an account at the carrier there is no
/// `postage`, and nothing is read.
pub async fn make(
    postage: Option<(&Postage<'_>, Carrier<'_>)>,
    body: Body,
) -> Result<Answer, Failed> {
    let body = match body.read().await {
        Ok(body) => coerce::parse(&body),
        Err(refused) => return Ok(refused),
    };
    let Some((postage, carrier)) = postage else {
        return Ok(Answer::relayed());
    };
    let asked = match Request::read(body.as_ref()) {
        Some(Request::Review(asked)) => asked,
        Some(Request::Kept(attempt)) => {
            let batch = batch_id(postage.seller(), &attempt);
            let Some(kept) = postage.selected(&batch).await? else {
                return Ok(Answer::refused(StatusCode::NOT_FOUND, "not_found", None));
            };
            Asked::again(&kept, attempt).ok_or_else(unread)?
        }
        None => {
            let (status, code) = (StatusCode::BAD_REQUEST, "validation_failed");
            return Ok(Answer::refused(status, code, None));
        }
    };
    match postage.preview(&carrier, &asked).await {
        Ok(told) => Ok(Answer::ok(told)),
        Err(stop) => stop.told(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(n: u8) -> String {
        format!("cfr_{}", n.to_string().repeat(64))
    }

    fn read(body: Value) -> Option<Request> {
        Request::read(Some(&body))
    }

    fn package(n: u8, cents: i64, service: &str) -> Value {
        json!({
            "recordId": id(n),
            "version": n,
            "service": service,
            "amountCents": cents,
            "currency": "USD",
            "orders": [{ "recordId": id(n), "version": n }],
            "inputs": format!("key {n}"),
        })
    }

    const ATTEMPT: &str = "00000000-0000-4000-8000-000000000001";

    #[test]
    fn a_review_is_asked_for_in_one_way() {
        let (one, two) = (id(1), id(2));
        let all = json!({
            "recordIds": [one, two],
            "separate": [two],
            "weights": { &one: 4.5, id(3): 1120 },
            "services": { &one: "Priority" },
            "attempt": ATTEMPT,
        });
        let Some(Request::Review(asked)) = read(all) else {
            panic!("a whole request is refused")
        };
        assert_eq!(asked.records, [id(1), id(2)]);
        assert_eq!(asked.separate, [id(2)]);
        assert_eq!(asked.weights[&id(3)], 1_120.0);
        assert_eq!(asked.services[&id(1)], "Priority");
        assert_eq!(asked.attempt.as_deref(), Some(ATTEMPT));
        let kept = Request::Kept(ATTEMPT.into());
        assert_eq!(read(json!({ "attempt": ATTEMPT })), Some(kept));
        let another = json!({ "recordIds": [one], "another": { "reason": "second-box" } });
        let Some(Request::Review(asked)) = read(another) else {
            panic!("another label is refused")
        };
        assert_eq!(asked.another, Some("second-box"));

        let many: Vec<String> = (0..501).map(|n| format!("cfr_{n:064}")).collect();
        assert!(read(json!({ "recordIds": many[..500] })).is_some());
        for refused in [
            json!({}),
            json!([]),
            json!({ "attempt": ATTEMPT.to_uppercase() + "x" }),
            json!({ "attempt": null }),
            json!({ "recordIds": [] }),
            json!({ "recordIds": one }),
            json!({ "recordIds": [one, one] }),
            json!({ "recordIds": ["cfr_1"] }),
            json!({ "recordIds": many }),
            json!({ "recordIds": [one], "later": 1 }),
            json!({ "recordIds": [one], "attempt": null }),
            json!({ "recordIds": [one], "separate": null }),
            json!({ "recordIds": [one], "separate": ["x"] }),
            json!({ "recordIds": [one], "weights": [] }),
            json!({ "recordIds": [one], "weights": { &one: 0 } }),
            json!({ "recordIds": [one], "weights": { &one: 4.55 } }),
            json!({ "recordIds": [one], "weights": { &one: 1120.1 } }),
            json!({ "recordIds": [one], "weights": { &one: "4" } }),
            json!({ "recordIds": [one], "weights": { "x": 4 } }),
            json!({ "recordIds": [one], "services": { &one: "Express" } }),
            json!({ "recordIds": [one], "another": null }),
            json!({ "recordIds": [one], "another": { "reason": "lost" } }),
            json!({ "recordIds": [one], "another": { "reason": "replacement", "of": 1 } }),
            json!({ "recordIds": [one, two], "another": { "reason": "replacement" } }),
            json!({ "recordIds": [one], "separate": [one], "another": { "reason": "replacement" } }),
        ] {
            assert_eq!(read(refused.clone()), None, "{refused}");
        }
        assert_eq!(Request::read(None), None);
    }

    #[test]
    fn what_was_kept_is_reviewed_again() {
        let asked = Asked {
            records: vec![id(1), id(2), id(3)],
            separate: vec![id(3)],
            weights: HashMap::from([(id(2), 4.0), (id(9), 1.0)]),
            services: HashMap::from([(id(1), "First")]),
            attempt: Some(ATTEMPT.into()),
            another: None,
        };
        let (two, three) = (id(2), id(3));
        // The review says of more of them that they ship on their own.
        let kept = asked.kept(&[&two, &three]);
        assert_eq!(
            js::stringify(&kept),
            format!(
                r#"{{"recordIds":["{}","{two}","{three}"],"separate":[1,2],"weights":[[1,4]],"services":[[0,"First"]]}}"#,
                id(1)
            )
        );
        let again = Asked::again(&kept, ATTEMPT.into()).unwrap();
        let usual = Asked {
            separate: vec![two, three],
            weights: HashMap::from([(id(2), 4.0)]),
            ..asked
        };
        assert_eq!(again, usual);
        let one = Asked {
            records: vec![id(1)],
            another: Some(REPLACEMENT),
            attempt: Some(ATTEMPT.into()),
            ..Asked::default()
        };
        assert_eq!(Asked::again(&one.kept(&[]), ATTEMPT.into()), Some(one));
        for damaged in [
            json!({ "separate": [], "weights": [], "services": [] }),
            json!({ "recordIds": [id(1)], "separate": [1], "weights": [], "services": [] }),
            json!({ "recordIds": [id(1)], "separate": [], "weights": [[0]], "services": [] }),
            json!({ "recordIds": [id(1)], "separate": [], "weights": [], "services": [[0, "x"]] }),
        ] {
            assert_eq!(Asked::again(&damaged, ATTEMPT.into()), None, "{damaged}");
        }
    }

    /// The hashes are what `postageDigest` and `standingLabelsBasis` make of the same.
    #[test]
    fn a_review_has_one_name_for_what_was_seen() {
        let nothing = digest("quoting", &[], None, None, None);
        assert_eq!(
            nothing,
            "72e30f97b3ed854541f4ffe76c1e38a325c3c743479c286340643a4fa49820d6"
        );
        let both = [package(2, 498, "First"), package(1, 101, "First")];
        let (one, two) = (json!(id(1)), json!(id(2)));
        assert_eq!(
            digest("test", &both, Some(&[&two, &one]), None, None),
            "80df558630a44294555a86c4034e265b52c5d542b4ee64d89b3c172a3a095b25"
        );
        let names = basis(&["a".to_owned(), "b".to_owned()]);
        assert_eq!(
            names,
            "d520939a33add854f0522181ed51b808f6e1ca40acdfc90918a01a8c3053a069"
        );
        let preferences = Preferences {
            letter_cards: 3.0,
            envelope: 0.5,
            parcel: 2.0,
            expedited: "Priority",
        };
        let mut another = Another {
            reason: REPLACEMENT,
            basis: names,
            replaces: Some("a".into()),
            count: 2,
        };
        let all = digest(
            "wallet",
            &both,
            Some(&[&two]),
            Some(&preferences),
            Some(&another),
        );
        assert_eq!(
            all,
            "ff0f7d18d5f3887c6144189fc974d0cffb092e9dae21aa296cff3f1cffa0d55c"
        );
        (another.reason, another.replaces) = ("second-box", None);
        assert_eq!(
            digest("test", &[], Some(&[]), None, Some(&another)),
            "c7c87a7bdc93f43919b0be276ccf9b49a85ba950b451252e56cfc134d57be22a"
        );
    }

    #[test]
    fn a_wallet_pays_from_the_first_package_on() {
        let packages = [
            package(1, 500, "Priority"),
            package(2, 300, "First"),
            package(3, 100, "Priority"),
        ];
        for (spendable, paid) in [
            (-1, (0, 0)),
            (499, (0, 0)),
            (500, (1, 500)),
            // It never skips one for a cheaper one.
            (600, (1, 500)),
            (800, (2, 800)),
            (900, (3, 900)),
            (9_000, (3, 900)),
        ] {
            assert_eq!(covered(&packages, spendable), paid, "{spendable}");
        }
        assert_eq!(covered(&[], 5), (0, 0));
        let lines = json!([
            { "service": "Priority", "count": 2, "totalCents": 600 },
            { "service": "First", "count": 1, "totalCents": 300 },
        ]);
        assert_eq!(Value::from(by_service(&packages)), lines);
    }

    #[test]
    fn a_price_is_known_for_as_long_as_it_stands() {
        let event = |kind: &str, is_fresh: bool, quotes: Value| -> Row {
            let row = json!({
                "event_type": kind,
                "is_fresh": is_fresh,
                "payload": { "quotedAt": "2026-01-01T00:00:00.000Z", "quotes": quotes },
            });
            row.as_object().unwrap().clone()
        };
        let quote = |key: &str, cents: Value| json!({ "key": key, "amountCents": cents });
        let events = [
            event(
                QUOTED,
                false,
                json!([quote("a", json!(1)), quote("b", json!(2))]),
            ),
            event(
                QUOTED,
                true,
                json!([quote("a", json!(498)), quote("c", json!(null))]),
            ),
            event(SELECTED, true, json!([quote("b", json!(3))])),
            event(
                QUOTED,
                true,
                json!([
                    quote("a", json!(500)),
                    quote("d", json!(-1)),
                    quote("e", json!(1.5)),
                    quote("of another package", json!(4)),
                    json!({ "key": "f" }),
                ]),
            ),
        ];
        let events: Vec<&Row> = events.iter().collect();
        let request = json!({});
        let wanted = ["a", "b", "c", "d", "e", "f"].map(|key| (key, &request));
        let known = prices(&events, &wanted);
        let usual = [("a".to_owned(), Some(500)), ("c".to_owned(), None)];
        assert_eq!(known, HashMap::from(usual));
    }
}
