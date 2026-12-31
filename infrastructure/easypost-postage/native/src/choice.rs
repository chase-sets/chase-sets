//! What becomes of an address that somebody wants things sent to, once EasyPost was asked about it: it is taken, it is
//! to be written another way that somebody has to choose, or it is refused. `address-verification.ts` of Identity's
//! addresses and of Checkout's sessions, which decide alike.

use super::{
    Address, Checked, Standing,
    address::{some, trim},
};
use serde_json::{Value, json};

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

/// An address, and what is known of it. It is not `Debug`, as its address is not.
#[derive(Clone)]
pub struct Judged {
    pub address: Address,
    pub verification: Value,
}

pub enum Verdict {
    Accepted(Judged),
    /// It is to be written another way, and nobody has said which one they want.
    Choice(Judged),
    Undeliverable,
}

impl Address {
    /// Without spaces around its parts, and what has none left out. The name of the first part that is missing.
    pub fn normal(&self) -> Result<Self, &'static str> {
        let needed = |text: &str, part| {
            let text = trim(text);
            (!text.is_empty()).then(|| text.to_owned()).ok_or(part)
        };
        let some = |text: &Option<String>| some(text.as_deref());
        Ok(Self {
            name: needed(&self.name, "name")?,
            company: some(&self.company),
            line1: needed(&self.line1, "line1")?,
            line2: some(&self.line2),
            city: needed(&self.city, "city")?,
            state: needed(&self.state, "state")?.to_uppercase(),
            postal_code: needed(&self.postal_code, "postalCode")?,
            country: needed(&self.country, "country")?.to_uppercase(),
            phone: some(&self.phone),
            email: some(&self.email),
        })
    }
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

impl Judged {
    /// As a caller is shown it.
    pub fn json(&self) -> Value {
        let mut told = snapshot(&self.address);
        told["verification"] = self.verification.clone();
        told
    }

    /// As an event keeps it, or the name of the first part that is missing.
    pub fn kept(&self) -> Result<Value, &'static str> {
        let mut kept = snapshot(&self.address.normal()?);
        kept["verification"] = settled(&self.verification);
        Ok(kept)
    }
}

/// `normalizeAddressVerification`
fn settled(verification: &Value) -> Value {
    if !verification.is_object() {
        return Value::Null;
    }
    let text = |name: &str| trim(verification[name].as_str().unwrap_or_default());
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
    let messages = messages.filter_map(Value::as_str).map(trim);
    let messages: Vec<&str> = messages.filter(|message| !message.is_empty()).collect();
    if !messages.is_empty() {
        settled["messages"] = messages.into();
    }
    settled
}

/// `checked` is None where EasyPost could not say, whatever it failed with. Then the address is taken as it is.
pub fn judged(
    address: Address,
    checked: Option<Checked>,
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
        return Verdict::Accepted(Judged {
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
        Verdict::Accepted(Judged {
            address,
            verification,
        })
    };
    match (&checked.suggested, decision) {
        (Some(suggested), None) if checked.standing == Standing::Corrected => {
            Verdict::Choice(Judged {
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
    use crate::Mode;

    const NOW: &str = "2026-12-28T00:00:00.000Z";

    fn given() -> Address {
        Address {
            name: " Ada Example ".into(),
            company: Some(" ".into()),
            line1: "1 Main St".into(),
            line2: None,
            city: "Austin".into(),
            state: "tx".into(),
            postal_code: "78701".into(),
            country: "us".into(),
            phone: None,
            email: None,
        }
    }

    fn suggested() -> Address {
        Address {
            postal_code: "78701-1234".into(),
            ..given().normal().ok().unwrap()
        }
    }

    fn told(
        standing: Standing,
        is_suggested: bool,
        decision: Option<Decision>,
    ) -> (&'static str, Value) {
        let checked = Checked {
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
        let normal = given().normal().ok().unwrap();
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
        let nowhere = Address {
            city: " ".into(),
            state: String::new(),
            ..given()
        };
        assert_eq!(nowhere.normal().err(), Some("city"));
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
}
