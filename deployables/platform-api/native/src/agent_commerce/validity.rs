//! Whether a document is an agent platform's profile: `validProfile` of `ucp-profile-resolver.ts`.

use chase_sets_projection_runner::js;
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashSet};
use url::Url;

type Fields = Map<String, Value>;

/// The profile in a document's bytes. Bytes that are no text are replaced, as in JavaScript.
pub fn read(document: &[u8]) -> Option<Value> {
    let profile = serde_json::from_str(&String::from_utf8_lossy(document)).ok()?;
    is_profile(&profile).then_some(profile)
}

pub fn is_profile(profile: &Value) -> bool {
    let Some(ucp) = profile["ucp"].as_object() else {
        return false;
    };
    let is_order = |order: &Value| {
        let texts = |order: &Value| {
            order
                .as_array()
                .is_some_and(|keys| keys.iter().all(Value::is_string))
        };
        order
            .as_object()
            .is_some_and(|orders| orders.values().all(texts))
    };
    let are_keys = |keys: &Value| {
        keys.as_array()
            .is_some_and(|keys| keys.iter().all(is_public_key))
    };
    ucp.get("version").is_some_and(is_version)
        && ucp
            .get("services")
            .is_some_and(|told| is_registry(told, is_service))
        && ucp
            .get("payment_handlers")
            .is_some_and(|told| is_registry(told, is_payment))
        && may(ucp, "request_constraints", |told| is_constraint(told, true))
        && may(ucp, "status", |told| told == "success" || told == "error")
        && may(ucp, "map_order", is_order)
        && may(ucp, "capabilities", |told| is_registry(told, is_capability))
        && may(
            profile.as_object().expect("it has a member"),
            "keys",
            are_keys,
        )
}

/// Whether a member is as it should be, or not there. `null` is there.
fn may(fields: &Fields, name: &str, is_right: impl Fn(&Value) -> bool) -> bool {
    fields.get(name).is_none_or(is_right)
}

/// `/^\d{4}-\d{2}-\d{2}$/`
fn is_version(value: &Value) -> bool {
    let is_right = |(at, byte): (usize, u8)| match at {
        4 | 7 => byte == b'-',
        _ => byte.is_ascii_digit(),
    };
    let text = value.as_str().unwrap_or_default();
    text.len() == 10 && text.bytes().enumerate().all(is_right)
}

fn is_uri(value: &Value) -> bool {
    value.as_str().is_some_and(|text| Url::parse(text).is_ok())
}

/// `reverseDomainName`: `com.example.thing`.
fn is_reverse_domain(name: &str) -> bool {
    let ends = |label: &str, may_end: fn(char) -> bool| {
        label.starts_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit())
            && label.ends_with(may_end)
    };
    let plain = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit();
    let Some((first, others)) = name.split_once('.') else {
        return false;
    };
    first.starts_with(|c: char| c.is_ascii_lowercase())
        && ends(first, |c| c != '-')
        && first.chars().all(|c| plain(c) || c == '-')
        && others.split('.').all(|label| {
            ends(label, |c| c != '-') && label.chars().all(|c| plain(c) || c == '-' || c == '_')
        })
}

/// Names, each with the versions it is offered in.
fn is_registry(value: &Value, is_offer: fn(&Fields) -> bool) -> bool {
    let is_right = |offer: &Value| {
        offer.as_object().is_some_and(|offer| {
            offer.get("version").is_some_and(is_version)
                && offer.get("spec").is_some_and(is_uri)
                && may(offer, "id", Value::is_string)
                && may(offer, "config", Value::is_object)
                && is_offer(offer)
        })
    };
    value.as_object().is_some_and(|names| {
        names.iter().all(|(name, offers)| {
            let offers = offers.as_array();
            is_reverse_domain(name) && offers.is_some_and(|offers| offers.iter().all(is_right))
        })
    })
}

fn has_schema(offer: &Fields) -> bool {
    offer.get("schema").is_some_and(is_uri)
}

fn is_service(offer: &Fields) -> bool {
    let transport = offer.get("transport").and_then(Value::as_str);
    let is_right = match transport {
        Some("a2a") => may(offer, "schema", is_uri),
        Some("rest" | "mcp" | "embedded") => has_schema(offer),
        _ => false,
    };
    is_right && may(offer, "endpoint", is_uri)
}

fn is_capability(offer: &Fields) -> bool {
    let is_name = |name: &Value| name.as_str().is_some_and(is_reverse_domain);
    has_schema(offer)
        && may(offer, "extends", |extends| match extends {
            Value::Array(names) => !names.is_empty() && names.iter().all(is_name),
            name => is_name(name),
        })
}

fn is_payment(offer: &Fields) -> bool {
    let is_instrument = |instrument: &Value| {
        instrument["type"].is_string()
            && may(
                instrument.as_object().expect("it has a member"),
                "constraints",
                |constraints| is_constraint(constraints, false),
            )
    };
    has_schema(offer)
        && offer.get("id").is_some_and(Value::is_string)
        && may(offer, "available_instruments", |told| {
            let told = told.as_array().filter(|told| !told.is_empty());
            told.is_some_and(|told| told.iter().all(is_instrument))
        })
}

/// What a part of a request has to be, as far as a profile may say it.
#[derive(Clone, Copy, Eq, PartialEq)]
enum Place {
    /// The whole request, which may be named by a path.
    Request,
    Top,
    /// A property, which may also be one of some values.
    Property,
    /// One of several, which has to say something.
    Choice,
}

fn is_constraint(value: &Value, of_request: bool) -> bool {
    let top = if of_request {
        Place::Request
    } else {
        Place::Top
    };
    let mut left = vec![(value, top)];
    while let Some((value, place)) = left.pop() {
        let Some(told) = value.as_object() else {
            return false;
        };
        let only = |names: &[&str]| told.keys().all(|name| names.contains(&name.as_str()));
        if place == Place::Choice && told.is_empty() {
            return false;
        }
        if place == Place::Property && (told.contains_key("enum") || told.contains_key("const")) {
            if !only(&["enum", "const"]) || !may(told, "enum", are_different) {
                return false;
            }
            continue;
        }
        let is_request = place == Place::Request;
        if !only(&["required", "properties", "anyOf", "path"])
            || (told.contains_key("path") && !is_request)
            || !may(told, "path", Value::is_string)
            || !may(told, "required", |names| {
                are_different(names)
                    && names
                        .as_array()
                        .is_some_and(|names| names.iter().all(Value::is_string))
            })
        {
            return false;
        }
        if let Some(properties) = told.get("properties") {
            let properties = properties.as_object().filter(|told| !told.is_empty());
            let Some(properties) = properties else {
                return false;
            };
            left.extend(properties.values().map(|value| (value, Place::Property)));
        }
        if let Some(choices) = told.get("anyOf") {
            let choices = choices.as_array().filter(|told| !told.is_empty());
            let Some(choices) = choices else {
                return false;
            };
            left.extend(choices.iter().map(|value| (value, Place::Choice)));
        }
    }
    true
}

/// A list of at least one value, none of them twice.
fn are_different(values: &Value) -> bool {
    let mut seen = HashSet::new();
    let values = values.as_array().filter(|values| !values.is_empty());
    values.is_some_and(|values| values.iter().all(|value| seen.insert(canonical(value))))
}

/// `canonicalJson`: the same text for values that differ only in the order of their members.
fn canonical(value: &Value) -> String {
    match value {
        Value::Array(values) => {
            let values: Vec<_> = values.iter().map(canonical).collect();
            format!("[{}]", values.join(","))
        }
        Value::Object(fields) => {
            let fields: BTreeMap<_, _> = fields.iter().collect();
            let fields = fields.into_iter().map(|(name, value)| {
                format!(
                    "{}:{}",
                    js::stringify(&name.as_str().into()),
                    canonical(value)
                )
            });
            format!("{{{}}}", fields.collect::<Vec<_>>().join(","))
        }
        value => js::stringify(value),
    }
}

/// A key that tells nothing private. Of the curves known here, only with the algorithm that goes with it.
fn is_public_key(value: &Value) -> bool {
    const PRIVATE: [&str; 8] = ["d", "p", "q", "dp", "dq", "qi", "oth", "k"];
    let Some(key) = value.as_object() else {
        return false;
    };
    let texts = |names: &[&str]| {
        names
            .iter()
            .all(|name| key.get(*name).is_some_and(Value::is_string))
    };
    let said = |name: &str| key.get(name).and_then(Value::as_str);
    let algorithm = match said("crv") {
        Some("P-256") => Some("ES256"),
        Some("P-384") => Some("ES384"),
        Some("Ed25519") => Some("EdDSA"),
        _ => None,
    };
    texts(&["kid", "kty"])
        && !PRIVATE.iter().any(|name| key.contains_key(*name))
        && ["crv", "x", "y", "alg", "use"]
            .iter()
            .all(|name| may(key, name, Value::is_string))
        && match said("kty") {
            Some("EC") => texts(&["crv", "x", "y"]),
            Some("OKP") => texts(&["crv", "x"]),
            _ => true,
        }
        && algorithm.is_none_or(|algorithm| said("alg").is_none_or(|told| told == algorithm))
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use serde_json::json;

    /// The least a profile says, and one version of a capability.
    pub fn profile(capability: &str, version: &str) -> Value {
        json!({ "ucp": {
            "version": "2026-08-25",
            "services": {},
            "payment_handlers": {},
            "capabilities": { capability: [offer(version)] },
        }})
    }

    fn offer(version: &str) -> Value {
        json!({
            "version": version,
            "spec": "https://agent.example/spec",
            "schema": "https://agent.example/schema",
        })
    }

    /// A profile with one thing set: `services/dev.ucp.shopping` is a member of a member.
    fn with(path: &[&str], value: Value) -> Value {
        let mut whole = profile("dev.ucp.shopping.order", "2026-08-25");
        let mut at = &mut whole;
        for name in path {
            at = &mut at[*name];
        }
        *at = value;
        whole
    }

    fn all(at: &[&str], right: &[Value], wrong: &[Value]) {
        for value in right {
            assert!(is_profile(&with(at, value.clone())), "{at:?} {value}");
        }
        for value in wrong {
            assert!(!is_profile(&with(at, value.clone())), "{at:?} {value}");
        }
    }

    #[test]
    fn a_profile_is_an_object_with_a_version_and_two_registries() {
        assert!(is_profile(&profile("dev.ucp.shopping.order", "2026-08-25")));
        for no in [json!(null), json!([]), json!({}), json!({ "ucp": [] })] {
            assert!(!is_profile(&no), "{no}");
        }
        let wrong = ["2026-8-25", "2026-08-251", "", "\u{0662}026-08-25"].map(Value::from);
        all(&["ucp", "version"], &["1999-99-99".into()], &wrong);
        all(
            &["ucp", "services"],
            &[json!({})],
            &[json!(null), json!([])],
        );
        all(&["ucp", "payment_handlers"], &[json!({})], &[json!(null)]);
        all(&["ucp", "capabilities"], &[json!({})], &[json!(null)]);
        all(
            &["ucp", "status"],
            &[json!("success"), json!("error")],
            &[json!("other"), json!(null)],
        );
        all(
            &["ucp", "map_order"],
            &[json!({}), json!({ "a": [], "b": ["c"] })],
            &[json!([]), json!({ "a": [1] }), json!({ "a": "b" })],
        );
    }

    #[test]
    fn a_document_is_read_as_javascript_reads_it() {
        let whole = profile("dev.ucp.shopping.order", "2026-08-25");
        let text = whole.to_string();
        assert_eq!(read(text.as_bytes()), Some(whole));
        assert_eq!(read(format!("\u{feff}{text}").as_bytes()), None);
        assert_eq!(read(b""), None);
        assert_eq!(read(b"{"), None);
        let mut odd = text.into_bytes();
        odd.splice(1..1, *b"\"x\":\"\xff\",");
        assert_eq!(read(&odd).unwrap()["x"], "\u{fffd}");
    }

    #[test]
    fn names_are_reverse_domains() {
        for (name, expected) in [
            ("dev.ucp", true),
            ("com.example-shop.a_b_", true),
            ("a.1", true),
            ("a-b.c", true),
            ("dev", false),
            ("dev.", false),
            (".dev", false),
            ("1dev.ucp", false),
            ("dev-.ucp", false),
            ("d_v.ucp", false),
            ("dev.ucp-", false),
            ("dev._ucp", false),
            ("dev..ucp", false),
            ("Dev.ucp", false),
            ("dev.ucp ", false),
        ] {
            assert_eq!(is_reverse_domain(name), expected, "{name}");
            let told = with(&["ucp", "services"], json!({ name: [] }));
            assert_eq!(is_profile(&told), expected, "{name}");
        }
    }

    fn offers(more: &[Value]) -> Vec<Value> {
        let told = |more: &Value| {
            let mut offer = offer("2026-08-25");
            for (name, value) in more.as_object().unwrap() {
                offer[name] = value.clone();
                if value == "-" {
                    offer.as_object_mut().unwrap().remove(name);
                }
            }
            json!({ "com.example.thing": [offer] })
        };
        more.iter().map(told).collect()
    }

    #[test]
    fn an_offer_has_a_version_and_addresses_and_what_its_kind_needs() {
        let wrong = [
            json!({ "version": "1" }),
            json!({ "spec": "spec" }),
            json!({ "spec": "-" }),
            json!({ "schema": "-" }),
            json!({ "schema": null }),
            json!({ "id": 1 }),
            json!({ "config": [] }),
        ];
        all(
            &["ucp", "capabilities"],
            &offers(&[
                json!({}),
                json!({ "id": "a", "config": {} }),
                json!({ "extends": "dev.ucp.shopping.checkout" }),
                json!({ "extends": ["dev.ucp.a", "dev.ucp.b"] }),
            ]),
            &offers(
                &[
                    &wrong[..],
                    &[
                        json!({ "extends": [] }),
                        json!({ "extends": "checkout" }),
                        json!({ "extends": [1] }),
                        json!({ "extends": null }),
                    ],
                ]
                .concat(),
            ),
        );
        all(
            &["ucp", "services"],
            &offers(&[
                json!({ "transport": "rest", "endpoint": "https://agent.example/ucp" }),
                json!({ "transport": "mcp" }),
                json!({ "transport": "embedded" }),
                json!({ "transport": "a2a", "schema": "-" }),
                json!({ "transport": "a2a" }),
            ]),
            &offers(&[
                json!({}),
                json!({ "transport": "ftp" }),
                json!({ "transport": "rest", "schema": "-" }),
                json!({ "transport": "a2a", "schema": "none" }),
                json!({ "transport": "rest", "endpoint": "here" }),
            ]),
        );
        let instruments = |told: Value| json!({ "id": "a", "available_instruments": told });
        all(
            &["ucp", "payment_handlers"],
            &offers(&[
                json!({ "id": "a" }),
                instruments(json!([{ "type": "card" }])),
                instruments(json!([{ "type": "card", "constraints": {} }])),
            ]),
            &offers(&[
                json!({}),
                instruments(json!([])),
                instruments(json!("card")),
                instruments(json!([{}])),
                instruments(json!([1])),
                instruments(json!([{ "type": "card", "constraints": { "path": "$" } }])),
                instruments(json!([{ "type": "card", "constraints": null }])),
            ]),
        );
    }

    #[test]
    fn a_constraint_says_only_what_the_form_allows() {
        let of = |value: Value| json!({ "properties": { "a": value } });
        all(
            &["ucp", "request_constraints"],
            &[
                json!({}),
                json!({ "path": "$.buyer", "required": ["email"] }),
                of(json!({})),
                of(json!({ "enum": [1, "1", { "a": 1, "b": 2 }] })),
                of(json!({ "const": null })),
                of(json!({ "enum": ["a"], "const": "a" })),
                json!({ "anyOf": [{ "required": ["a"] }, of(of(json!({ "const": 1 })))] }),
            ],
            &[
                json!(null),
                json!([]),
                json!({ "path": 1 }),
                json!({ "required": [] }),
                json!({ "required": ["a", "a"] }),
                json!({ "required": [1] }),
                json!({ "properties": {} }),
                json!({ "properties": { "a": 1 } }),
                json!({ "const": 1 }),
                json!({ "anyOf": [] }),
                json!({ "anyOf": [{}] }),
                json!({ "anyOf": [{ "path": "$" }] }),
                json!({ "other": 1 }),
                of(json!({ "enum": [] })),
                of(json!({ "enum": "a" })),
                of(json!({ "enum": [1, 1.0] })),
                of(json!({ "enum": [{ "a": 1, "b": 2 }, { "b": 2, "a": 1 }] })),
                of(json!({ "const": 1, "required": ["a"] })),
            ],
        );
    }

    #[test]
    fn a_key_is_public_and_whole() {
        let list = |keys: &[Value]| keys.iter().map(|key| json!([key])).collect::<Vec<_>>();
        let ec = json!({ "kid": "a", "kty": "EC", "crv": "P-256", "x": "x", "y": "y" });
        let and = |name: &str, value: Value| {
            let mut key = ec.clone();
            key[name] = value;
            key
        };
        let mut right = list(&[
            ec.clone(),
            and("alg", "ES256".into()),
            and("crv", "P-521".into()),
            json!({ "kid": "a", "kty": "OKP", "crv": "Ed25519", "x": "x", "alg": "EdDSA" }),
            json!({ "kid": "a", "kty": "future" }),
        ]);
        right.push(json!([]));
        let mut wrong = list(&[
            json!(null),
            json!({ "kty": "future" }),
            json!({ "kid": "a" }),
            and("d", "private".into()),
            and("k", Value::Null),
            and("alg", "ES384".into()),
            and("use", 1.into()),
            and("y", Value::Null),
            json!({ "kid": "a", "kty": "EC", "crv": "P-256", "x": "x" }),
            json!({ "kid": "a", "kty": "OKP", "crv": "Ed25519" }),
        ]);
        wrong.extend([json!(null), json!({})]);
        all(&["keys"], &right, &wrong);
    }
}
