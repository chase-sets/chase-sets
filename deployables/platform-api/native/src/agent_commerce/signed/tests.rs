use super::*;
use serde_json::json;
use std::collections::HashMap;

const BODY: &[u8] = br#"{"line_items":[]}"#;
/// When it was signed, in milliseconds.
const AT: i64 = 1_800_000_000_000;
const WINDOW: f64 = 300_000.0;
const COVERED: &str = r#"("@method" "@path" "@query" "@authority" "Content-Digest" "idempotency-key");created=1800000000;keyid="one""#;

/// What Node signed of [`BODY`] with four keys, which are not kept.
const SIGNED: &str = include_str!("signed.json");

fn all() -> Vec<(Value, String)> {
    let all: Vec<Value> = serde_json::from_str(SIGNED).unwrap();
    let told = all.into_iter().map(|one| {
        let signature = one["signature"].as_str().unwrap().to_owned();
        (one["key"].clone(), signature)
    });
    told.collect()
}

fn headers(input: &str, signature: &str) -> HashMap<&'static str, String> {
    HashMap::from([
        ("Signature-Input", format!(" sig1={input}")),
        ("Signature", format!("other=:AAAA:, sig1=:{signature}:")),
        ("Content-Digest", format!("sha-256=:{}:", hash(BODY))),
        ("UCP-Agent", "profile=\"https://agent.example\"".into()),
        ("idempotency-key", "key 1".into()),
        ("host", "shop.test".into()),
    ])
}

/// As a request's headers are found: whatever the case of the name.
fn found(headers: &HashMap<&'static str, String>, name: &str) -> Option<String> {
    let mut all = headers.iter();
    let found = all.find(|(known, _)| known.eq_ignore_ascii_case(name));
    found.map(|(_, value)| value.clone())
}

fn asked<T>(headers: &HashMap<&'static str, String>, ask: impl Fn(&Sent<'_>) -> T) -> T {
    ask(&Sent {
        method: "POST",
        path: "/ucp/v1/checkout-sessions/a%20b",
        query: "b=1",
        header: &|name| found(headers, name),
    })
}

fn verdict(headers: &HashMap<&'static str, String>, keys: &[Value], now: i64) -> Verdict {
    let profile = json!({ "keys": keys });
    asked(headers, |sent| verify(sent, &profile, now, WINDOW))
}

#[test]
fn what_node_signed_is_right_for_each_kind_of_key() {
    for (key, signature) in all() {
        let kind = key["alg"].clone();
        let headers = headers(COVERED, &signature);
        let keys = [json!({ "kid": "two", "kty": "oct" }), key.clone()];
        assert_eq!(verdict(&headers, &keys, AT), Verdict::Right, "{kind}");
        // Of two keys with one id the first counts.
        let keys = [json!({ "kid": "one", "kty": "future" }), key.clone()];
        assert_eq!(verdict(&headers, &keys, AT), Verdict::Elsewhere, "{kind}");
        let mut unnamed = key.clone();
        unnamed.as_object_mut().unwrap().shift_remove("alg");
        assert_eq!(verdict(&headers, &[unnamed], AT), Verdict::Right, "{kind}");
        for (name, other) in [
            ("host", "shop.test:443"),
            ("idempotency-key", "key 2"),
            ("Content-Digest", "sha-256=:AAAA:"),
        ] {
            let mut headers = headers.clone();
            headers.insert(name, other.into());
            assert_eq!(
                verdict(&headers, std::slice::from_ref(&key), AT),
                wrong(FORGED),
                "{kind} {name}"
            );
        }
    }
}

#[test]
fn a_signature_by_another_key_or_of_another_request_is_forged() {
    let all = all();
    let (key, signature) = &all[0];
    let headers = headers(COVERED, signature);
    let profile = json!({ "keys": [key] });
    for (method, path, query) in [
        ("PUT", "/ucp/v1/checkout-sessions/a%20b", "b=1"),
        ("POST", "/ucp/v1/checkout-sessions/a", "b=1"),
        ("POST", "/ucp/v1/checkout-sessions/a%20b", ""),
    ] {
        let sent = Sent {
            method,
            path,
            query,
            header: &|name| found(&headers, name),
        };
        assert_eq!(verify(&sent, &profile, AT, WINDOW), wrong(FORGED));
    }
    let mut other = key.clone();
    other["x"] = other["y"].clone();
    assert_eq!(verdict(&headers, &[other], AT), wrong(FORGED));
}

#[test]
fn a_key_or_a_signature_in_another_form_is_left_to_the_typescript() {
    let all = all();
    let (key, signature) = &all[0];
    let told = |key: &Value, signature: &str| {
        verdict(&headers(COVERED, signature), std::slice::from_ref(key), AT)
    };
    for (name, value) in [
        ("crv", "P-521"),
        ("alg", "ES512"),
        ("x", "AAAA"),
        ("y", "a b"),
        ("kty", "OKP"),
    ] {
        let mut key = key.clone();
        key[name] = value.into();
        assert_eq!(told(&key, signature), Verdict::Elsewhere, "{name}");
    }
    assert_eq!(told(key, "a b"), Verdict::Elsewhere);
    // Short of its padding it is the same signature.
    assert_eq!(told(key, signature.trim_end_matches('=')), Verdict::Right);
    let small = json!({ "kid": "one", "kty": "RSA", "n": "AQAB", "e": "AQAB" });
    assert_eq!(told(&small, signature), Verdict::Elsewhere);
}

#[test]
fn a_signature_says_what_it_covers_and_when_it_was_made() {
    let (key, signature) = &all()[0];
    let told =
        |input: &str, now| verdict(&headers(input, signature), std::slice::from_ref(key), now);
    let least = r#"("@method" "@path" "content-digest" "idempotency-key")"#;
    for (input, words) in [
        ("", UNNAMED),
        ("()", UNNAMED),
        ("\"@method\"", UNNAMED),
        ("();created=1", UNNAMED),
        ("();xkeyid=\"one\"", UNNAMED),
        ("();keyid=\"\"", UNNAMED),
        ("();keyid=\"one", UNNAMED),
        (
            "();keyid=\"one\"",
            "Signature-Input must cover @method, @path, content-digest, idempotency-key for signed UCP writes.",
        ),
        (
            r#"("" "@PATH" "@method" "content-digest");keyid="one""#,
            // Two quotes around nothing begin a name with the second, so what is between names is named.
            "Signature-Input must cover @method, @path, content-digest, idempotency-key for signed UCP writes.",
        ),
        (
            r#"("@PATH" "@method" "content-digest");keyid="one""#,
            "Signature-Input must cover idempotency-key for signed UCP writes.",
        ),
        (&format!("{least};keyid=\"one\""), UNDATED),
        (
            &format!("{least};created=\"1800000000\";keyid=\"one\""),
            UNDATED,
        ),
        (
            &format!("{least};created=9007199254740992;keyid=\"one\""),
            UNDATED,
        ),
        (&format!("{least};created=1799999699;keyid=\"one\""), OLD),
        (&format!("{least};created=1800000301;keyid=\"one\""), EARLY),
        (
            &format!("{least};created=1799999700;keyid=\"two\""),
            UNKNOWN,
        ),
        (&format!("{least};created=1800000300;keyid=\"one\""), FORGED),
        (
            &format!("{least};keyid=\"one\";created=;created=1800000000"),
            FORGED,
        ),
    ] {
        assert_eq!(told(input, AT), wrong(words), "{input}");
    }
    let mut headers = headers(COVERED, signature);
    headers.insert("Signature", "sig=:AAAA:, sig1=::".into());
    let keys = std::slice::from_ref(key);
    assert_eq!(verdict(&headers, keys, AT), wrong(UNSIGNED));
    // Without a key none has to be signed.
    headers.insert("idempotency-key", " ".into());
    headers.insert("Signature", format!("sig1=:{signature}:"));
    let input = r#"sig1=("@method" "@path" "content-digest");created=1800000000;keyid="one""#;
    headers.insert("Signature-Input", input.into());
    assert_eq!(verdict(&headers, keys, AT), wrong(FORGED));
    // What is signed has to be there.
    headers.insert("Signature-Input", input.replace(")", " \"x-none\")"));
    assert_eq!(verdict(&headers, keys, AT), wrong(FORGED));
}

#[test]
fn a_signed_request_has_four_headers_and_the_digest_of_its_body() {
    let mut headers = headers(COVERED, "AAAA");
    assert_eq!(asked(&headers, lacks), None);
    assert!(asked(&headers, is_tried));
    let is_whole = |headers: &HashMap<_, _>| asked(headers, |sent| is_of(sent, &hash(BODY)));
    assert_eq!(is_whole(&headers), Ok(()));
    let own = hash(BODY);
    headers.insert("Content-Digest", format!(" SHA-256=:{own}: "));
    assert_eq!(is_whole(&headers), Ok(()));
    for other in [
        format!("sha-256=:{}:", hash(b"{}")),
        format!("sha-256=:{}", own),
        format!("sha-512=:{own}:"),
        format!("sha-256=:{own}:, sha-512=:AAAA:"),
        "sha-256=::".into(),
        "sha".into(),
    ] {
        headers.insert("Content-Digest", other);
        assert_eq!(is_whole(&headers), Err(OTHER_BODY));
    }
    headers.insert("Content-Digest", String::new());
    headers.remove("Signature");
    let words = "Missing required UCP signed request header(s): Signature, Content-Digest.";
    assert_eq!(asked(&headers, lacks).as_deref(), Some(words));
    headers.remove("Signature-Input");
    // An empty one is one all the same.
    assert!(asked(&headers, is_tried));
    headers.remove("Content-Digest");
    assert!(!asked(&headers, is_tried));
}
