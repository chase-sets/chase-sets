//! An address before an account keeps it: its parts, and what EasyPost says of it.
//! `shipping-addresses/api/address-verification.ts` and `normalizeShippingAddressSnapshot`.

use crate::{changes, owners::Needed};
use chase_sets_easypost::{Address, EasyPost, Standing};
use chase_sets_projection_runner::{js, time};
use serde_json::{Value, json};

/// `SHIPPING_ADDRESS_REQUIRED_MESSAGES`
pub const NEEDED: [Needed; 6] = [
    ("name", "Recipient name is required."),
    ("line1", "Address line 1 is required."),
    ("city", "City is required."),
    ("state", "State is required."),
    ("postalCode", "Postal code is required."),
    ("country", "Country is required."),
];
/// What is kept with an address nobody could ask EasyPost about.
pub const UNASKED: &str =
    "Address verification was unavailable; accepted without provider confirmation.";
const PROVIDER: &str = "easypost";

/// Which address somebody wants who was shown another way to write theirs.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Decision {
    Suggested,
    Original,
}

impl Decision {
    pub fn named(text: &str) -> Option<Self> {
        match text {
            "accept-suggested" => Some(Self::Suggested),
            "keep-original" => Some(Self::Original),
            _ => None,
        }
    }
}

/// An address, and what EasyPost said of it.
#[derive(Clone)]
pub struct Checked {
    pub address: Address,
    pub verification: Value,
}

pub enum Verdict {
    Accepted(Checked),
    /// It is to be written another way, and nobody has said which one they want.
    Choice(Checked),
    Undeliverable,
}

/// An address somebody wants kept.
#[derive(Clone)]
pub struct Asked {
    /// None for the usual one, which is made of the address.
    pub label: Option<String>,
    pub checked: Checked,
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

/// `normalizeShippingAddressSnapshot`, but for what was said of it.
pub fn normal(address: &Address) -> Result<Address, Needed> {
    let [name, line1, city, state, postal_code, country] = NEEDED;
    let needed = |text: &str, needed: Needed| {
        let text = js::trim(text);
        (!text.is_empty()).then(|| text.to_owned()).ok_or(needed)
    };
    let some = |text: &Option<String>| {
        let text = js::trim(text.as_deref()?);
        (!text.is_empty()).then(|| text.to_owned())
    };
    Ok(Address {
        name: needed(&address.name, name)?,
        company: some(&address.company),
        line1: needed(&address.line1, line1)?,
        line2: some(&address.line2),
        city: needed(&address.city, city)?,
        state: needed(&address.state, state)?.to_uppercase(),
        postal_code: needed(&address.postal_code, postal_code)?,
        country: needed(&address.country, country)?.to_uppercase(),
        phone: some(&address.phone),
        email: some(&address.email),
    })
}

/// `snapshotFromAddress`
fn snapshot(address: &Address) -> Value {
    json!({
        "name": address.name,
        "company": address.company,
        "line1": address.line1,
        "line2": address.line2,
        "city": address.city,
        "state": address.state,
        "postalCode": address.postal_code,
        "country": address.country,
        "phone": address.phone,
        "email": address.email,
    })
}

impl Checked {
    /// As a caller is shown it.
    pub fn json(&self) -> Value {
        let mut told = snapshot(&self.address);
        told["verification"] = self.verification.clone();
        told
    }

    /// As an event keeps it: `normalizeShippingAddressSnapshot`.
    fn kept(&self) -> Result<Value, Needed> {
        let mut kept = snapshot(&normal(&self.address)?);
        kept["verification"] = settled(&self.verification);
        Ok(kept)
    }
}

impl Asked {
    /// The label and the address as an event keeps them.
    pub fn kept(&self) -> Result<(String, Value), Needed> {
        let kept = self.checked.kept()?;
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
    let checked = Checked {
        address: address(text),
        verification: stored["verification"].clone(),
    };
    checked.kept()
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

/// `normalizeAddressVerification`
fn settled(verification: &Value) -> Value {
    if !verification.is_object() {
        return Value::Null;
    }
    let text = |name: &str| js::trim(verification[name].as_str().unwrap_or_default());
    let known = |name: &str, known: &[&'static str]| {
        let mut known = known.iter();
        known.find(|it| verification[name] == **it).copied()
    };
    let standings = ["verified", "corrected", "unverified", "undeliverable"];
    let decisions = [
        "accepted-suggested",
        "kept-original",
        "provider-unavailable",
    ];
    let source = Some(text("source")).filter(|source| !source.is_empty());
    let mut settled = json!({
        "status": known("status", &standings).unwrap_or("unverified"),
        "source": source.unwrap_or("unknown"),
        "checkedAt": text("checkedAt"),
    });
    if let Some(decision) = known("buyerDecision", &decisions) {
        settled["buyerDecision"] = decision.into();
    }
    if !verification["suggestedAddress"].is_null() {
        settled["suggestedAddress"] = verification["suggestedAddress"].clone();
    }
    let messages = verification["messages"].as_array().into_iter().flatten();
    let messages = messages.filter_map(Value::as_str).map(js::trim);
    let messages: Vec<&str> = messages.filter(|message| !message.is_empty()).collect();
    if !messages.is_empty() {
        settled["messages"] = messages.into();
    }
    settled
}

/// `verifyShippingAddressSnapshot`. Whatever EasyPost fails with, the address is taken as it is.
pub async fn check(easypost: &EasyPost, address: Address, decision: Option<Decision>) -> Verdict {
    let checked = easypost.check(&address).await;
    let now = time::iso(changes::now() as i64).unwrap_or_default();
    judged(address, checked.ok(), decision, &now)
}

fn judged(
    address: Address,
    checked: Option<chase_sets_easypost::Checked>,
    decision: Option<Decision>,
    now: &str,
) -> Verdict {
    let Some(checked) = checked else {
        let verification = json!({
            "status": "unverified",
            "source": PROVIDER,
            "checkedAt": now,
            "buyerDecision": "provider-unavailable",
            "messages": [UNASKED],
        });
        return Verdict::Accepted(Checked {
            address,
            verification,
        });
    };
    let standing = match checked.standing {
        Standing::Undeliverable => return Verdict::Undeliverable,
        Standing::Verified => "verified",
        Standing::Corrected => "corrected",
        Standing::Unverified => "unverified",
    };
    let said = |standing: &str, decision: Option<&str>| {
        let mut said = json!({
            "status": standing,
            "source": format!("{PROVIDER}:{}", checked.mode.as_str()),
            "checkedAt": now,
        });
        if let Some(decision) = decision {
            said["buyerDecision"] = decision.into();
        }
        if let Some(suggested) = &checked.suggested {
            said["suggestedAddress"] = snapshot(suggested);
        }
        said["messages"] = checked.messages.clone().into();
        said
    };
    let accepted = |address: Address, verification: Value| {
        Verdict::Accepted(Checked {
            address,
            verification,
        })
    };
    match (&checked.suggested, decision) {
        (Some(suggested), None) if checked.standing == Standing::Corrected => {
            Verdict::Choice(Checked {
                address: suggested.clone(),
                verification: said(standing, None),
            })
        }
        (Some(suggested), Some(Decision::Suggested)) => {
            let standing = if standing == "unverified" {
                standing
            } else {
                "corrected"
            };
            accepted(
                suggested.clone(),
                said(standing, Some("accepted-suggested")),
            )
        }
        (Some(_), Some(Decision::Original)) => {
            accepted(address, said("unverified", Some("kept-original")))
        }
        _ => accepted(address, said(standing, None)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_easypost::Mode;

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

    fn suggested() -> Address {
        Address {
            postal_code: "78701-1234".into(),
            ..normal(&given()).ok().unwrap()
        }
    }

    fn told(
        standing: Standing,
        is_suggested: bool,
        decision: Option<Decision>,
    ) -> (&'static str, Value) {
        let checked = chase_sets_easypost::Checked {
            mode: Mode::Test,
            standing,
            suggested: is_suggested.then(suggested),
            messages: vec![],
        };
        match judged(given(), Some(checked), decision, NOW) {
            Verdict::Accepted(checked) => ("accepted", checked.json()),
            Verdict::Choice(checked) => ("choice", checked.json()),
            Verdict::Undeliverable => ("undeliverable", Value::Null),
        }
    }

    #[test]
    fn an_address_keeps_its_parts_without_spaces() {
        let normal = normal(&given()).ok().unwrap();
        assert_eq!(
            snapshot(&normal),
            json!({
                "name": "Ada Example",
                "company": null,
                "line1": "1 Main St",
                "line2": null,
                "city": "Austin",
                "state": "TX",
                "postalCode": "78701",
                "country": "US",
                "phone": null,
                "email": null,
            })
        );
        // The first that is missing is the one that is told.
        let nowhere = Address {
            city: " ".into(),
            state: String::new(),
            ..given()
        };
        assert_eq!(super::normal(&nowhere).err(), Some(NEEDED[2]));
    }

    #[test]
    fn another_way_to_write_it_is_chosen_by_who_asks() {
        let (what, choice) = told(Standing::Corrected, true, None);
        assert_eq!(what, "choice");
        assert_eq!(choice["postalCode"], "78701-1234");
        assert_eq!(
            choice["verification"],
            json!({
                "status": "corrected",
                "source": "easypost:test",
                "checkedAt": NOW,
                "suggestedAddress": snapshot(&suggested()),
                "messages": [],
            })
        );
        for (standing, decision, code, status, decided) in [
            (
                Standing::Corrected,
                Decision::Suggested,
                "78701-1234",
                "corrected",
                "accepted-suggested",
            ),
            (
                Standing::Unverified,
                Decision::Suggested,
                "78701-1234",
                "unverified",
                "accepted-suggested",
            ),
            (
                Standing::Corrected,
                Decision::Original,
                "78701",
                "unverified",
                "kept-original",
            ),
        ] {
            let (what, address) = told(standing, true, Some(decision));
            assert_eq!(what, "accepted");
            assert_eq!(address["postalCode"], code);
            assert_eq!(address["verification"]["status"], status);
            assert_eq!(address["verification"]["buyerDecision"], decided);
        }
    }

    #[test]
    fn what_is_not_in_doubt_is_taken_as_it_is() {
        for (standing, is_suggested, decision, status) in [
            (Standing::Verified, false, None, "verified"),
            (
                Standing::Verified,
                false,
                Some(Decision::Suggested),
                "verified",
            ),
            (Standing::Unverified, false, None, "unverified"),
            (Standing::Unverified, true, None, "unverified"),
        ] {
            let (what, address) = told(standing, is_suggested, decision);
            assert_eq!(
                (what, &address["postalCode"]),
                ("accepted", &json!("78701"))
            );
            let verification = &address["verification"];
            assert_eq!(verification["status"], status);
            assert_eq!(verification.get("buyerDecision"), None);
            assert_eq!(verification.get("suggestedAddress").is_some(), is_suggested);
        }
        let over = told(Standing::Undeliverable, true, Some(Decision::Original));
        assert_eq!(over.0, "undeliverable");
        let Verdict::Accepted(unasked) = judged(given(), None, None, NOW) else {
            panic!("an address nobody could ask about is taken");
        };
        assert_eq!(
            unasked.verification["buyerDecision"],
            "provider-unavailable"
        );
        assert_eq!(unasked.verification["source"], "easypost");
    }

    #[test]
    fn an_address_is_kept_without_what_says_nothing() {
        let asked = |label: Option<&str>, verification: Value| Asked {
            label: label.map(str::to_owned),
            checked: Checked {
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
