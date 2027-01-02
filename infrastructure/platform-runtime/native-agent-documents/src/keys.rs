//! The public halves of the keys this business signs with, as its profile shows them.

use serde_json::{Map, Value};

/// JWKs an agent checks a signature with, the current one first. None for a business that signs with no key.
#[derive(Clone)]
pub struct PublicKeys(Vec<Value>);

/// What a public EC key may say. A private one says `d` as well, and every other private member of a
/// JWK is not here either.
const MEMBERS: [&str; 7] = ["kty", "crv", "x", "y", "kid", "alg", "use"];

/// Each curve, the algorithm that signs with it and the length of a coordinate in base64url.
const CURVES: [(&str, &str, usize); 3] = [
    ("P-256", "ES256", 43),
    ("P-384", "ES384", 64),
    ("P-521", "ES512", 88),
];

impl PublicKeys {
    /// The keys of a JSON array, or what is wrong with it, without a word of what it holds.
    pub fn read(text: &str) -> Result<Self, &'static str> {
        let Ok(Value::Array(keys)) = serde_json::from_str(text) else {
            return Err("must be a JSON array of public keys");
        };
        for key in &keys {
            let key = key
                .as_object()
                .ok_or("must hold nothing but public keys, each a JSON object")?;
            if !key.keys().all(|member| MEMBERS.contains(&member.as_str())) {
                return Err(
                    "holds a key with a member that no public EC key has, such as a private one",
                );
            }
            if !is_public_key(key) {
                return Err("holds a key that is not a public EC key with an id");
            }
        }
        Ok(Self(keys))
    }

    /// What the profile says of them. It says nothing of keys where there are none.
    pub(crate) fn published(&self) -> Option<Value> {
        (!self.0.is_empty()).then(|| Value::Array(self.0.clone()))
    }
}

fn is_public_key(key: &Map<String, Value>) -> bool {
    let text = |member: &str| key.get(member).and_then(Value::as_str);
    let is = |member: &str, expected: &str| text(member) == Some(expected);
    let may_be = |member: &str, expected: &str| !key.contains_key(member) || is(member, expected);
    let Some((_, algorithm, length)) = CURVES.iter().find(|(curve, ..)| is("crv", curve)) else {
        return false;
    };
    let is_coordinate = |member: &str| {
        text(member).is_some_and(|value| {
            let is_base64url = |byte: u8| byte.is_ascii_alphanumeric() || b"-_".contains(&byte);
            value.len() == *length && value.bytes().all(is_base64url)
        })
    };
    is("kty", "EC")
        && is_coordinate("x")
        && is_coordinate("y")
        && text("kid").is_some_and(|id| !id.trim().is_empty())
        && may_be("alg", algorithm)
        && may_be("use", "sig")
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use serde_json::json;

    /// In the form of a public key. It is no point of its curve.
    pub(crate) fn key(curve: &str) -> Value {
        let (_, algorithm, length) = CURVES.iter().find(|(name, ..)| *name == curve).unwrap();
        json!({
            "kty": "EC",
            "x": "x".repeat(*length),
            "y": "y".repeat(*length),
            "crv": curve,
            "kid": format!("merchant-{curve}"),
            "alg": algorithm,
            "use": "sig",
        })
    }

    fn with(member: &str, value: Value) -> Value {
        let mut key = key("P-256");
        key[member] = value;
        key
    }

    fn without(member: &str) -> Value {
        let mut key = key("P-256");
        key.as_object_mut().unwrap().remove(member);
        key
    }

    fn refused(keys: &Value) -> bool {
        PublicKeys::read(&keys.to_string()).is_err()
    }

    #[test]
    fn public_keys_are_shown_as_they_were_given() {
        for keys in [
            json!([key("P-256")]),
            json!([key("P-521"), key("P-384"), without("alg"), without("use")]),
        ] {
            let read = PublicKeys::read(&keys.to_string()).unwrap_or_else(|why| panic!("{why}"));
            assert_eq!(read.published().unwrap().to_string(), keys.to_string());
        }
    }

    #[test]
    fn a_business_without_keys_says_nothing_of_them() {
        let none = PublicKeys::read("[]").unwrap_or_else(|why| panic!("{why}"));
        assert_eq!(none.published(), None);
    }

    #[test]
    fn a_private_member_is_refused_wherever_it_stands_and_whatever_it_holds() {
        for member in ["d", "p", "q", "dp", "dq", "qi", "oth", "k", "priv"] {
            for value in [json!("c".repeat(43)), json!(""), json!(null), json!([])] {
                let private = with(member, value);
                assert!(refused(&json!([private])), "{member}");
                assert!(refused(&json!([key("P-256"), private])), "{member}");
            }
        }
        // What is said of it holds nothing of the key.
        let private = json!([with("d", json!("c".repeat(43)))]);
        let why = PublicKeys::read(&private.to_string()).err().unwrap();
        assert!(!why.contains("ccc") && !why.contains("merchant"));
    }

    #[test]
    fn anything_but_public_ec_keys_is_refused() {
        for text in ["", "null", "{}", "[1]", "[[]]", "[{}]", "[{}", "\"[]\""] {
            assert!(PublicKeys::read(text).is_err());
        }
        assert!(refused(&key("P-256")), "one key outside an array");
        for (member, value) in [
            ("kty", json!("RSA")),
            ("crv", json!("secp256k1")),
            ("crv", json!("P-384")),
            ("alg", json!("ES384")),
            ("alg", json!(null)),
            ("use", json!("enc")),
            ("kid", json!(" ")),
            ("kid", json!(7)),
            ("x", json!("x")),
            ("x", json!("=".repeat(43))),
            ("y", json!({ "d": "c" })),
        ] {
            assert!(refused(&json!([with(member, value)])), "{member}");
        }
        for member in ["kty", "crv", "x", "y", "kid"] {
            assert!(refused(&json!([without(member)])), "{member}");
        }
    }
}
