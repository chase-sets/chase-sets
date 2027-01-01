//! What a preview and a confirm are asked: the bodies of `route.ts`.

use super::{NO_OBJECT, NO_SOURCE};
use crate::changes::{Fields, Stop};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value};

/// What is said of a body with a part that is no text, no number or nothing at all.
pub const UNREADABLE: &str =
    "Part of this checkout can't be read. Go back to your cart and start again.";
const TOO_MANY: &str = "A checkout is limited to 250 products.";
const MOST_LINES: usize = 250;
pub const NO_PRODUCT: &str = "Product id is required.";
const NO_QUANTITY: &str = "Checkout quantity must be a positive whole number.";
const SOURCES: [&str; 2] = ["cart-checkout", "buy-now"];
const OPTIONS: [&str; 3] = ["standard", "expedited", "priority"];

/// What both of them are asked.
#[derive(Clone, Debug, PartialEq)]
pub struct Asked {
    pub checkout: String,
    pub source: &'static str,
    pub option: &'static str,
    /// As the body has it. A preview may have none yet.
    pub address: Option<Value>,
    pub goal: Goal,
    /// The quote of the authenticity check the buyer wants.
    pub check: Option<String>,
    pub lines: Vec<Line>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Goal {
    LowestTotal,
    FewestShipments,
}

impl Goal {
    pub fn name(self) -> &'static str {
        match self {
            Self::LowestTotal => "lowest-total",
            Self::FewestShipments => "fewest-shipments",
        }
    }
}

/// One line of a checkout: `CheckoutOrderLineSnapshot`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Line {
    /// The id the caller knows it by. One without any goes by its product and its place.
    id: Option<String>,
    /// The listing it must be bought from, trimmed. It may be empty.
    pub locked: Option<String>,
    pub catalog: String,
    pub product: String,
    pub title: String,
    pub subtitle: Option<String>,
    pub options: Vec<Value>,
    pub summary: Option<String>,
    pub quantity: f64,
}

impl Line {
    /// `checkoutLineKey`
    pub fn key(&self, index: usize) -> String {
        let usual = || format!("{}:{index}", self.product);
        self.id.clone().unwrap_or_else(usual)
    }

    /// `buildDemandSignature`
    pub fn signature(&self) -> Result<&str, Stop> {
        let product = js::trim(&self.product);
        if product.is_empty() {
            return Err(Stop::refused(NO_PRODUCT));
        }
        Ok(product)
    }
}

/// A member of an object or an array that is not null, as a text.
fn optional(fields: Fields<'_>, name: &str) -> Result<Option<String>, Stop> {
    let given = fields.get(name).filter(|value| !value.is_null());
    given.map(|_| fields.text(name, "")).transpose()
}

/// Whether JavaScript says `object` of it.
fn is_object(value: &&Value) -> bool {
    value.is_object() || value.is_array()
}

impl Asked {
    /// `readCheckoutRequest`. A confirm reads its address also where there is none.
    pub fn read(body: &Value, needs_address: bool) -> Result<Self, Stop> {
        Self::fields(body, needs_address).map_err(|stop| match stop {
            Stop::Threw(_) => Stop::refused(UNREADABLE),
            stop => stop,
        })
    }

    fn fields(body: &Value, needs_address: bool) -> Result<Self, Stop> {
        // `parseCheckoutBody`
        if !body.is_object() {
            return Err(Stop::refused(NO_OBJECT));
        }
        let body = Fields(body);
        let checkout = body.text("checkoutSessionId", "")?;
        let source = body.get("sourceType").and_then(Value::as_str);
        let source = one_of(&SOURCES, source).ok_or_else(|| Stop::refused(NO_SOURCE))?;
        let option = body.text("shippingOption", "standard")?;
        let option = one_of(&OPTIONS, Some(js::trim(&option)));
        let option = option.ok_or_else(|| Stop::refused("Shipping option is not supported."))?;
        let to = body.get("shippingAddress").filter(is_object);
        let to = to.or(needs_address.then_some(&Value::Null));
        let address = to.map(|address| destination(Fields(address))).transpose()?;
        let goal = if body.get("optimizationGoal") == Some(&Value::from("fewest-shipments")) {
            Goal::FewestShipments
        } else {
            Goal::LowestTotal
        };
        let check = body.get("authenticityCheckOptIn");
        let check = opted_in(check.map(Fields))?;
        let lines = body.get("lines").and_then(Value::as_array);
        let lines = lines.into_iter().flatten().map(line);
        let lines: Vec<Line> = lines.collect::<Result<_, _>>()?;
        // `assertCheckoutLines`, once the whole body is read.
        if lines.len() > MOST_LINES {
            return Err(Stop::refused(TOO_MANY));
        }
        let is_sold = |line: &Line| line.quantity > 0.0 && line.quantity.fract() == 0.0;
        if !lines.iter().all(is_sold) {
            return Err(Stop::refused(NO_QUANTITY));
        }
        Ok(Self {
            checkout,
            source,
            option,
            address,
            goal,
            check,
            lines,
        })
    }
}

fn one_of(names: &[&'static str], asked: Option<&str>) -> Option<&'static str> {
    names.iter().copied().find(|name| Some(*name) == asked)
}

/// `parseShippingAddress`
fn destination(source: Fields<'_>) -> Result<Value, Stop> {
    let mut address = Map::new();
    let maybe = |name| optional(source, name).map(Value::from);
    address.insert("name".into(), source.text("name", "")?.into());
    address.insert("company".into(), maybe("company")?);
    address.insert("line1".into(), source.text("line1", "")?.into());
    address.insert("line2".into(), maybe("line2")?);
    for name in ["city", "state", "postalCode"] {
        address.insert(name.into(), source.text(name, "")?.into());
    }
    address.insert("country".into(), source.text("country", "US")?.into());
    address.insert("phone".into(), maybe("phone")?);
    address.insert("email".into(), maybe("email")?);
    Ok(Value::Object(address))
}

/// `parseAuthenticityCheckOptIn`
fn opted_in(given: Option<Fields<'_>>) -> Result<Option<String>, Stop> {
    let given = given.filter(|given| given.get("selected") == Some(&Value::Bool(true)));
    let Some(given) = given else {
        return Ok(None);
    };
    let quote = given.text("quoteFingerprint", "")?;
    let quote = js::trim(&quote);
    Ok((!quote.is_empty()).then(|| quote.to_owned()))
}

fn line(given: &Value) -> Result<Line, Stop> {
    let given = Fields::of(given, "listingId")?;
    let listing = optional(given, "listingId")?;
    let cart_line = optional(given, "cartLineId")?;
    let mut line = Line {
        catalog: given.text("catalogItemId", "")?,
        product: given.text("productId", "")?,
        title: given.text("itemTitle", "")?,
        subtitle: optional(given, "itemSubtitle")?,
        options: given
            .get("selectedOptions")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default(),
        summary: optional(given, "productSummary")?,
        quantity: given.number("quantity", 0.0)?,
        ..Line::default()
    };
    let mode = given.get("fulfillmentMode").and_then(Value::as_str);
    let listing = optional(given, "lockedListingId")?.or(listing);
    // It is read for what it throws alone.
    optional(given, "sellerPreferenceId")?;
    // `isLockedCheckoutLine`
    let named = js::trim(listing.as_deref().unwrap_or_default());
    line.locked = (mode == Some("locked-listing") || !named.is_empty()).then(|| named.to_owned());
    line.id = cart_line.or(listing);
    Ok(line)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn body() -> Value {
        json!({ "checkoutSessionId": "chk_1", "sourceType": "buy-now" })
    }

    #[test]
    fn a_checkout_is_read_as_the_routes_read_it() {
        let asked = Asked::read(&body(), false).unwrap();
        assert_eq!((asked.source, asked.option), ("buy-now", "standard"));
        assert_eq!((asked.address, asked.goal), (None, Goal::LowestTotal));
        assert_eq!((asked.check, asked.lines), (None, Vec::new()));
        // A confirm has an address all the same, which says nothing.
        let address = Asked::read(&body(), true).unwrap().address.unwrap();
        assert_eq!(
            address.to_string(),
            r#"{"name":"","company":null,"line1":"","line2":null,"city":"","state":"","postalCode":"","country":"US","phone":null,"email":null}"#
        );
        let mut full = body();
        full["shippingOption"] = json!(" priority ");
        full["shippingAddress"] = json!({ "name": 7, "country": "CA" });
        full["optimizationGoal"] = json!("fewest-shipments");
        full["authenticityCheckOptIn"] = json!({ "selected": true, "quoteFingerprint": " q " });
        let asked = Asked::read(&full, false).unwrap();
        assert_eq!(
            (asked.option, asked.goal),
            ("priority", Goal::FewestShipments)
        );
        assert_eq!(asked.check.as_deref(), Some("q"));
        assert_eq!(asked.address.unwrap()["name"], "7");
        for not in [
            json!({ "selected": 1, "quoteFingerprint": "q" }),
            json!({ "selected": true }),
        ] {
            full["authenticityCheckOptIn"] = not;
            assert_eq!(Asked::read(&full, false).unwrap().check, None);
        }
    }

    #[test]
    fn what_cannot_be_asked_is_refused_with_its_reason() {
        let says = |field: &str, value: Value| {
            let mut body = body();
            body[field] = value;
            Asked::read(&body, false).unwrap_err()
        };
        let told = Stop::refused;
        assert_eq!(says("sourceType", json!("cart")), told(NO_SOURCE));
        let unknown = told("Shipping option is not supported.");
        assert_eq!(says("shippingOption", json!("")), unknown);
        let odd = json!({ "toString": 1 });
        assert_eq!(says("checkoutSessionId", odd.clone()), told(UNREADABLE));
        for field in ["listingId", "sellerPreferenceId", "quantity"] {
            assert_eq!(says("lines", json!([{ field: odd }])), told(UNREADABLE));
        }
        let units = |quantity: Value| {
            says(
                "lines",
                json!([{ "quantity": 1 }, { "quantity": quantity }]),
            )
        };
        for wrong in [json!(0), json!(-1), json!(0.5), json!("two"), Value::Null] {
            assert_eq!(units(wrong), told(NO_QUANTITY));
        }
        // It is said of a body that can be read.
        assert_eq!(
            says("lines", json!([{}, { "listingId": odd }])),
            told(UNREADABLE)
        );
        assert_eq!(says("lines", json!([null])), told(UNREADABLE));
        for wrong in [
            json!(null),
            json!(7),
            json!("chk_1"),
            json!(true),
            json!([]),
        ] {
            assert_eq!(Asked::read(&wrong, false), Err(told(NO_OBJECT)));
        }
    }

    #[test]
    fn a_checkout_has_as_many_lines_as_it_may() {
        let asked = |count: usize, last: Value| {
            let mut body = body();
            let mut lines = vec![json!({ "quantity": 1 }); count];
            lines[count - 1] = last;
            body["lines"] = json!(lines);
            Asked::read(&body, false).map(|asked| asked.lines.len())
        };
        let refused = |message| Err(Stop::refused(message));
        assert_eq!(asked(250, json!({ "quantity": 1 })), Ok(250));
        assert_eq!(asked(250, json!({ "quantity": 0 })), refused(NO_QUANTITY));
        // One line too many is said before a wrong quantity, and after what cannot be read.
        assert_eq!(asked(251, json!({ "quantity": 0 })), refused(TOO_MANY));
        let odd = json!({ "listingId": { "toString": 1 } });
        assert_eq!(asked(251, odd), refused(UNREADABLE));
    }

    #[test]
    fn a_line_is_known_by_the_first_id_it_has() {
        let line = |given| line(&given).unwrap();
        for (given, key, locked) in [
            (json!({ "productId": "p" }), "p:3", None),
            (json!({ "cartLineId": "" }), "", None),
            (
                json!({ "cartLineId": "cli_1", "listingId": " lst_1 " }),
                "cli_1",
                Some("lst_1"),
            ),
            (
                json!({ "listingId": "lst_1", "lockedListingId": "lst_2" }),
                "lst_2",
                Some("lst_2"),
            ),
            (
                json!({ "listingId": "lst_1", "lockedListingId": " " }),
                " ",
                None,
            ),
            (
                json!({ "fulfillmentMode": "locked-listing" }),
                ":3",
                Some(""),
            ),
            (json!(7), ":3", None),
        ] {
            let line = line(given);
            assert_eq!(
                (line.key(3).as_str(), line.locked.as_deref()),
                (key, locked)
            );
        }
        assert_eq!(line(json!({ "quantity": "2" })).quantity, 2.0);
        assert!(line(json!({ "quantity": "two" })).quantity.is_nan());
        assert_eq!(line(json!({ "productId": " p " })).signature(), Ok("p"));
        assert_eq!(line(json!({})).signature(), Err(Stop::refused(NO_PRODUCT)));
    }
}
