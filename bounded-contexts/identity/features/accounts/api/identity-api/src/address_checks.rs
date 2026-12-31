//! An address before an account keeps it: its parts, and what EasyPost says of it.
//! `shipping-addresses/api/address-verification.ts` and `normalizeShippingAddressSnapshot`.

use crate::{changes, owners::Needed};
use chase_sets_easypost::{
    Address, EasyPost,
    choice::{self, Decision, Judged, Verdict},
};
use chase_sets_projection_runner::{js, time};
use serde_json::Value;

/// `SHIPPING_ADDRESS_REQUIRED_MESSAGES`
pub const NEEDED: [Needed; 6] = [
    ("name", "Recipient name is required."),
    ("line1", "Address line 1 is required."),
    ("city", "City is required."),
    ("state", "State is required."),
    ("postalCode", "Postal code is required."),
    ("country", "Country is required."),
];

/// An address somebody wants kept.
#[derive(Clone)]
pub struct Asked {
    /// None for the usual one, which is made of the address.
    pub label: Option<String>,
    pub checked: Judged,
    pub is_usual: bool,
}

/// The parts of an address, by their names. An optional one that is empty is none.
pub fn address(text: impl Fn(&str) -> String) -> Address {
    let some = |name: &str| Some(text(name)).filter(|text| !text.is_empty());
    Address {
        name: text("name"),
        company: some("company"),
        line1: text("line1"),
        line2: some("line2"),
        city: text("city"),
        state: text("state"),
        postal_code: text("postalCode"),
        country: text("country"),
        phone: some("phone"),
        email: some("email"),
    }
}

/// The address without spaces around its parts: `normalizeShippingAddressSnapshot`.
pub fn normal(address: &Address) -> Result<Address, Needed> {
    address.normal().map_err(needed)
}

/// What somebody is told who left out this part.
fn needed(part: &str) -> Needed {
    let mut needed = NEEDED.into_iter();
    needed.find(|needed| needed.0 == part).unwrap_or(NEEDED[0])
}

impl Asked {
    /// The label and the address as an event keeps them.
    pub fn kept(&self) -> Result<(String, Value), Needed> {
        let kept = self.checked.kept().map_err(needed)?;
        let label = self.label.as_deref().map(js::trim);
        let label = label.filter(|label| !label.is_empty());
        let label = label.map_or_else(
            || {
                let text = |name: &str| kept[name].as_str().unwrap_or_default().to_owned();
                format!("{} - {}, {}", text("name"), text("city"), text("state"))
            },
            str::to_owned,
        );
        Ok((label, kept))
    }
}

/// An address of an event as it would be kept today, to compare another one with.
pub fn kept_again(stored: &Value) -> Result<Value, Needed> {
    let text = |name: &str| stored[name].as_str().unwrap_or_default().to_owned();
    let judged = Judged {
        address: address(text),
        verification: stored["verification"].clone(),
    };
    judged.kept().map_err(needed)
}

/// Whether two are the same whenever they were checked.
pub fn are_same(one: &Value, other: &Value) -> bool {
    let timeless = |address: &Value| {
        let mut address = address.clone();
        if let Some(at) = address.pointer_mut("/verification/checkedAt") {
            *at = Value::Null;
        }
        address
    };
    timeless(one) == timeless(other)
}

/// `verifyShippingAddressSnapshot`. Whatever EasyPost fails with, the address is taken as it is.
pub async fn check(easypost: &EasyPost, address: Address, decision: Option<Decision>) -> Verdict {
    let checked = easypost.check(&address).await;
    let now = time::iso(changes::now() as i64).unwrap_or_default();
    choice::judged(address, checked.ok(), decision, &now)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const NOW: &str = "2026-12-28T00:00:00.000Z";

    fn given() -> Address {
        address(|name| {
            let text = match name {
                "name" => " Ada Example ",
                "line1" => "1 Main St",
                "city" => "Austin",
                "state" => "tx",
                "postalCode" => "78701",
                "country" => "us",
                _ => "",
            };
            text.into()
        })
    }

    #[test]
    fn the_first_part_that_is_missing_is_the_one_that_is_told() {
        let nowhere = Address {
            city: " ".into(),
            state: String::new(),
            ..given()
        };
        assert_eq!(normal(&nowhere).err(), Some(NEEDED[2]));
    }

    #[test]
    fn an_address_is_kept_without_what_says_nothing() {
        let asked = |label: Option<&str>, verification: Value| Asked {
            label: label.map(str::to_owned),
            checked: Judged {
                address: given(),
                verification,
            },
            is_usual: false,
        };
        let odd = json!({
            "status": "fine",
            "source": " ",
            "checkedAt": NOW,
            "buyerDecision": null,
            "suggestedAddress": null,
            "messages": [" ", " a "],
        });
        let (label, kept) = asked(Some(" "), odd).kept().unwrap();
        assert_eq!(label, "Ada Example - Austin, TX");
        let settled = json!({
            "status": "unverified",
            "source": "unknown",
            "checkedAt": NOW,
            "messages": ["a"],
        });
        assert_eq!(kept["verification"], settled);
        let (label, plain) = asked(Some(" Home "), Value::Null).kept().unwrap();
        assert_eq!(
            (label.as_str(), &plain["verification"]),
            ("Home", &Value::Null)
        );
        assert_eq!(kept_again(&kept), Ok(kept.clone()));
        let mut later = kept.clone();
        later["verification"]["checkedAt"] = "2026-12-29T00:00:00.000Z".into();
        assert!(are_same(&kept, &later) && !are_same(&kept, &plain));
        later["city"] = "Dallas".into();
        assert!(!are_same(&kept, &later));
    }
}
