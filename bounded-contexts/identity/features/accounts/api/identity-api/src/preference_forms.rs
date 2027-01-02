//! The one form there is of a language and of a time zone, as `Intl` of the TypeScript API's Node writes it:
//! `normalizeLocale` and `normalizeTimeZone`.
//!
//! What is stored in another form than Node's makes the TypeScript API refuse the whole history, so what may differ is
//! left to it. `native-forms.test.ts` writes both files beside this from that Node.

use chase_sets_projection_runner::js;
use icu_locale::{Locale, LocaleCanonicalizer};
use std::{collections::HashMap, sync::LazyLock};

/// What came of a text somebody gave.
#[derive(Debug, Eq, PartialEq)]
pub enum Form {
    Is(String),
    /// It is no language, or no time zone.
    Nothing,
    /// The form of it is not known here.
    Elsewhere,
}

/// Codes whose form Node and ICU4X don't agree on. They are old or seldom used; `sgn` is for sign languages.
const OTHERWISE: [&str; 7] = ["bh", "fat", "jaw", "mrd", "sgn", "shl", "yol"];
/// Parts of a tag the two write differently, as they do some of what follows a part of one letter.
const PARTS: [&str; 2] = ["lojban", "posix"];

pub fn language(given: &str) -> Form {
    let text = js::trim(given);
    // Node leaves this one as it is, and makes `ak` of it in capitals or with anything behind it.
    if text == "tw" {
        return Form::Is(text.into());
    }
    let is_written = |byte: u8| byte.is_ascii_alphanumeric() || byte == b'-';
    if !text.bytes().all(is_written) {
        return Form::Nothing;
    }
    let parts: Vec<String> = text.split('-').map(str::to_ascii_lowercase).collect();
    let first = &parts[0];
    let is_long = (5..=8).contains(&first.len()) && first.bytes().all(|it| it.is_ascii_lowercase());
    let is_other = |part: &String| part.len() == 1 || PARTS.contains(&part.as_str());
    if is_long || OTHERWISE.contains(&first.as_str()) || parts.iter().any(is_other) {
        return Form::Elsewhere;
    }
    let Ok(mut locale) = Locale::try_from_str(text) else {
        return Form::Nothing;
    };
    // Made for each request: it only points at what is compiled in, and may not be shared between threads.
    LocaleCanonicalizer::new_extended().canonicalize(&mut locale);
    Form::Is(locale.to_string())
}

/// Each name of a time zone in small letters, with its form.
static ZONES: LazyLock<HashMap<String, String>> = LazyLock::new(|| {
    let said: HashMap<String, Vec<String>> =
        serde_json::from_str(include_str!("preference_forms/time-zones.json")).unwrap_or_default();
    let mut zones = HashMap::new();
    for (form, names) in said {
        for name in names.iter().chain([&form]) {
            zones.insert(name.to_ascii_lowercase(), form.clone());
        }
    }
    zones
});

pub fn time_zone(given: &str) -> Form {
    let text = js::trim(given);
    let named = ZONES.get(&text.to_ascii_lowercase()).cloned();
    named
        .or_else(|| offset(text))
        .map_or(Form::Nothing, Form::Is)
}

/// A zone that is only so far from UTC: `+05:30`, `+0530` or `+05`.
fn offset(text: &str) -> Option<String> {
    let mut rest = text.chars();
    let sign = match rest.next()? {
        '+' => '+',
        '-' | '\u{2212}' => '-',
        _ => return None,
    };
    let (hours, minutes) = match rest.as_str().as_bytes() {
        [a, b] => ([*a, *b], *b"00"),
        [a, b, c, d] | [a, b, b':', c, d] => ([*a, *b], [*c, *d]),
        _ => return None,
    };
    let is_below = |[tens, ones]: [u8; 2], most: u8| {
        tens.is_ascii_digit() && ones.is_ascii_digit() && (tens - b'0') * 10 + (ones - b'0') < most
    };
    if !is_below(hours, 24) || !is_below(minutes, 60) {
        return None;
    }
    let sign = if hours == *b"00" && minutes == *b"00" {
        '+'
    } else {
        sign
    };
    let digits = |two: [u8; 2]| two.map(char::from).iter().collect::<String>();
    Some(format!("{sign}{}:{}", digits(hours), digits(minutes)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Map, Value};

    fn told(part: &str) -> Map<String, Value> {
        let all: Value =
            serde_json::from_str(include_str!("preference_forms/languages.json")).unwrap();
        all[part].as_object().unwrap().clone()
    }

    fn assert_is(tag: &str, form: &Value) {
        let found = language(tag);
        let is = form
            .as_str()
            .map_or(Form::Nothing, |form| Form::Is(form.into()));
        assert!(
            found == Form::Elsewhere || found == is,
            "{tag}: {found:?}, not {is:?}"
        );
    }

    #[test]
    fn a_language_has_the_form_node_gives_it() {
        let codes = told("codes");
        assert!(codes.len() > 400);
        let letters = || (b'a'..=b'z').map(char::from);
        let mut left = Vec::new();
        for first in letters() {
            for second in letters() {
                for third in std::iter::once(None).chain(letters().map(Some)) {
                    let code: String = [Some(first), Some(second), third]
                        .into_iter()
                        .flatten()
                        .collect();
                    let own = Value::from(code.as_str());
                    assert_is(&code, codes.get(&code).unwrap_or(&own));
                    if language(&code) == Form::Elsewhere {
                        left.push(code);
                    }
                }
            }
        }
        left.sort();
        assert_eq!(left, OTHERWISE);
    }

    #[test]
    fn a_region_has_the_form_node_gives_it() {
        let moved = told("regions");
        assert_eq!(moved["ru-SU"], "ru-RU");
        let letters = || (b'A'..=b'Z').map(char::from);
        let named =
            letters().flat_map(|first| letters().map(move |second| format!("{first}{second}")));
        for region in named.chain((0..1000).map(|n| format!("{n:03}"))) {
            for tag in [format!("en-{region}"), format!("ru-{region}")] {
                let own = Value::from(tag.as_str());
                assert_is(&tag, moved.get(&tag).unwrap_or(&own));
                assert_ne!(language(&tag), Form::Elsewhere, "{tag}");
            }
        }
    }

    #[test]
    fn a_whole_tag_has_the_form_node_gives_it() {
        for (tag, form) in told("tags") {
            assert_is(&tag, &form);
            assert_ne!(language(&tag), Form::Elsewhere, "{tag}");
        }
        assert_eq!(language("\u{a0} en-us\n"), Form::Is("en-US".into()));
        assert_eq!(language(" "), Form::Nothing);
    }

    #[test]
    fn what_the_two_write_differently_is_left() {
        for tag in [
            "en-u-ca-islamicc",
            "de-x-mine",
            "i-klingon",
            "art-lojban",
            "en-US-POSIX",
            "english",
            "sgn-NO",
            "Jaw-ID",
            "a",
        ] {
            assert_eq!(language(tag), Form::Elsewhere, "{tag}");
        }
    }

    #[test]
    fn a_time_zone_has_one_form() {
        assert!(ZONES.len() > 600);
        for form in ZONES.values() {
            assert_eq!(time_zone(form), Form::Is(form.clone()));
        }
        for (given, form) in [
            ("Asia/Kolkata", "Asia/Calcutta"),
            (" america/chicago ", "America/Chicago"),
            ("us/PACIFIC", "America/Los_Angeles"),
            ("gmt", "UTC"),
            ("Etc/GMT+5", "Etc/GMT+5"),
            ("+05:30", "+05:30"),
            ("+0530", "+05:30"),
            ("-05", "-05:00"),
            ("\u{2212}05:30", "-05:30"),
            ("-00:00", "+00:00"),
            ("+23:59", "+23:59"),
        ] {
            assert_eq!(time_zone(given), Form::Is(form.into()), "{given}");
        }
        for given in [
            "",
            " ",
            "Nowhere/Land",
            "GMT+5",
            "+24:00",
            "+05:60",
            "+5",
            "+05:3",
            "+05:30:00",
            "05:30",
            "+0\u{e9}",
            "Etc/Unknown",
        ] {
            assert_eq!(time_zone(given), Form::Nothing, "{given}");
        }
    }
}
