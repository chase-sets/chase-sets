//! Whether mail can be delivered to an address, as `verifyAddress` asks it.
use super::{EasyPost, Error, Mode, mode};
use serde_json::{Value, json};

/// An address, with its parts as Chase Sets names them. It is not `Debug`, so that no log can hold one.
#[derive(Clone, PartialEq, Eq)]
pub struct Address {
    pub name: String,
    pub company: Option<String>,
    pub line1: String,
    pub line2: Option<String>,
    pub city: String,
    pub state: String,
    pub postal_code: String,
    pub country: String,
    pub phone: Option<String>,
    pub email: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Standing {
    Verified,
    /// Mail is delivered to it when it is written as suggested.
    Corrected,
    /// EasyPost can't say.
    Unverified,
    Undeliverable,
}

/// What EasyPost makes of an address.
#[derive(Clone, PartialEq, Eq)]
pub struct Checked {
    pub mode: Mode,
    pub standing: Standing,
    /// The address as EasyPost writes it, where that is another one.
    pub suggested: Option<Address>,
    /// What EasyPost says is wrong with it.
    pub messages: Vec<String>,
}

impl Address {
    /// `normalizeAddress`. None where a part is missing that EasyPost has to be told.
    fn asked(&self) -> Option<Value> {
        let needed = |text: &str| Some(trim(text).to_owned()).filter(|text| !text.is_empty());
        let country = if self.country.is_empty() {
            "US"
        } else {
            &self.country
        };
        Some(json!({
            "name": needed(&self.name)?,
            "company": some(self.company.as_deref()),
            "street1": needed(&self.line1)?,
            "street2": some(self.line2.as_deref()),
            "city": needed(&self.city)?,
            "state": needed(&self.state)?,
            "zip": needed(&self.postal_code)?,
            "country": needed(country)?,
            "phone": some(self.phone.as_deref()),
            "email": some(self.email.as_deref()),
            "verify": ["delivery"],
        }))
    }

    /// `postageAddressFromEasyPost`: what EasyPost leaves out stays as it was asked, but for a company and
    /// a second line.
    fn told(&self, reply: &Value) -> Result<Self, Error> {
        let of = |field: &str| Ok(some(super::text(reply, field)?));
        let or = |field: &str, asked: &String| Ok(of(field)?.unwrap_or_else(|| asked.clone()));
        Ok(Self {
            name: or("name", &self.name)?,
            company: of("company")?,
            line1: or("street1", &self.line1)?,
            line2: of("street2")?,
            city: or("city", &self.city)?,
            state: or("state", &self.state)?,
            postal_code: or("zip", &self.postal_code)?,
            country: or("country", &self.country)?,
            phone: of("phone")?.or_else(|| self.phone.clone()),
            email: of("email")?.or_else(|| self.email.clone()),
        })
    }

    /// `addressesMatch`: whether mail goes to the same place. Who gets it is not looked at.
    fn is_at(&self, other: &Self) -> bool {
        let place = |of: &Self| {
            let line2 = of.line2.as_deref().unwrap_or_default();
            [
                &of.line1,
                line2,
                &of.city,
                &of.state,
                &of.postal_code,
                &of.country,
            ]
            .map(|text| trim(text).to_uppercase())
        };
        place(self) == place(other)
    }
}

impl EasyPost {
    /// Asks whether mail can be delivered there (`verifyAddress`). It creates an address at EasyPost, which
    /// costs nothing and is used for nothing.
    pub async fn check(&self, address: &Address) -> Result<Checked, Error> {
        let asked = address.asked().ok_or(Error::Unreadable)?;
        let body = json!({ "address": asked });
        let reply = self.post("/addresses", Some(&body), super::LIMIT).await?;
        checked(address, &reply, self.mode)
    }
}

/// `mapAddressVerification`
fn checked(address: &Address, reply: &Value, asked: Mode) -> Result<Checked, Error> {
    let told = address.told(reply)?;
    let delivery = &reply["verifications"]["delivery"];
    let messages = messages(&delivery["errors"])?;
    let is_same = address.is_at(&told);
    let standing = if delivery["success"] == true {
        if is_same {
            Standing::Verified
        } else {
            Standing::Corrected
        }
    } else {
        let said = messages.join(" ").to_lowercase();
        let is_over = [
            "undeliverable",
            "not deliverable",
            "invalid",
            "does not exist",
        ]
        .iter()
        .any(|word| said.contains(word));
        if is_over {
            Standing::Undeliverable
        } else {
            Standing::Unverified
        }
    };
    Ok(Checked {
        mode: mode(reply, asked)?,
        standing,
        suggested: (!is_same).then_some(told),
        messages,
    })
}

/// `verificationMessages`
fn messages(errors: &Value) -> Result<Vec<String>, Error> {
    if errors.is_null() {
        return Ok(Vec::new());
    }
    let mut messages = Vec::new();
    for error in errors.as_array().ok_or(Error::Unreadable)? {
        let error = Some(error).filter(|error| !error.is_null());
        let error = error.ok_or(Error::Unreadable)?;
        let (message, code) = (super::text(error, "message")?, super::text(error, "code")?);
        if let Some(message) = some(message) {
            messages.push(match some(code) {
                Some(code) => format!("{code}: {message}"),
                None => message,
            });
        }
    }
    Ok(messages)
}

/// `normalizeOptionalText`
pub(crate) fn some(text: Option<&str>) -> Option<String> {
    let text = trim(text?);
    (!text.is_empty()).then(|| text.to_owned())
}

/// JavaScript's `trim`, which also takes a byte order mark and leaves U+0085.
pub(crate) fn trim(text: &str) -> &str {
    text.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

#[cfg(test)]
mod tests {
    use super::*;

    fn given() -> Address {
        Address {
            name: "Ada Example".into(),
            company: None,
            line1: "1 Main St".into(),
            line2: Some("Apt 2".into()),
            city: "Austin".into(),
            state: "TX".into(),
            postal_code: "78701".into(),
            country: "US".into(),
            phone: Some("5125550100".into()),
            email: None,
        }
    }

    fn reply(success: bool, errors: Value) -> Value {
        json!({
            "mode": "test",
            "name": "ADA EXAMPLE",
            "street1": "1 main st",
            "street2": "APT 2",
            "city": "AUSTIN",
            "state": "TX",
            "zip": "78701",
            "country": "US",
            "phone": null,
            "verifications": { "delivery": { "success": success, "errors": errors } },
        })
    }

    fn standing(reply: &Value) -> (Standing, bool) {
        let checked = checked(&given(), reply, Mode::Test);
        let checked = checked.unwrap_or_else(|error| panic!("{error:?}"));
        (checked.standing, checked.suggested.is_some())
    }

    #[test]
    fn an_address_is_the_same_in_capitals() {
        let reply = reply(true, json!([]));
        assert_eq!(standing(&reply), (Standing::Verified, false));
    }

    #[test]
    fn what_is_written_otherwise_is_suggested() {
        let mut reply = reply(true, Value::Null);
        reply["zip"] = "78701-1234".into();
        reply["company"] = " ".into();
        let checked = checked(&given(), &reply, Mode::Production).ok().unwrap();
        assert_eq!(checked.standing, Standing::Corrected);
        assert_eq!(checked.mode, Mode::Test);
        let suggested = checked.suggested.unwrap();
        assert_eq!(suggested.postal_code, "78701-1234");
        assert_eq!(suggested.name, "ADA EXAMPLE");
        assert_eq!(suggested.company, None);
        // What the reply leaves out stays.
        assert_eq!(suggested.phone.as_deref(), Some("5125550100"));
        // A second line is EasyPost's alone.
        reply["street2"] = Value::Null;
        reply["zip"] = "78701".into();
        assert_eq!(standing(&reply), (Standing::Corrected, true));
    }

    #[test]
    fn what_cannot_be_delivered_to_is_told_from_what_nobody_knows() {
        let of = |message: &str| json!([{ "code": "E.ADDRESS", "message": message }]);
        for (message, expected) in [
            ("Address not found", Standing::Unverified),
            ("Invalid secondary information", Standing::Undeliverable),
            ("The street does not exist", Standing::Undeliverable),
            ("Undeliverable", Standing::Undeliverable),
        ] {
            assert_eq!(standing(&reply(false, of(message))), (expected, false));
        }
        assert_eq!(
            standing(&json!({})),
            (Standing::Unverified, true),
            "a reply without a second line"
        );
        let told = json!([{ "code": " ", "message": " Slow " }, { "code": "E", "message": "" }]);
        assert_eq!(messages(&told), Ok(vec!["Slow".into()]));
        assert_eq!(messages(&of("Slow")), Ok(vec!["E.ADDRESS: Slow".into()]));
    }

    #[test]
    fn a_reply_that_says_something_else_is_none() {
        for (field, value) in [
            ("zip", json!(78701)),
            ("mode", json!("other")),
            ("verifications", json!({ "delivery": { "errors": "x" } })),
            ("verifications", json!({ "delivery": { "errors": [null] } })),
        ] {
            let mut reply = reply(true, json!([]));
            reply[field] = value;
            let checked = checked(&given(), &reply, Mode::Test);
            assert_eq!(checked.err(), Some(Error::Unreadable), "{field}");
        }
    }

    #[test]
    fn easypost_is_told_every_part() {
        let asked = given().asked().unwrap();
        let expected = json!({
            "name": "Ada Example",
            "company": null,
            "street1": "1 Main St",
            "street2": "Apt 2",
            "city": "Austin",
            "state": "TX",
            "zip": "78701",
            "country": "US",
            "phone": "5125550100",
            "email": null,
            "verify": ["delivery"],
        });
        assert_eq!(asked, expected);
        for part in [
            |it: &mut Address| it.name = " ".into(),
            |it: &mut Address| it.line1 = String::new(),
            |it: &mut Address| it.postal_code = "\u{feff}".into(),
        ] {
            let mut address = given();
            part(&mut address);
            assert!(address.asked().is_none());
        }
        let anywhere = Address {
            country: String::new(),
            ..given()
        };
        assert_eq!(anywhere.asked().unwrap()["country"], "US");
    }
}
