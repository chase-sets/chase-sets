//! What eBay says of a seller's policies and locations (`domain/setup-material.ts`,
//! `api/setup-listing.ts`). An answer that is not whole and as eBay documents it says
//! nothing: every function here returns None for one.
use Shape::{Any, Flag, List, Number, Object, Prose, Text};
use chase_sets_channels_ebay::component;
use chase_sets_projection_runner::js;
use serde_json::Value;
use sha2::{Digest, Sha256};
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
    id: &'static str,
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

/// What eBay lists, by its id there: the fingerprint of all it says of each.
pub type Listed = HashMap<String, String>;

impl Kind {
    /// Where a seller's policies of this kind are listed.
    pub fn path(&self) -> String {
        let name = self.name;
        format!("/sell/account/v1/{name}_policy?marketplace_id=EBAY_US")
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
            add(&mut listed, &self.item, self.id, item)?;
        }
        Some(listed)
    }
}

/// A seller's eBay locations, which are listed in pages.
#[derive(Default)]
pub struct Locations {
    pub listed: Listed,
    total: Option<usize>,
}

impl Locations {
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
            add(&mut self.listed, &LOCATION, "merchantLocationKey", item)?;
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
    (key != "." && key != "..").then(|| format!("{LOCATIONS}/{}", component(key)))
}

/// Whether an answer to `location_path` says that there is no such location
/// (`EbaySelectedLocationAbsent`).
pub fn says_absent(answer: &Value) -> bool {
    match answer["errors"].as_array().map(Vec::as_slice) {
        Some([error]) => {
            error["errorId"].as_f64() == Some(25805.0)
                && error["domain"] == "API_INVENTORY"
                && error["category"] == "REQUEST"
        }
        _ => false,
    }
}

/// `materialFingerprint`, over every field eBay gives.
pub fn fingerprint(item: &Value) -> String {
    let hash = Sha256::digest(js::identity(item).as_bytes());
    let hash: String = hash.iter().map(|byte| format!("{byte:02x}")).collect();
    format!("v1:{hash}")
}

/// Adds an item to what is listed, where nothing may be twice.
fn add(listed: &mut Listed, shape: &Shape, id: &str, item: &Value) -> Option<()> {
    if !shape.holds(item) {
        return None;
    }
    let id = item[id].as_str().filter(|id| !id.is_empty())?;
    let before = listed.insert(id.to_owned(), fingerprint(item));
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
