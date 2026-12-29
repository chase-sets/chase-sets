//! What each part of a change has to be: `common.ts`.

use chase_sets_api_mounts::money;
use chase_sets_policy_documents::{
    Stop,
    body::{Fields, Window, Words},
};
use chase_sets_projection_runner::js;

/// What is said of a time a change may not begin or end at.
const WORDS: Words = Words {
    from: "Effective from must be an ISO timestamp.",
    until: "Effective until must be an ISO timestamp.",
    order: "Effective until must be after Effective from.",
};

/// When what a body asks for holds. It has to say from when.
pub fn window(body: Fields<'_>) -> Result<Window, Stop> {
    Window::read(body, "", &WORDS)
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
    fn a_change_says_from_when_it_holds() {
        let read = |body| window(Fields::of(&body, "effectiveFrom").unwrap());
        assert_eq!(told(read(json!({}))), WORDS.from);
        let ends = |until| json!({ "effectiveFrom": "2026-01-01", "effectiveUntil": until });
        assert_eq!(told(read(ends("soon"))), WORDS.until);
        assert_eq!(told(read(ends("2026-01-01"))), WORDS.order);
        assert!(read(ends("2026-01-02")).is_ok());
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
