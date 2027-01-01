//! What eBay says of a seller's policies and locations (`domain/setup-material.ts`,
//! `api/setup-listing.ts`). An answer that is not whole and as eBay documents it says
//! nothing: every function here returns None for one.
use Shape::{Any, Flag, List, Number, Object, Prose, Text};
use chase_sets_channels_ebay::component;
use chase_sets_projection_runner::js;
use serde_json::Value;
use std::collections::HashMap;

/// The most locations a page lists, which is what is asked for.
pub const PAGE: usize = 100;
/// The most items any list may have.
const LIST: usize = 1000;
/// `Number.MAX_SAFE_INTEGER`
const MAX_SAFE: f64 = 9_007_199_254_740_991.0;
const LOCATIONS: &str = "/sell/inventory/v1/location";

/// What a field may hold.
pub(crate) enum Shape {
    Text,
    /// Words a seller typed, which may span lines.
    Prose,
    Flag,
    Number,
    List(&'static Shape),
    /// The fields Chase Sets knows, and the names of those that have to be there.
    Object(&'static [Fields], &'static [&'static str]),
    /// A field Chase Sets does not use, nested no deeper than this. It is part of what
    /// eBay says all the same.
    Any(u8),
}

pub(crate) type Fields = &'static [(&'static str, Shape)];

/// A field Chase Sets does not know.
const OTHER: Shape = Any(8);

impl Shape {
    fn holds(&self, value: &Value) -> bool {
        let text = |text: &str, control: fn(char) -> bool| {
            js::length(text) <= 4096 && !text.contains(control)
        };
        match (self, value) {
            (Text, Value::String(given)) => text(given, |c| c < ' '),
            (Prose | Any(_), Value::String(given)) => {
                text(given, |c| c < ' ' && !matches!(c, '\t' | '\n' | '\r'))
            }
            (Flag | Any(_), Value::Bool(_)) => true,
            (Number | Any(_), Value::Number(_)) => true,
            (Any(_), Value::Null) => true,
            (List(shape), Value::Array(items)) => shape.each(items),
            (Any(1..), Value::Array(items)) => self.within().each(items),
            (Any(1..), Value::Object(given)) => {
                let within = self.within();
                given.values().all(|item| within.holds(item))
            }
            (Object(known, required), Value::Object(given)) => {
                let known = |name: &str| {
                    let mut fields = known.iter().copied().flatten();
                    fields.find(|(field, _)| *field == name)
                };
                required.iter().all(|name| given.contains_key(*name))
                    && given.iter().all(|(name, item)| {
                        known(name).map_or(&OTHER, |(_, shape)| shape).holds(item)
                    })
            }
            _ => false,
        }
    }

    fn each(&self, items: &[Value]) -> bool {
        items.len() <= LIST && items.iter().all(|item| self.holds(item))
    }

    /// What this lets its own items be.
    fn within(&self) -> Self {
        Any(match self {
            Any(depth) => depth.saturating_sub(1),
            _ => 0,
        })
    }
}

const DURATION: Shape = Object(&[&[("value", Number), ("unit", Text)]], &["value", "unit"]);
const MONEY: Shape = Object(
    &[&[("value", Text), ("currency", Text)]],
    &["value", "currency"],
);
const POLICY: Fields = &[
    ("name", Text),
    ("description", Prose),
    ("marketplaceId", Text),
    (
        "categoryTypes",
        List(&Object(&[&[("name", Text), ("default", Flag)]], &["name"])),
    ),
];
const RETURN_TERMS: Fields = &[
    ("returnsAccepted", Flag),
    ("returnPeriod", DURATION),
    ("refundMethod", Text),
    ("returnMethod", Text),
    ("returnShippingCostPayer", Text),
];

/// One of eBay's three kinds of business policy.
pub struct Kind {
    /// What a seller's choice names it.
    pub name: &'static str,
    list: &'static str,
    /// The member an item has its id in.
    pub id: &'static str,
    pub(crate) item: Shape,
}

/// In the order they are asked for.
pub static KINDS: [Kind; 3] = [
    Kind {
        name: "fulfillment",
        list: "fulfillmentPolicies",
        id: "fulfillmentPolicyId",
        item: Object(
            &[
                POLICY,
                &[
                    ("fulfillmentPolicyId", Text),
                    ("handlingTime", DURATION),
                    ("globalShipping", Flag),
                    ("pickupDropOff", Flag),
                    ("freightShipping", Flag),
                    ("shippingOptions", List(&SHIPPING_OPTION)),
                ],
            ],
            &["name", "marketplaceId", "fulfillmentPolicyId"],
        ),
    },
    Kind {
        name: "payment",
        list: "paymentPolicies",
        id: "paymentPolicyId",
        item: Object(
            &[
                POLICY,
                &[
                    ("paymentPolicyId", Text),
                    ("immediatePay", Flag),
                    ("paymentMethods", List(&PAYMENT_METHOD)),
                ],
            ],
            &["name", "marketplaceId", "paymentPolicyId"],
        ),
    },
    Kind {
        name: "return",
        list: "returnPolicies",
        id: "returnPolicyId",
        item: Object(
            &[
                POLICY,
                RETURN_TERMS,
                &[
                    ("returnPolicyId", Text),
                    ("internationalOverride", Object(&[RETURN_TERMS], &[])),
                ],
            ],
            &["name", "marketplaceId", "returnPolicyId"],
        ),
    },
];
const SHIPPING_OPTION: Shape = Object(
    &[&[
        ("optionType", Text),
        ("costType", Text),
        ("shippingDiscountProfileId", Text),
        ("shippingPromotionOffered", Flag),
        ("shippingServices", List(&SHIPPING_SERVICE)),
    ]],
    &[],
);
const SHIPPING_SERVICE: Shape = Object(
    &[&[
        ("sortOrder", Number),
        ("shippingCarrierCode", Text),
        ("shippingServiceCode", Text),
        ("shippingCost", MONEY),
        ("additionalShippingCost", MONEY),
        ("freeShipping", Flag),
        ("buyerResponsibleForShipping", Flag),
        ("buyerResponsibleForPickup", Flag),
    ]],
    &[],
);
const PAYMENT_METHOD: Shape = Object(
    &[&[
        ("paymentMethodType", Text),
        (
            "recipientAccountReference",
            Object(&[&[("referenceId", Text), ("referenceType", Text)]], &[]),
        ),
    ]],
    &[],
);

pub(crate) static LOCATION: Shape = Object(
    &[&[
        ("merchantLocationKey", Text),
        ("name", Text),
        ("merchantLocationStatus", Text),
        ("locationTypes", List(&Text)),
        ("location", PLACE),
        ("locationInstructions", Prose),
        ("locationWebUrl", Text),
        ("phone", Text),
        (
            "operatingHours",
            List(&Object(
                &[&[("dayOfWeekEnum", Text), ("intervals", INTERVALS)]],
                &[],
            )),
        ),
        (
            "specialHours",
            List(&Object(&[&[("date", Text), ("intervals", INTERVALS)]], &[])),
        ),
    ]],
    &[
        "merchantLocationKey",
        "location",
        "merchantLocationStatus",
        "locationTypes",
    ],
);
const PLACE: Shape = Object(
    &[&[
        ("address", ADDRESS),
        (
            "geoCoordinates",
            Object(&[&[("latitude", Number), ("longitude", Number)]], &[]),
        ),
        ("locationId", Text),
    ]],
    &[],
);
const ADDRESS: Shape = Object(
    &[&[
        ("addressLine1", Text),
        ("addressLine2", Text),
        ("city", Text),
        ("stateOrProvince", Text),
        ("postalCode", Text),
        ("country", Text),
    ]],
    &[],
);
const INTERVALS: Shape = List(&Object(
    &[&[("open", Text), ("close", Text)]],
    &["open", "close"],
));

/// What eBay lists, by its id there: whether cards can be listed with it.
pub type Listed = HashMap<String, bool>;

impl Kind {
    /// Where a seller's policies of this kind are listed.
    pub fn path(&self) -> String {
        let name = self.name;
        format!("/sell/account/v1/{name}_policy?marketplace_id=EBAY_US")
    }

    /// Where one policy is, which tells one that is gone from a list that left it out. None
    /// for an id that no address can hold.
    pub fn one(&self, id: &str) -> Option<String> {
        let name = self.name;
        addressed(id).then(|| format!("/sell/account/v1/{name}_policy/{}", component(id)))
    }

    /// The policies an answer lists.
    pub fn listed(&self, answer: &Value) -> Option<Listed> {
        let items = rows(answer, self.list)?;
        if items.len() > LIST || count(answer, "total")? != items.len() {
            return None;
        }
        let mut listed = Listed::with_capacity(items.len());
        for item in items {
            if item["marketplaceId"] != "EBAY_US" || item["name"] == "" {
                return None;
            }
            add(&mut listed, &self.item, self.id, item, !only_motors(item))?;
        }
        Some(listed)
    }

    /// What `listed` took an answer for, as eBay says it.
    pub fn items(&self, answer: Value) -> Vec<Value> {
        taken(answer, self.list)
    }
}

/// What an answer has under this name. eBay leaves an empty list out.
fn taken(mut answer: Value, name: &str) -> Vec<Value> {
    match answer.get_mut(name).map(Value::take) {
        Some(Value::Array(items)) => items,
        _ => Vec::new(),
    }
}

/// A seller's eBay locations, which are listed in pages.
#[derive(Default)]
pub struct Locations {
    pub listed: Listed,
    total: Option<usize>,
}

impl Locations {
    /// The member a location has its key in.
    pub const ID: &'static str = "merchantLocationKey";

    /// What `take` took a page for, as eBay says it.
    pub fn items(page: Value) -> Vec<Value> {
        taken(page, "locations")
    }

    /// Where the next page is. It never comes from a link of eBay's.
    pub fn path(&self) -> String {
        format!("{LOCATIONS}?offset={}&limit={PAGE}", self.listed.len())
    }

    /// Takes the page that `path` named, and tells whether it is the last.
    pub fn take(&mut self, answer: &Value) -> Option<bool> {
        if self.listed.is_empty() && states_none(answer) {
            return Some(true);
        }
        let offset = match answer.get("offset") {
            Some(_) => count(answer, "offset")?,
            None => 0,
        };
        let limited = match answer.get("limit") {
            Some(_) => count(answer, "limit")? == PAGE,
            None => true,
        };
        let items = rows(answer, "locations")?;
        let total = count(answer, "total")?;
        if offset != self.listed.len()
            || !limited
            || items.len() > PAGE
            || self.total.is_some_and(|before| before != total)
        {
            return None;
        }
        self.total = Some(total);
        for item in items {
            let on = item["merchantLocationStatus"] != "DISABLED";
            add(&mut self.listed, &LOCATION, Self::ID, item, on)?;
        }
        let whole = self.listed.len() == total;
        // The count and eBay's own link must agree on whether another page follows.
        let agreed = whole == answer.get("next").is_none();
        (agreed && self.listed.len() <= total && (whole || items.len() == PAGE)).then_some(whole)
    }
}

/// Whether a first page says that the seller has no location (`statesNone`). eBay then sends only an
/// empty list, with no count. A field beyond the page's own address could mean something else.
fn states_none(answer: &Value) -> bool {
    let Some(fields) = answer.as_object() else {
        return false;
    };
    let own =
        |name: &str, value: usize| fields.get(name).is_none() || count(answer, name) == Some(value);
    fields
        .get("locations")
        .and_then(Value::as_array)
        .is_some_and(Vec::is_empty)
        && fields
            .keys()
            .all(|name| ["locations", "href", "limit", "offset"].contains(&name.as_str()))
        && own("limit", PAGE)
        && own("offset", 0)
}

/// Where one location is. None for a key that no address can hold.
pub fn location_path(key: &str) -> Option<String> {
    addressed(key).then(|| format!("{LOCATIONS}/{}", component(key)))
}

fn addressed(id: &str) -> bool {
    id != "." && id != ".."
}

/// Whether an answer about one location, or one policy, says that there is none
/// (`EbaySelectedItemAbsent`).
pub fn says_absent(answer: &Value, policy: bool) -> bool {
    let Some([error]) = answer["errors"].as_array().map(Vec::as_slice) else {
        return false;
    };
    let is = |id: f64, domain: &str| {
        error["errorId"].as_f64() == Some(id)
            && error["domain"] == domain
            && error["category"] == "REQUEST"
    };
    is(25805.0, "API_INVENTORY") || policy && is(20404.0, "API_ACCOUNT")
}

/// Whether a policy names categories, and none of them is for cards (`coversOnlyMotors`).
fn only_motors(policy: &Value) -> bool {
    policy["categoryTypes"].as_array().is_some_and(|types| {
        !types.is_empty() && types.iter().all(|kind| kind["name"] == "MOTORS_VEHICLES")
    })
}

/// Adds an item to what is listed, where nothing may be twice.
fn add(listed: &mut Listed, shape: &Shape, id: &str, item: &Value, usable: bool) -> Option<()> {
    if !shape.holds(item) {
        return None;
    }
    let id = item[id].as_str().filter(|id| !id.is_empty())?;
    let before = listed.insert(id.to_owned(), usable);
    before.is_none().then_some(())
}

/// The list an answer holds. eBay leaves an empty one out.
fn rows<'a>(answer: &'a Value, name: &str) -> Option<&'a [Value]> {
    match answer.get(name) {
        Some(rows) => rows.as_array().map(Vec::as_slice),
        None => (count(answer, "total")? == 0).then_some(&[]),
    }
}

fn count(answer: &Value, name: &str) -> Option<usize> {
    let number = answer.get(name)?.as_f64()?;
    // A whole number up to MAX_SAFE_INTEGER is exact in both types.
    (number.fract() == 0.0 && (0.0..=MAX_SAFE).contains(&number)).then_some(number as usize)
}
