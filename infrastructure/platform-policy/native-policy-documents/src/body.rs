//! What a change is asked for with, read as JavaScript reads it.

use crate::{Stop, instant::instant};
use chase_sets_api_mounts::{Answer, Body, Failed, coerce};
use chase_sets_projection_runner::js;
use serde_json::Value;

/// What JavaScript says of a value that cannot become a text.
pub const NO_TEXT: &str = "Cannot convert object to primitive value";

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

/// What is said of a window that is none.
pub struct Words {
    pub from: &'static str,
    pub until: &'static str,
    pub order: &'static str,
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
    /// From `effectiveFrom`, or `otherwise` where a body has no such text, to `effectiveUntil`.
    pub fn read(body: Fields<'_>, otherwise: &str, words: &Words) -> Result<Self, Stop> {
        let text = |name| body.get(name).and_then(Value::as_str);
        let from = text("effectiveFrom").unwrap_or(otherwise);
        let until = text("effectiveUntil").filter(|until| !js::trim(until).is_empty());
        let begins = instant(from).ok_or_else(|| Stop::refused(words.from))?;
        let ends = until.map(|until| instant(until).ok_or_else(|| Stop::refused(words.until)));
        let ends = ends.transpose()?;
        if ends.is_some_and(|ends| ends <= begins) {
            return Err(Stop::refused(words.order));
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
        let words = Words {
            from: "no beginning",
            until: "no end",
            order: "no time between",
        };
        let read = |from: Value, until: Value, otherwise| {
            let body = json!({ "effectiveFrom": from, "effectiveUntil": until });
            Window::read(
                Fields::of(&body, "effectiveFrom").unwrap(),
                otherwise,
                &words,
            )
        };
        let window = |from, until| read(from, until, "");
        for wrong in [json!(null), json!(2026), json!(""), json!("2026")] {
            assert_eq!(told(window(wrong, json!("x"))), words.from);
        }
        for (from, kept) in [
            (json!(null), "2025-01-01"),
            (json!(2026), "2025-01-01"),
            (json!("2026-01-01"), "2026-01-01"),
        ] {
            assert_eq!(read(from, json!(null), "2025-01-01").unwrap().from, kept);
        }
        assert_eq!(told(read(json!(""), json!(null), "2025-01-01")), words.from);
        let begun = || json!("2026-01-01");
        assert_eq!(told(window(begun(), json!("soon"))), words.until);
        for early in ["2026-01-01T00:00", "2025-12-31"] {
            assert_eq!(told(window(begun(), json!(early))), words.order);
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
}
