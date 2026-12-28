//! Localized text, as `contracts/localization/core.ts` keeps it: one trimmed text for each locale,
//! and none that is blank.

use crate::{Refused, must, order};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};

/// `coerceLocalizedTextMap`: a text is the English one, an object has its texts in `values`, and
/// anything else has none.
pub fn localized(given: Option<&Value>) -> Result<Value, Refused> {
    match given {
        Some(Value::String(text)) => normalized([("en", text.as_str())]),
        Some(Value::Object(map)) => match map.get("values") {
            Some(Value::Object(values)) => {
                let texts = values.iter();
                normalized(
                    texts.filter_map(|(locale, text)| Some((locale.as_str(), text.as_str()?))),
                )
            }
            // The places of a list are its keys, and none of them is a locale.
            Some(Value::Array(texts)) => {
                let texts = texts.iter().filter_map(Value::as_str);
                normalized(texts.map(|text| ("0", text)))
            }
            _ => normalized([]),
        },
        _ => normalized([]),
    }
}

/// `coerceOptionLabel`: also a list of `{ locale, value }`, of which the last for a locale counts,
/// even a blank one.
pub fn label(given: Option<&Value>) -> Result<Value, Refused> {
    let Some(Value::Array(entries)) = given else {
        return localized(given);
    };
    let mut values = Map::new();
    for entry in entries {
        let member = |name| entry.get(name).filter(|value| value.is_string());
        if let (Some(Value::String(locale)), Some(text)) = (member("locale"), member("value")) {
            values.insert(locale.clone(), text.clone());
        }
    }
    localized(Some(&json!({ "values": values })))
}

/// The same text, which has to have English.
pub fn with_english(text: Value) -> Result<Value, Refused> {
    let has_english = text["values"].get("en").is_some();
    must(has_english, "Localized text maps require an English value.")?;
    Ok(text)
}

/// `normalizeKey`: a key is written in small letters. `told` is what a caller reads about a blank one.
pub fn key(written: &str, told: &str) -> Result<String, Refused> {
    let key = js::trim(written).to_lowercase();
    must(!key.is_empty(), told)?;
    Ok(key)
}

/// `toLocalizedTextMap` of the text `name` of an item: an object that has a `defaultLocale` and
/// texts in `values` is taken as it is, and a text is the English one. Nothing is a blank text.
pub fn of_item(given: Option<&Value>, name: &str) -> Result<Value, Refused> {
    let text = match given {
        Some(Value::Object(map))
            if map.contains_key("defaultLocale") && map.contains_key("values") =>
        {
            let texts = map["values"].as_object();
            let are_texts = texts.is_some_and(|texts| texts.values().all(Value::is_string));
            let told = format!("{name}.values must hold a text for each locale.");
            return must(are_texts, &told).map(|()| map.clone().into());
        }
        Some(Value::String(text)) => text.as_str(),
        None | Some(Value::Null) => "",
        Some(_) => {
            let told = format!("{name} must be text, or a defaultLocale with values.");
            return Err(Refused(told));
        }
    };
    Ok(json!({ "defaultLocale": "en", "values": { "en": text } }))
}

/// `normalizeLocalizedTextMap` of such a map. Here a locale is looked at even if its text is blank.
pub fn written(map: &Value) -> Result<Value, Refused> {
    must(
        map["defaultLocale"] == "en",
        "Localized text maps currently require English as the default locale.",
    )?;
    let told = || Refused("Localized text maps hold a text for each locale.".into());
    let values = map["values"].as_object().ok_or_else(told)?;
    let texts = values.iter().map(|(locale, text)| {
        self::locale(locale)?;
        Ok((locale.as_str(), text.as_str().ok_or_else(told)?))
    });
    normalized(texts.collect::<Result<Vec<_>, Refused>>()?)
}

/// Of two locales that are written differently and mean the same, the last one counts.
fn normalized<'a>(texts: impl IntoIterator<Item = (&'a str, &'a str)>) -> Result<Value, Refused> {
    let mut kept: Vec<(String, &str)> = Vec::new();
    for (locale, text) in texts {
        let text = js::trim(text);
        if text.is_empty() {
            continue;
        }
        let locale = self::locale(locale)?;
        kept.retain(|(other, _)| *other != locale);
        kept.push((locale, text));
    }
    kept.sort_by(|(left, _), (right, _)| order::compare(left, right));
    let values: Map<String, Value> = kept
        .into_iter()
        .map(|(locale, text)| (locale, text.into()))
        .collect();
    Ok(json!({ "defaultLocale": "en", "values": values }))
}

/// `normalizeLocaleCode`. A letter outside ASCII is in no locale.
pub fn locale(written: &str) -> Result<String, Refused> {
    let written = js::trim(written);
    must(!written.is_empty(), "Locale codes are required.")?;
    must(
        !written.eq_ignore_ascii_case("jp"),
        r#"Use the BCP 47 language code "ja" for Japanese."#,
    )?;
    let mut parts = written.split('-');
    let language = parts.next().unwrap_or_default().to_ascii_lowercase();
    let mut is_one =
        (2..=3).contains(&language.len()) && language.bytes().all(|byte| byte.is_ascii_lowercase());
    let mut locale = language;
    for (at, part) in parts.enumerate() {
        is_one &=
            (2..=8).contains(&part.len()) && part.bytes().all(|byte| byte.is_ascii_alphanumeric());
        let mut part = part.to_ascii_lowercase();
        match part.len() {
            2 => part.make_ascii_uppercase(),
            4 if at == 0 && is_one => part[..1].make_ascii_uppercase(),
            _ => {}
        }
        locale = format!("{locale}-{part}");
    }
    must(is_one, "Locale codes must be valid BCP 47 language tags.")?;
    Ok(locale)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn told(given: Value) -> String {
        localized(Some(&given)).unwrap_err().0
    }

    fn values(given: Value) -> String {
        let text = localized(Some(&given)).unwrap();
        assert_eq!(text["defaultLocale"], "en");
        text["values"].to_string()
    }

    #[test]
    fn a_text_is_the_english_one_and_a_map_keeps_what_is_not_blank() {
        assert_eq!(values(json!(" Size ")), r#"{"en":"Size"}"#);
        assert_eq!(values(json!(" ")), "{}");
        let map = json!({ "defaultLocale": "ja", "values": {
            "zh-hk": "e", "ZH-hans-cn": " d ", " EN ": "a", "ja": "\u{feff}", "no such": " ", "de": 7, "en-us": "b",
        }});
        assert_eq!(
            values(map),
            r#"{"en":"a","en-US":"b","zh-Hans-CN":"d","zh-HK":"e"}"#
        );
        for none in [
            json!(null),
            json!(7),
            json!([]),
            json!({}),
            json!({ "values": "a" }),
        ] {
            assert_eq!(values(none), "{}");
        }
        assert_eq!(localized(None).unwrap()["values"], json!({}));
    }

    #[test]
    fn of_two_ways_to_write_a_locale_the_last_one_counts() {
        assert_eq!(
            values(json!({ "values": { "EN": "a", "en": "b" } })),
            r#"{"en":"b"}"#
        );
        assert_eq!(
            values(json!({ "values": { "en": "b", "EN": "a" } })),
            r#"{"en":"a"}"#
        );
        assert_eq!(
            values(json!({ "values": { "en": "b", "EN": " " } })),
            r#"{"en":"b"}"#
        );
    }

    #[test]
    fn a_locale_is_a_language_tag() {
        for (written, locale) in [
            ("fil", "fil"),
            ("es-419", "es-419"),
            ("sr-LATN-rs", "sr-Latn-RS"),
            ("de-de-1996", "de-DE-1996"),
            ("en-US-LATN", "en-US-latn"),
            ("sl-1abc", "sl-1abc"),
        ] {
            assert_eq!(super::locale(written).unwrap(), locale);
        }
        let refused = |locale: &str| told(json!({ "values": { locale: "a" } }));
        assert_eq!(refused(" "), "Locale codes are required.");
        assert_eq!(
            refused("Jp"),
            r#"Use the BCP 47 language code "ja" for Japanese."#
        );
        for none in [
            "e",
            "engl",
            "en-",
            "en-a",
            "en-abcdefghi",
            "en_US",
            "e1",
            "\u{212a}o",
            "en-\u{e9}abc",
            "en-ab c",
        ] {
            assert_eq!(
                refused(none),
                "Locale codes must be valid BCP 47 language tags.",
                "{none}"
            );
        }
        assert_eq!(
            told(json!({ "values": ["a"] })),
            "Locale codes must be valid BCP 47 language tags."
        );
    }

    #[test]
    fn a_text_of_an_item_is_a_whole_map_or_text() {
        let map = |values: Value| json!({ "defaultLocale": 7, "values": values, "more": 1 });
        let read = |given: Option<Value>| of_item(given.as_ref(), "title");
        for whole in [map(json!({})), map(json!({ "no such": " " }))] {
            assert_eq!(read(Some(whole.clone())).unwrap(), whole);
        }
        for values in [
            json!(null),
            json!("a"),
            json!(["a"]),
            json!({ "en": "a", "ja": null }),
        ] {
            assert_eq!(
                read(Some(map(values))).unwrap_err().0,
                "title.values must hold a text for each locale."
            );
        }
        for (given, english) in [
            (Some(json!(" a ")), " a "),
            (Some(json!(null)), ""),
            (None, ""),
        ] {
            assert_eq!(read(given).unwrap()["values"], json!({ "en": english }));
        }
        for given in [
            json!(1),
            json!(false),
            json!(["a"]),
            json!({}),
            json!({ "values": { "en": "a" } }),
            json!({ "defaultLocale": "en" }),
        ] {
            assert_eq!(
                read(Some(given)).unwrap_err().0,
                "title must be text, or a defaultLocale with values."
            );
        }
    }

    #[test]
    fn a_whole_map_is_english_and_holds_texts_of_locales() {
        let write = |default: &str, values: Value| {
            written(&json!({ "defaultLocale": default, "values": values }))
        };
        let kept = write(
            "en",
            json!({ "en": "a", "JA": " b ", "de": " ", "EN": "c" }),
        )
        .unwrap();
        assert_eq!(kept["values"].to_string(), r#"{"en":"c","ja":"b"}"#);
        let refused = |default, values| write(default, values).unwrap_err().0;
        assert_eq!(
            refused("ja", json!(null)),
            "Localized text maps currently require English as the default locale."
        );
        for values in [json!(null), json!("a"), json!(["a"]), json!({ "en": 7 })] {
            assert_eq!(
                refused("en", values),
                "Localized text maps hold a text for each locale."
            );
        }
        assert_eq!(
            refused("en", json!({ "en": "a", "no such": " " })),
            "Locale codes must be valid BCP 47 language tags."
        );
    }

    #[test]
    fn a_label_may_be_a_list_of_locales() {
        let list = json!([
            { "locale": "en", "value": "a" }, { "locale": "ja", "value": "b" }, { "locale": "ja", "value": " " },
            { "locale": "de" }, null, 7, { "locale": "EN", "value": "c" },
        ]);
        assert_eq!(
            label(Some(&list)).unwrap()["values"].to_string(),
            r#"{"en":"c"}"#
        );
        assert_eq!(
            label(Some(&json!("a"))).unwrap()["values"],
            json!({ "en": "a" })
        );
    }

    #[test]
    fn a_key_is_small_and_not_blank() {
        assert_eq!(key("\u{feff} Card Set\n", "x").unwrap(), "card set");
        assert_eq!(
            key(" ", "Keys are required.").unwrap_err().0,
            "Keys are required."
        );
    }

    #[test]
    fn english_is_asked_for_apart() {
        let german = localized(Some(&json!({ "values": { "de": "a", "en-US": "b" } }))).unwrap();
        let refused = with_english(german).unwrap_err();
        assert_eq!(refused.0, "Localized text maps require an English value.");
        assert!(with_english(localized(Some(&json!("a"))).unwrap()).is_ok());
    }
}
