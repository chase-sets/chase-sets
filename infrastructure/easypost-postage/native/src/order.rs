//! What a label purchase asks EasyPost for.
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
    /// The USPS service by EasyPost's name, in lower case.
    pub(crate) service: String,
    pub(crate) insurance: Option<String>,
}

impl Order {
    /// Reads a stored request, under the `reference` a later look for its label uses.
    /// None for one the incumbent refuses before it asks for anything, or one that
    /// lacks what the incumbent always stores.
    pub fn read(reference: &str, request: &Value) -> Option<Self> {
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
        Some(Self {
            shipment: json!({
                "reference": Some(reference).filter(|reference| !reference.is_empty())?,
                "to_address": party(request.get("recipient")?)?,
                "from_address": party(request.get("sender")?)?,
                "parcel": parcel,
                "options": options,
            }),
            service: service(required(request, "serviceLevel")?),
            insurance: given(request, "insuranceAmount")?.map(str::to_owned),
        })
    }

    /// The rate for the service asked for, among those of a new shipment.
    pub(crate) fn rate<'a>(&self, shipment: &'a Value) -> Option<&'a Value> {
        let is = |rate: &Value, field, name: &str| {
            let text = rate.get(field).and_then(Value::as_str);
            text.is_some_and(|text| text.to_lowercase() == name)
        };
        let mut rates = shipment.get("rates")?.as_array()?.iter();
        rates.find(|rate| is(rate, "carrier", "usps") && is(rate, "service", &self.service))
    }

    /// Whether a bought shipment has the insurance asked for (`validateProviderInsurance`).
    pub(crate) fn insured(&self, shipment: &Value) -> bool {
        let Some(asked) = &self.insurance else {
            return true;
        };
        let covered = shipment.get("insurance").and_then(Value::as_str);
        covered.is_some_and(|covered| covers(asked, covered))
    }
}

/// `uspsService`
fn service(asked: &str) -> String {
    let asked = asked.to_lowercase();
    let known = SERVICES.iter().find(|(name, _)| *name == asked);
    known.map_or(asked, |(_, name)| (*name).to_owned())
}

/// `providerInsuranceMatches`: the same amount, with at least two decimals.
pub(crate) fn covers(asked: &str, covered: &str) -> bool {
    let digits = |text: &str| !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit());
    let (whole, part) = asked.split_once('.').unwrap_or((asked, "0"));
    let Some((dollars, fraction)) = covered.split_once('.') else {
        return false;
    };
    if ![whole, part, dollars, fraction].into_iter().all(digits) || fraction.len() < 2 {
        return false;
    }
    let (cents, rest) = fraction.split_at(2);
    rest.bytes().all(|b| b == b'0')
        && format!("{dollars}.{cents}").parse::<f64>() == asked.parse::<f64>()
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
