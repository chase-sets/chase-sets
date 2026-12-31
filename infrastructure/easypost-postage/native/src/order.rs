//! What a label purchase asks EasyPost for.
use crate::Refusal;
use serde_json::{Value, json};

/// EasyPost's names, in lower case, for the USPS services Fulfillment asks for by another
/// name (`uspsServices`).
pub(crate) const SERVICES: [(&str, &str); 6] = [
    ("usps_ground_advantage", "groundadvantage"),
    ("usps_priority", "priority"),
    ("priority_express", "express"),
    ("media_mail", "mediamail"),
    ("usps_first", "first"),
    ("usps_first_class_mail", "first"),
];

/// One label to buy (`PurchaseUspsLabelRequest`), as EasyPost is asked for it. It holds
/// two addresses, so nothing prints it.
pub struct Order {
    pub(crate) shipment: Value,
    /// The USPS service by EasyPost's name, in lower case, and as it was asked for.
    pub(crate) service: String,
    asked: String,
    pub(crate) insurance: Option<String>,
}

impl Order {
    /// Reads a stored request, under the `reference` a later look for its label uses.
    /// None for one the incumbent refuses before it asks for anything, or one that
    /// lacks what the incumbent always stores.
    pub fn read(reference: &str, request: &Value) -> Option<Self> {
        let reference = Some(reference).filter(|reference| !reference.is_empty())?;
        Self::of(json!({ "reference": reference }), request)
    }

    /// Reads a request to know its price alone (`QuoteUspsLabelRequest`). It has no reference, so that no later
    /// look for a label finds it.
    pub fn quoted(request: &Value) -> Option<Self> {
        Self::of(json!({}), request)
    }

    /// A request for a shipment that says this already.
    fn of(mut shipment: Value, request: &Value) -> Option<Self> {
        let package = request.get("package")?;
        let mut parcel = json!({
            "length": size(package, "lengthInches")?,
            "width": size(package, "widthInches")?,
            "height": size(package, "heightInches")?,
            "weight": size(package, "weightOunces")?,
        });
        match package.get("mailpieceClass").and_then(Value::as_str) {
            Some("letter") => parcel["predefined_package"] = "Letter".into(),
            Some("flat") => parcel["predefined_package"] = "Flat".into(),
            _ => {}
        }
        let mut options = json!({ "label_format": "PDF" });
        if let Some(size) = given(request, "labelSize")? {
            options["label_size"] = size.into();
        }
        if request.get("deliveryConfirmation").and_then(Value::as_str) == Some("signature") {
            options["delivery_confirmation"] = "SIGNATURE".into();
        }
        shipment["to_address"] = party(request.get("recipient")?)?;
        shipment["from_address"] = party(request.get("sender")?)?;
        shipment["parcel"] = parcel;
        shipment["options"] = options;
        Some(Self {
            shipment,
            service: service(given(request, "serviceLevel")??),
            asked: given(request, "serviceLevel")??.to_owned(),
            insurance: given(request, "insuranceAmount")?.map(str::to_owned),
        })
    }

    /// Why a stored request is not read: the first size that is not greater than zero, as the
    /// incumbent names it, or that it is incomplete.
    pub fn unread(request: &Value) -> Refusal {
        let mut sizes = ["length", "width", "height", "weight"].into_iter();
        let fields = [
            "lengthInches",
            "widthInches",
            "heightInches",
            "weightOunces",
        ];
        let mut fields = fields.into_iter();
        let addressed = ["recipient", "sender"].map(|side| request.get(side).and_then(party));
        let package = request.get("package").filter(|of| of.is_object());
        let wrong = package.filter(|_| addressed.iter().all(Option::is_some));
        let wrong = wrong.and_then(|package| {
            let is_wrong = |field: &str| size(package, field).is_none();
            sizes.find(|_| fields.next().is_some_and(is_wrong))
        });
        match wrong {
            Some(size) => Refusal::unfit(format!("Package {size} must be greater than zero.")),
            None => Refusal::unread(),
        }
    }

    /// The rate for the service asked for, among those of a new shipment, or what the
    /// incumbent says when there is none.
    pub(crate) fn rate<'a>(&self, shipment: &'a Value) -> Result<&'a Value, String> {
        let is = |rate: &Value, field, name: &str| {
            let text = rate.get(field).and_then(Value::as_str);
            text.is_some_and(|text| text.to_lowercase() == name)
        };
        let rates = shipment.get("rates").and_then(Value::as_array);
        let mut own = rates
            .into_iter()
            .flatten()
            .filter(|rate| is(rate, "carrier", "usps"))
            .peekable();
        if own.peek().is_none() {
            return Err("No USPS rates were returned for this shipment.".into());
        }
        own.find(|rate| is(rate, "service", &self.service))
            .ok_or_else(|| {
                let asked = &self.asked;
                format!("USPS service level {asked} is not available for this shipment.")
            })
    }

    /// Whether a bought shipment has the insurance asked for.
    pub(crate) fn insured(&self, shipment: &Value) -> bool {
        let asked = self.insurance.as_deref();
        asked.is_none_or(|asked| insured(asked, shipment))
    }
}

/// The USPS rate of a shipment for a service by any of its names.
pub(crate) fn rate_for<'a>(shipment: &'a Value, asked: &str) -> Option<&'a Value> {
    let service = service(asked);
    let is = |rate: &Value, field: &str, name: &str| {
        let text = rate.get(field).and_then(Value::as_str);
        text.is_some_and(|text| text.to_lowercase() == name)
    };
    let mut rates = shipment.get("rates")?.as_array()?.iter();
    rates.find(|rate| is(rate, "carrier", "usps") && is(rate, "service", &service))
}

/// `isInsuredAsAsked`
pub(crate) fn insured(asked: &str, shipment: &Value) -> bool {
    covers(asked, shipment.get("insurance").and_then(Value::as_str))
}

/// `uspsService`
fn service(asked: &str) -> String {
    let asked = trim(asked).to_lowercase();
    let known = SERVICES.iter().find(|(name, _)| *name == asked);
    known.map_or(asked, |(_, name)| (*name).to_owned())
}

/// Whether a label insured for one amount is insured as asked, to the cent. One that asked
/// for nothing, or for zero, always is.
pub(crate) fn covers(asked: &str, covered: Option<&str>) -> bool {
    match cents(if asked.is_empty() { "0" } else { asked }) {
        Some(asked) => asked.is_empty() || Some(asked) == covered.and_then(cents),
        None => false,
    }
}

/// `insuredCents`, as digits without the zeros before them: empty for zero, and none for
/// what is no amount.
fn cents(amount: &str) -> Option<String> {
    let amount = trim(amount);
    let (dollars, fraction) = match amount.split_once('.') {
        Some((_, "")) => return None,
        Some((dollars, fraction)) => (dollars, fraction.trim_end_matches('0')),
        None => (amount, ""),
    };
    let digits = |text: &str| text.bytes().all(|b| b.is_ascii_digit());
    if dollars.is_empty() || !digits(dollars) || !digits(fraction) || fraction.len() > 2 {
        return None;
    }
    let cents = format!("{dollars}{fraction:0<2}");
    Some(cents.trim_start_matches('0').to_owned())
}

/// `normalizeAddress`
fn party(of: &Value) -> Option<Value> {
    let country = match of.get("country") {
        None | Some(Value::Null) => "US",
        Some(Value::String(text)) if text.is_empty() => "US",
        Some(_) => required(of, "country")?,
    };
    Some(json!({
        "name": required(of, "name")?,
        "company": optional(of, "company")?,
        "street1": required(of, "street1")?,
        "street2": optional(of, "street2")?,
        "city": required(of, "city")?,
        "state": required(of, "state")?,
        "zip": required(of, "postalCode")?,
        "country": country,
        "phone": optional(of, "phone")?,
        "email": optional(of, "email")?,
    }))
}

/// JavaScript's `trim`.
fn trim(text: &str) -> &str {
    text.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
}

fn required<'a>(of: &'a Value, field: &str) -> Option<&'a str> {
    Some(trim(of.get(field)?.as_str()?)).filter(|text| !text.is_empty())
}

/// A trimmed text, or null for none. None for what is no text at all.
fn optional(of: &Value, field: &str) -> Option<Value> {
    match of.get(field) {
        None | Some(Value::Null) => Some(Value::Null),
        Some(Value::String(text)) => Some(match trim(text) {
            "" => Value::Null,
            text => text.into(),
        }),
        Some(_) => None,
    }
}

/// A text as it stands, or `Some(None)` when it is absent, null or empty.
fn given<'a>(of: &'a Value, field: &str) -> Option<Option<&'a str>> {
    match of.get(field) {
        None | Some(Value::Null) => Some(None),
        Some(Value::String(text)) => Some(Some(text.as_str()).filter(|text| !text.is_empty())),
        Some(_) => None,
    }
}

/// A size as it was stored, greater than zero.
fn size<'a>(of: &'a Value, field: &str) -> Option<&'a Value> {
    of.get(field)
        .filter(|size| size.as_f64().is_some_and(|size| size > 0.0))
}
