//! What a change is asked for, and what each part of it has to be: `common.ts`.

use crate::{changes::Stop, instant::instant};
use chase_sets_api_mounts::{Answer, Body, Failed, coerce, money};
use chase_sets_projection_runner::js;
use serde_json::Value;

/// What JavaScript says of a value that cannot become a text.
const NO_TEXT: &str = "Cannot convert object to primitive value";

/// The JSON of a request, or what to answer instead. One that is not JSON fails, as in the TypeScript.
pub async fn read(body: Body) -> Result<Result<Value, Answer>, Failed> {
    let bytes = match body.read().await {
        Ok(bytes) => bytes,
        Err(refused) => return Ok(Err(refused)),
    };
    let body = coerce::parse(&bytes).ok_or_else(|| Failed("a body that is not JSON".into()))?;
    Ok(Ok(body))
}

/// One object of a body. Any other value but null has no fields.
#[derive(Clone, Copy)]
pub struct Fields<'a>(&'a Value);

impl<'a> Fields<'a> {
    /// `first` is the field that is looked at first, which null does not have.
    pub fn of(value: &'a Value, first: &str) -> Result<Self, Stop> {
        if value.is_null() {
            let told = format!("Cannot read properties of null (reading '{first}')");
            return Err(Stop::Refused(told));
        }
        Ok(Self(value))
    }

    pub fn get(self, name: &str) -> Option<&'a Value> {
        self.0.get(name)
    }

    /// `String(value ?? "")`
    pub fn text(self, name: &str) -> Result<String, Stop> {
        coerce::text(self.get(name)).ok_or_else(|| Stop::refused(NO_TEXT))
    }

    /// `Number(value)`
    pub fn number(self, name: &str) -> Result<f64, Stop> {
        let number = self.get(name).map_or(Some(f64::NAN), coerce::number);
        number.ok_or_else(|| Stop::refused(NO_TEXT))
    }

    fn list(self, name: &str) -> Option<&'a Vec<Value>> {
        self.get(name).and_then(Value::as_array)
    }

    /// What `one` makes of each item of a list, or null where there is none.
    pub fn each(
        self,
        name: &str,
        one: impl Fn(&'a Value) -> Result<Value, Stop>,
    ) -> Result<Value, Stop> {
        let made = self.list(name).map(|items| items.iter().map(one).collect());
        Ok(made.transpose()?.map_or(Value::Null, Value::Array))
    }
}

/// When something holds. The texts are stored as they were given.
#[derive(Clone, Debug, PartialEq)]
pub struct Window {
    pub from: String,
    pub until: Option<String>,
    pub begins: i64,
    pub ends: Option<i64>,
}

impl Window {
    pub fn read(body: Fields<'_>) -> Result<Self, Stop> {
        let text = |name| body.get(name).and_then(Value::as_str);
        let from = text("effectiveFrom").unwrap_or_default();
        let until = text("effectiveUntil").filter(|until| !js::trim(until).is_empty());
        let begins = instant(from)
            .ok_or_else(|| Stop::refused("Effective from must be an ISO timestamp."))?;
        let ends = until.map(|until| {
            instant(until).ok_or_else(|| Stop::refused("Effective until must be an ISO timestamp."))
        });
        let ends = ends.transpose()?;
        if ends.is_some_and(|ends| ends <= begins) {
            return Err(Stop::refused(
                "Effective until must be after Effective from.",
            ));
        }
        Ok(Self {
            from: from.to_owned(),
            until: until.map(str::to_owned),
            begins,
            ends,
        })
    }

    /// Whether another one, from its beginning to its end, holds at a moment this one does.
    pub fn meets(&self, begins: i64, ends: Option<i64>) -> bool {
        self.ends.is_none_or(|own| begins < own) && ends.is_none_or(|end| self.begins < end)
    }
}

pub fn label(text: &str) -> Result<String, Stop> {
    let label = js::trim(text);
    if label.is_empty() {
        return Err(Stop::refused("Label is required."));
    }
    Ok(label.to_owned())
}

/// A share in basis points: `normalizePercentageBps`.
pub fn share(number: f64, field: &str) -> Result<i64, Stop> {
    let wrong = if number.fract() != 0.0 {
        "must be a whole number of basis points."
    } else if number < 0.0 {
        "must be zero or greater."
    } else if number > 10_000.0 {
        "cannot exceed 10000 basis points."
    } else {
        return Ok(number as i64);
    };
    Err(Stop::Refused(format!("{field} {wrong}")))
}

/// An amount in cents, which may be nothing: `normalizeMoneyAmount` with `allowZero`.
pub fn amount(text: &str, field: &str) -> Result<i64, Stop> {
    let text = js::trim(text);
    money::cents(text)
        .filter(|_| !text.starts_with('-'))
        .ok_or_else(|| Stop::Refused(format!("{field} must be a valid decimal.")))
}

/// Whether it is in force.
pub fn is_active(status: &str) -> Result<bool, Stop> {
    match status {
        "active" => Ok(true),
        "inactive" => Ok(false),
        _ => Err(Stop::refused("Status must be active or inactive.")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn told<T: std::fmt::Debug>(answer: Result<T, Stop>) -> String {
        match answer {
            Err(Stop::Refused(message)) => message,
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_field_is_read_as_in_javascript() {
        let body =
            json!({ "a": null, "b": [1, 2], "c": { "toString": 1 }, "d": " 7 ", "e": [null] });
        let body = Fields::of(&body, "a").unwrap();
        let text = |name| body.text(name).unwrap();
        assert_eq!([text("a"), text("b"), text("none")], ["", "1,2", ""]);
        assert_eq!(
            [body.number("a").unwrap(), body.number("d").unwrap()],
            [0.0, 7.0]
        );
        assert!(body.number("none").unwrap().is_nan());
        assert_eq!(told(body.text("c")), NO_TEXT);
        assert_eq!(told(body.number("c")), NO_TEXT);
        let first = |item| Ok(Fields::of(item, "x")?.text("y")?.into());
        assert_eq!(body.each("none", first).unwrap(), Value::Null);
        assert_eq!(body.each("b", first).unwrap(), json!(["", ""]));
        let nothing = "Cannot read properties of null (reading 'x')";
        assert_eq!(told(body.each("e", first)), nothing);
        assert!(
            Fields::of(&json!("text"), "x")
                .unwrap()
                .get("length")
                .is_none()
        );
    }

    #[test]
    fn something_holds_from_one_time_to_a_later_one() {
        let window = |from: Value, until: Value| {
            let body = json!({ "effectiveFrom": from, "effectiveUntil": until });
            Window::read(Fields::of(&body, "effectiveFrom").unwrap())
        };
        let from = "Effective from must be an ISO timestamp.";
        for wrong in [json!(null), json!(2026), json!(""), json!("2026")] {
            assert_eq!(told(window(wrong, json!("x"))), from);
        }
        let begun = || json!("2026-01-01");
        let until = "Effective until must be an ISO timestamp.";
        assert_eq!(told(window(begun(), json!("soon"))), until);
        let after = "Effective until must be after Effective from.";
        for early in ["2026-01-01T00:00", "2025-12-31"] {
            assert_eq!(told(window(begun(), json!(early))), after);
        }
        for open in [json!(null), json!(" \t"), json!(5)] {
            let window = window(begun(), open).unwrap();
            assert_eq!((window.until, window.ends), (None, None));
        }
        let year = window(begun(), json!("2027-01-01T00:00+02:00")).unwrap();
        assert_eq!(year.until.as_deref(), Some("2027-01-01T00:00+02:00"));
        let (begins, ends) = (year.begins, year.ends.unwrap());
        for (from, until, meets) in [
            (begins - 5, Some(begins), false),
            (begins - 5, Some(begins + 1), true),
            (begins - 5, None, true),
            (ends - 1, Some(ends + 1), true),
            (ends, None, false),
        ] {
            assert_eq!(year.meets(from, until), meets, "{from} {until:?}");
        }
    }

    #[test]
    fn each_part_has_to_be_what_it_is() {
        assert_eq!(label(" \u{feff}Fees ").unwrap(), "Fees");
        assert_eq!(told(label(" ")), "Label is required.");
        assert_eq!(
            (share(0.0, "It").unwrap(), share(1e4, "It").unwrap()),
            (0, 10_000)
        );
        for (number, wrong) in [
            (f64::NAN, "It must be a whole number of basis points."),
            (f64::INFINITY, "It must be a whole number of basis points."),
            (0.5, "It must be a whole number of basis points."),
            (-1.0, "It must be zero or greater."),
            (10_001.0, "It cannot exceed 10000 basis points."),
        ] {
            assert_eq!(told(share(number, "It")), wrong);
        }
        for (text, cents) in [(" 0 ", 0), ("0.5", 50), ("0009.99", 999)] {
            assert_eq!(amount(text, "It").unwrap(), cents);
        }
        for text in ["", "-0", "-1", "1.234", "1,5", "10000000000"] {
            assert_eq!(
                told(amount(text, "It")),
                "It must be a valid decimal.",
                "{text}"
            );
        }
        assert_eq!(
            (is_active("active").unwrap(), is_active("inactive").unwrap()),
            (true, false)
        );
        assert_eq!(
            told(is_active("Active")),
            "Status must be active or inactive."
        );
    }
}
