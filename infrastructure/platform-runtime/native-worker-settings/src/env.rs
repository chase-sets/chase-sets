//! How the TypeScript worker reads one variable. Its rules are those of JavaScript, and a setting that
//! is accepted here must mean the same there.

use crate::Refusal;

/// The variables of a process, by name.
pub struct Env<'a>(pub &'a dyn Fn(&str) -> Option<String>);

const TRUE: [&str; 4] = ["1", "true", "yes", "on"];
const FALSE: [&str; 4] = ["0", "false", "no", "off"];

impl Env<'_> {
    pub fn raw(&self, name: &str) -> Option<String> {
        (self.0)(name)
    }

    /// `getOptionalEnv`: without the spaces around it, and none if nothing is left.
    pub fn text(&self, name: &str) -> Option<String> {
        let value = self.raw(name)?;
        let value = trim(&value);
        (!value.is_empty()).then(|| value.to_owned())
    }

    pub fn text_or(&self, name: &str, default: &str) -> String {
        self.text(name).unwrap_or_else(|| default.to_owned())
    }

    /// `getBooleanEnv`
    pub fn flag(&self, name: &str, default: bool) -> Result<bool, Refusal> {
        let Some(value) = self.text(name) else {
            return Ok(default);
        };
        let value = value.to_lowercase();
        if TRUE.contains(&value.as_str()) {
            return Ok(true);
        }
        if FALSE.contains(&value.as_str()) {
            return Ok(false);
        }
        let known = [TRUE, FALSE].concat().join(", ");
        Err(Refusal(format!("{name} must be a boolean value: {known}.")))
    }

    /// `resolveEnumEnv`: one of these words, in any case. None without the variable.
    pub fn one_of<T: Copy>(&self, name: &str, allowed: &[(&str, T)]) -> Result<Option<T>, Refusal> {
        let Some(value) = self.text(name) else {
            return Ok(None);
        };
        let value = value.to_lowercase();
        if let Some((_, one)) = allowed.iter().find(|(word, _)| *word == value) {
            return Ok(Some(*one));
        }
        let words: Vec<_> = allowed.iter().map(|(word, _)| *word).collect();
        let words = words.join(", ");
        Err(Refusal(format!("{name} must be one of: {words}.")))
    }

    /// `getOptionalPositiveNumberEnv`: none switches off what it is for. A variable that is there and
    /// empty is a zero.
    pub fn positive_or_off(&self, name: &str, default: f64) -> Option<f64> {
        let value = self.raw(name).map_or(default, |value| number(&value));
        (value.is_finite() && value > 0.0).then_some(value)
    }

    /// `getPositiveNumberEnv`
    pub fn positive(&self, name: &str, default: f64) -> f64 {
        self.positive_or_off(name, default).unwrap_or(default)
    }

    /// `getNonNegativeNumberEnv`: a whole number.
    pub fn count(&self, name: &str, default: f64) -> f64 {
        match self.text(name).map(|value| number(&value)) {
            Some(value) if value.is_finite() && value >= 0.0 => value.floor(),
            _ => default,
        }
    }

    /// The parts between commas that say something.
    pub fn list(&self, name: &str) -> Vec<String> {
        let value = self.raw(name).unwrap_or_default();
        let parts = value.split(',').map(trim).filter(|part| !part.is_empty());
        parts.map(str::to_owned).collect()
    }

    /// The same without repeats and in order.
    pub fn set(&self, name: &str) -> Vec<String> {
        let mut parts = self.list(name);
        parts.sort();
        parts.dedup();
        parts
    }
}

/// `String.prototype.trim`
pub(crate) fn trim(text: &str) -> &str {
    text.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

/// `Number` of a text. Not a number is NaN, as there.
fn number(text: &str) -> f64 {
    let text = trim(text);
    if text.is_empty() {
        return 0.0;
    }
    let radix = |digits: &str, radix: u32| {
        let digits = digits.chars().map(|digit| digit.to_digit(radix));
        let mut value = None;
        for digit in digits {
            let Some(digit) = digit else { return f64::NAN };
            value = Some(value.unwrap_or(0.0) * f64::from(radix) + f64::from(digit));
        }
        value.unwrap_or(f64::NAN)
    };
    match text.get(..2) {
        Some("0x" | "0X") => return radix(&text[2..], 16),
        Some("0o" | "0O") => return radix(&text[2..], 8),
        Some("0b" | "0B") => return radix(&text[2..], 2),
        _ => {}
    }
    match text.strip_prefix(['+', '-']).unwrap_or(text) {
        "Infinity" if text.starts_with('-') => f64::NEG_INFINITY,
        "Infinity" => f64::INFINITY,
        // Rust also reads words such as `inf`, which JavaScript does not.
        rest if rest
            .bytes()
            .all(|b| b.is_ascii_digit() || b".eE+-".contains(&b)) =>
        {
            text.parse().unwrap_or(f64::NAN)
        }
        _ => f64::NAN,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_number_is_what_javascript_reads() {
        for (text, value) in [
            ("", 0.0),
            (" \u{feff}7\n", 7.0),
            ("0x1F", 31.0),
            ("0b101", 5.0),
            ("0o17", 15.0),
            ("1e3", 1000.0),
            (".5", 0.5),
            ("5.", 5.0),
            ("+2", 2.0),
            ("-0.25", -0.25),
            ("Infinity", f64::INFINITY),
            ("-Infinity", f64::NEG_INFINITY),
        ] {
            assert_eq!(number(text), value, "{text}");
        }
        for text in [
            "x", "1 2", "1_000", "inf", "NaN", "-0x1", "0x", "0b2", ".", "e5", "5s", "\u{85}1",
        ] {
            assert!(number(text).is_nan(), "{text}");
        }
    }
}
