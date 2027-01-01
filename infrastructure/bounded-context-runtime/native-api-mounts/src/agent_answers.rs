//! What an agent is told: an answer without what is for a buyer's own browser only. `stringifyAgentAnswer` of
//! `agent-answers.ts`.
//!
//! A client secret lets whoever holds it act on a provider's payment, setup or session as the person it was made for.
//! Where the provider goes on with a payment is not told either: the buyer gets there from the payment's page on Chase
//! Sets. Every field stays, with null for what was taken out.

use chase_sets_projection_runner::js;
use serde_json::{Map, Value};

const REMOVED: &str = "[removed]";
/// A text without any of these has nothing to take out.
const MENTIONS: [&str; 9] = [
    "client_secret",
    "clientsecret",
    "_secret_",
    "redirect_url",
    "redirecturl",
    "authentication_url",
    "authenticationurl",
    "buyer_action",
    "buyeraction",
];
/// Where the provider goes on with a payment.
const STEPS: [&str; 8] = [
    "processor_redirect_url",
    "processorredirect_url",
    "processor_redirecturl",
    "processorredirecturl",
    "payment_authentication_url",
    "paymentauthentication_url",
    "payment_authenticationurl",
    "paymentauthenticationurl",
];
const PARAMETERS: [&str; 4] = [
    "client_secret=",
    "clientsecret=",
    "client_secret%3d",
    "clientsecret%3d",
];
/// What a provider's name for something that can have a secret begins with.
const KINDS: [&str; 5] = ["pi_", "seti_", "src_", "cs_", "accs_"];
const SECRET: &str = "secret_";

/// Cleans an answer where it stands.
pub fn clean(value: &mut Value) {
    match value {
        Value::String(text) if is_address(text) && holds_secret(text) => *value = Value::Null,
        Value::String(text) => {
            if let Some(cleaned) = clean_text(text) {
                *text = cleaned;
            }
        }
        Value::Array(items) => items.iter_mut().for_each(clean),
        Value::Object(fields) => clean_fields(fields),
        Value::Null | Value::Bool(_) | Value::Number(_) => {}
    }
}

fn clean_fields(fields: &mut Map<String, Value>) {
    // Saving a payment method is no payment: its hosted page is the agent's to pass on.
    let is_setup = fields.contains_key("setup_reference_id");
    for (name, held) in fields {
        let name = name.to_ascii_lowercase();
        let is_secret = name.ends_with("client_secret") || name.ends_with("clientsecret");
        let is_step = !is_setup && STEPS.contains(&name.as_str());
        if held.is_string() && (is_secret || is_step) {
            *held = Value::Null;
            continue;
        }
        clean(held);
        let is_action = ["buyer_action", "buyeraction"].contains(&name.as_str());
        let held = held.as_object_mut().filter(|_| is_action);
        if let Some(url) = held.and_then(|held| held.get_mut("url")) {
            *url = Value::Null;
        }
    }
}

/// A text that says what it did without its secrets, and None where it stays as it is. JSON that is held as a text is
/// cleaned as JSON, unless it is JSON that cannot be held here, such as half a character: then only what has the form of
/// a secret goes.
pub fn clean_text(text: &str) -> Option<String> {
    if !MENTIONS.iter().any(|word| mentions(text, word)) {
        return None;
    }
    if js::trim(text).starts_with(['{', '['])
        && let Ok(mut value) = serde_json::from_str(text)
    {
        clean(&mut value);
        return Some(js::stringify(&value));
    }
    Some(without_secrets(&without_addresses(text)))
}

fn mentions(text: &str, word: &str) -> bool {
    let mut parts = text.as_bytes().windows(word.len());
    parts.any(|part| part.eq_ignore_ascii_case(word.as_bytes()))
}

fn holds_secret(text: &str) -> bool {
    PARAMETERS.iter().any(|name| mentions(text, name))
        || (0..text.len()).any(|at| secret_at(text.as_bytes(), at).is_some())
}

/// The length of the secret that begins here: `pi_1_secret_2`.
fn secret_at(text: &[u8], at: usize) -> Option<usize> {
    let is_word = |byte: &u8| byte.is_ascii_alphanumeric() || *byte == b'_';
    if at > 0 && is_word(&text[at - 1]) {
        return None;
    }
    let all = &text[at..];
    let kind = KINDS.iter().find(|kind| all.starts_with(kind.as_bytes()))?;
    let mut rest = &all[kind.len()..];
    loop {
        if let Some(own) = rest.strip_prefix(SECRET.as_bytes()) {
            let is_own = |byte: &&u8| is_word(byte) || matches!(byte, b'%' | b'-');
            let length = own.iter().take_while(is_own).count();
            if length > 0 {
                return Some(all.len() - own.len() + length);
            }
        }
        let part = rest.iter().take_while(|byte| byte.is_ascii_alphanumeric());
        let part = part.count();
        if part == 0 || rest.get(part) != Some(&b'_') {
            return None;
        }
        rest = &rest[part + 1..];
    }
}

fn without_secrets(text: &str) -> String {
    replaced(text, |at| {
        secret_at(text.as_bytes(), at).map(|length| (length, true))
    })
}

/// An address with a part cut out would still look usable, so it goes as a whole.
fn without_addresses(text: &str) -> String {
    replaced(text, |at| {
        let rest = &text[at..];
        let begin = scheme(rest)?;
        let is_over = |c: char| js::is_whitespace(c) || matches!(c, '"' | '\'' | '<' | '>');
        let length = rest[begin..]
            .find(is_over)
            .map_or(rest.len(), |to| begin + to);
        (length > begin).then(|| (length, holds_secret(&rest[..length])))
    })
}

/// The text with what `found` finds at a place, where that goes. `found` gives its length, and whether it goes.
fn replaced(text: &str, found: impl Fn(usize) -> Option<(usize, bool)>) -> String {
    let mut out = String::with_capacity(text.len());
    let mut at = 0;
    while let Some(next) = text[at..].chars().next() {
        let length = match found(at) {
            Some((length, true)) => {
                out.push_str(REMOVED);
                length
            }
            Some((length, false)) => {
                out.push_str(&text[at..at + length]);
                length
            }
            None => {
                out.push(next);
                next.len_utf8()
            }
        };
        at += length;
    }
    out
}

/// The length of `https://` or `http://` where the text begins with one.
fn scheme(text: &str) -> Option<usize> {
    let begins = |scheme: &&&str| {
        let begin = text.as_bytes().get(..scheme.len());
        begin.is_some_and(|begin| begin.eq_ignore_ascii_case(scheme.as_bytes()))
    };
    ["https://", "http://"]
        .iter()
        .find(begins)
        .map(|scheme| scheme.len())
}

fn is_address(text: &str) -> bool {
    scheme(text).is_some_and(|at| at < text.len() && !text[at..].contains(js::is_whitespace))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn cleaned(mut answer: Value) -> Value {
        // The same of the value and of its text.
        let text = js::stringify(&answer);
        let text = clean_text(&text).unwrap_or(text);
        clean(&mut answer);
        assert_eq!(js::stringify(&answer), text);
        answer
    }

    #[test]
    fn every_client_secret_goes_however_deep_and_however_it_is_spelled() {
        let answer = json!({
            "processor_client_secret": "anything",
            "list": [{ "processorClientSecret": "anything", "CLIENTSECRET": "anything", "client_secret": "" }],
            "client_secret_state": "kept",
            "status": "pending-confirmation",
        });
        let expected = json!({
            "processor_client_secret": null,
            "list": [{ "processorClientSecret": null, "CLIENTSECRET": null, "client_secret": null }],
            "client_secret_state": "kept",
            "status": "pending-confirmation",
        });
        assert_eq!(cleaned(answer), expected);
    }

    #[test]
    fn a_bare_secret_goes_from_any_field_and_from_a_sentence() {
        for secret in [
            "pi_1Ab_secret_2Cd",
            "seti_1Ab_secret_2Cd",
            "cs_test_a1B2_secret_c3D4%2F",
            "accs_secret__1Ab2Cd",
            "src_secret_secret_1",
        ] {
            let answer = json!({ "reference": secret, "message": format!("\u{e9}{secret}, now") });
            let expected = json!({ "reference": REMOVED, "message": "\u{e9}[removed], now" });
            assert_eq!(cleaned(answer), expected, "{secret}");
        }
        for name in [
            "sld_secret_lair",
            "api_1_secret_2",
            "xpi_1_secret_2",
            "pi__secret_2",
            "pi_1-a_secret_2",
            "pi_1_secret_",
            "PI_1_secret_2",
        ] {
            assert_eq!(
                cleaned(json!({ "reference": name })),
                json!({ "reference": name })
            );
        }
    }

    #[test]
    fn the_providers_own_address_for_a_payment_goes_and_that_of_a_setup_stays() {
        let url = "https://provider.example/next";
        let answer = json!({
            "payment": { "processor_redirect_url": url, "buyer_action": { "kind": "confirm", "url": url } },
            "funding": { "processorRedirectUrl": url, "buyerAction": { "url": 1 } },
            "payment_authentication_url": url,
            "setup": { "setup_reference_id": "spr_1", "processor_redirect_url": url },
            "buyer_action": [{ "url": url }],
            "url": url,
        });
        let expected = json!({
            "payment": { "processor_redirect_url": null, "buyer_action": { "kind": "confirm", "url": null } },
            "funding": { "processorRedirectUrl": null, "buyerAction": { "url": null } },
            "payment_authentication_url": null,
            "setup": { "setup_reference_id": "spr_1", "processor_redirect_url": url },
            "buyer_action": [{ "url": url }],
            "url": url,
        });
        assert_eq!(cleaned(answer), expected);
    }

    #[test]
    fn an_address_with_a_secret_goes_as_a_whole() {
        for address in [
            "https://hooks.stripe.com/redirect/authenticate/src_1Ab?client_secret=src_client_secret_2Cd&slug=x",
            "https://hooks.stripe.com/3d_secure_2/hosted?payment_intent=pi_1Ab&payment_intent_client_secret=pi_1Ab_secret_2Cd",
            "HTTP://provider.example/go?to=%2Fpay%3Fclient_secret%3Danything",
        ] {
            let answer = json!({
                "url": address,
                "list": [address],
                "setup": { "setup_reference_id": "spr_1", "processor_redirect_url": address },
                "message": format!("Open <{address}> or https://kept.example/a now"),
            });
            let expected = json!({
                "url": null,
                "list": [null],
                "setup": { "setup_reference_id": "spr_1", "processor_redirect_url": null },
                "message": "Open <[removed]> or https://kept.example/a now",
            });
            assert_eq!(cleaned(answer), expected, "{address}");
        }
    }

    #[test]
    fn json_that_is_held_as_a_text_is_cleaned_as_json() {
        let text = |secret: Value| json!({ "payment": { "processor_client_secret": secret, "count": 1.0 } });
        let held =
            json!({ "content": [{ "type": "text", "text": text("anything".into()).to_string() }] });
        let expected =
            json!({ "content": [{ "type": "text", "text": js::stringify(&text(Value::Null)) }] });
        assert_eq!(cleaned(held), expected);
    }

    #[test]
    fn everything_else_stays_as_it_is() {
        let answer = json!({
            "processor_client_secret": null,
            "url": "https://pay.example/c/pay/cs_test_a1B2#fragment",
            "picture": "https://pictures.example/sld_secret_lair.png",
            "processor_payment_reference": "pi_1Ab",
            "schema": { "properties": { "client_secret": { "type": "string" } } },
            "note": "[client_secret is never accepted",
            "amount": "10.00",
        });
        assert_eq!(cleaned(answer.clone()), answer);
        assert_eq!(clean_text("{\"amount\": 1.0}"), None);
    }
}
