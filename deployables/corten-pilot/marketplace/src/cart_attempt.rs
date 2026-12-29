//! A cart write as the Checkout API's command attempt (features/command-attempts/api in Chase
//! Sets), as marketplace's `submitCheckoutCartAttempt` sends and resolves it.
//!
//! Every submission is one attempt with its own id: the form's `SubmitKey` (a UUID, which the
//! API's `^[A-Za-z0-9_-]{22,128}$` takes), or one drawn here for a post without it. The API
//! applies an attempt once, so a form sent twice (a double click, a resend after a lost answer)
//! cannot apply twice. An answer that may have been lost (no answer, 408 or 5xx) is looked up
//! exactly once, by the attempt id and the request's hash; nothing is ever resent on its own.
//! What the attempt then is decides the page: succeeded redirects to the cart with the write's
//! receipt; partial and failed-safe draw the cart with what was not applied; ambiguous draws it
//! with the cart's writes paused until the buyer sends the same change again or refreshes.
use corten::{ClientIp, http::StatusCode};
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::api::{Caller, CartAnswer, CartAttempt, CartWrite, Checkout as _, CommandOutcome};
use platform::receipt::Receipt;

/// What one submission came to (`CheckoutCommandAttemptResolvedState`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum State {
    Succeeded,
    /// Some commands applied, others not.
    Partial,
    /// Nothing applied.
    FailedSafe,
    /// Whether it applied is not known.
    Ambiguous,
}

impl State {
    pub fn as_str(&self) -> &'static str {
        match self {
            State::Succeeded => "succeeded",
            State::Partial => "partial",
            State::FailedSafe => "failed-safe",
            State::Ambiguous => "ambiguous",
        }
    }
}

/// A submission's outcome: its state, the API's message for a refusal, the messages of the
/// commands that did not apply, the receipt the next read waits for, and each command's outcome
/// as the API kept it (none when it kept no attempt or cannot say).
#[derive(Debug)]
pub struct Outcome {
    pub state: State,
    pub message: Option<String>,
    pub not_applied: Vec<Option<String>>,
    pub receipt: Option<Receipt>,
    pub vector: Vec<CommandOutcome>,
}

/// The state an attempt the API kept resolves to (`checkoutCommandAttemptStateForResult`).
pub fn state_of(attempt: &CartAttempt) -> State {
    match attempt.owner_status.as_str() {
        "committed" => {
            let succeeded = attempt.vector.iter().filter(|c| c.outcome == "succeeded").count();
            if succeeded == attempt.vector.len() {
                State::Succeeded
            } else if succeeded == 0 {
                State::FailedSafe
            } else {
                State::Partial
            }
        }
        "failed-safe" | "conflict" => State::FailedSafe,
        _ => State::Ambiguous,
    }
}

/// Sends `write` as attempt `attempt` and resolves the answer, looking it up once if it may have
/// been lost. A 401 or 403 is the caller's, not the attempt's, and is returned as it is. `client` is
/// the visitor's address: Checkout limits a guest's writes by it.
pub async fn submit(
    caller: &Caller<'_>,
    attempt: &str,
    write: &CartWrite,
    client: Option<ClientIp>,
) -> Result<Outcome, StatusCode> {
    let (attempt_kept, message, receipt, refused) = match caller.cart_write(attempt, write, client).await {
        CartAnswer::Answered { status, .. } if matches!(status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN) => {
            return Err(status);
        }
        CartAnswer::Answered { status, attempt, message, receipt } => (attempt, message, receipt, !status.is_success()),
        CartAnswer::Lost => {
            let kept = caller.cart_attempt(attempt, write).await;
            let receipt = kept.as_ref().and_then(lookup_receipt);
            (kept, None, receipt, false)
        }
    };
    let state = match &attempt_kept {
        Some(kept) => state_of(kept),
        // A refusal without an attempt applied nothing; an answer without one is not known.
        None if refused => State::FailedSafe,
        None => State::Ambiguous,
    };
    let not_applied = attempt_kept
        .iter()
        .flat_map(|a| a.vector.iter().filter(|c| c.outcome != "succeeded").map(|c| c.message.clone()))
        .collect();
    let receipt = receipt.or_else(|| attempt_kept.as_ref().and_then(lookup_receipt));
    let vector = attempt_kept.map(|a| a.vector).unwrap_or_default();
    Ok(Outcome { state, message, not_applied, receipt, vector })
}

/// The receipt an attempt found by lookup proves: its event, appended with the cart's events
/// (`checkoutCartAttemptCommitSource`).
fn lookup_receipt(attempt: &CartAttempt) -> Option<Receipt> {
    let commit = attempt.commit_receipt.as_ref()?;
    Receipt::of_event("checkout", &commit.global_position, &commit.event_id)
}

/// An attempt id the API takes (`CHECKOUT_COMMAND_ATTEMPT_ID_PATTERN`), or a new one: a post
/// without a valid id (no script ran, or the field was lost) is still one attempt.
pub fn attempt_id(presented: &str) -> String {
    let valid =
        (22..=128).contains(&presented.len()) && presented.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    if valid { presented.to_owned() } else { uuid::Uuid::new_v4().to_string() }
}

/// A form as it was posted, with the attempt `attempt` in `field` (where the form had one, or one
/// drawn for it): sending it again is the same attempt, so it cannot apply twice.
pub fn resend(raw: &crate::items::Raw, field: &str, attempt: &str) -> Vec<(String, String)> {
    let mut pairs = posted(raw);
    pairs.retain(|(key, _)| key != field);
    pairs.push((field.to_owned(), attempt.to_owned()));
    pairs
}

/// A form as it was posted, every value of every field, to send again as it is.
pub fn posted(raw: &crate::items::Raw) -> Vec<(String, String)> {
    raw.iter().flat_map(|(key, values)| values.all().iter().map(move |value| (key.clone(), value.to_string()))).collect()
}

/// The Marketplace attempt Decline selected declines `offer` as, made from the form's attempt
/// (marketplace's `createHash("sha256").update(JSON.stringify(["sell-list-decline", attemptId,
/// offerId])).digest("base64url")`), so sending the form again declines each offer as the same
/// attempt.
pub fn decline_attempt(attempt: &str, offer: &str) -> String {
    let text = serde_json::to_string(&["sell-list-decline", attempt, offer]).expect("strings serialize");
    base64url(&Sha256::digest(text.as_bytes()))
}

/// Base64url without padding, as Node's `digest("base64url")` writes it.
fn base64url(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = chunk.iter().enumerate().fold(0u32, |n, (i, b)| n | u32::from(*b) << (16 - 8 * i));
        for i in 0..=chunk.len() {
            out.push(char::from(ALPHABET[(n >> (18 - 6 * i)) as usize & 63]));
        }
    }
    out
}

/// The attempt's request hash (`computeCheckoutCommandAttemptRequestHash`): SHA-256, in hex, of
/// `checkout-command-attempt-request/v1\n` and the body as sent without its attempt id, as JSON
/// with every object's keys sorted.
pub fn request_hash(body: &Value) -> String {
    let mut text = String::from("checkout-command-attempt-request/v1\n");
    canonical(body, &mut text);
    Sha256::digest(text.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

/// `canonicalJson`: arrays in order, object keys sorted by code unit, values as `JSON.stringify`
/// writes them.
pub(crate) fn canonical(value: &Value, out: &mut String) {
    match value {
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                canonical(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            out.push('{');
            for (i, key) in keys.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&Value::String(key.clone()).to_string());
                out.push(':');
                canonical(&map[key], out);
            }
            out.push('}');
        }
        other => out.push_str(&other.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::{CartCommand, CommandOutcome};

    #[test]
    fn the_request_hash_is_the_web_hosts() {
        // computeCheckoutCommandAttemptRequestHash({ attemptId: "..", commands: [
        //   { type: "quantity", lineId: "cli_1", quantity: 2 }, { type: "remove", lineId: "cli_2" } ] })
        let commands =
            [CartCommand::Quantity { line_id: "cli_1".into(), quantity: 2 }, CartCommand::Remove { line_id: "cli_2".into() }];
        let mut text = String::new();
        canonical(&serde_json::json!({ "commands": commands }), &mut text);
        assert_eq!(
            text,
            r#"{"commands":[{"lineId":"cli_1","quantity":2,"type":"quantity"},{"lineId":"cli_2","type":"remove"}]}"#
        );
        // The web hosts' function, run with tsx on the same body.
        assert_eq!(
            request_hash(&CartWrite::commands(&commands).body),
            "173a4d1a79c13b46ffbe7659d1ab2d908e1258c7d2e2fc75936af85f476a4bc5"
        );
    }

    #[test]
    fn an_attempt_resolves_as_the_web_hosts_do() {
        let attempt = |status: &str, outcomes: &[&str]| CartAttempt {
            owner_status: status.into(),
            vector: outcomes
                .iter()
                .map(|o| CommandOutcome { index: 0, outcome: (*o).into(), status: None, message: None })
                .collect(),
            commit_receipt: None,
        };
        assert_eq!(state_of(&attempt("committed", &["succeeded", "succeeded"])), State::Succeeded);
        assert_eq!(state_of(&attempt("committed", &["succeeded", "conflict"])), State::Partial);
        assert_eq!(state_of(&attempt("committed", &["error"])), State::FailedSafe);
        assert_eq!(state_of(&attempt("conflict", &[])), State::FailedSafe);
        assert_eq!(state_of(&attempt("failed-safe", &[])), State::FailedSafe);
        assert_eq!(state_of(&attempt("not-observed", &[])), State::Ambiguous);
        assert_eq!(state_of(&attempt("ambiguous", &[])), State::Ambiguous);
    }

    #[test]
    fn a_sell_list_write_hashes_as_the_web_hosts() {
        // computeCheckoutCommandAttemptRequestHash({ attemptId }) for a line removed, and
        // ({ attemptId, lineIds }) for Decline selected's batch, run with Node on the same bodies.
        assert_eq!(
            request_hash(&CartWrite::sell_list_remove("sll_offer", None).body),
            "80b632f508327a345fa9aa57ed6fe9757f3fa5c99399fe19a6cfc3b3f565d82c"
        );
        let lines = ["sll_offer".to_owned(), "sll_two".to_owned()];
        assert_eq!(
            request_hash(&CartWrite::sell_list_remove_lines(&lines).body),
            "c00d47482ce86243ea20826fc15b3722e0f9b8d9f76c3c9c6c45d44007f4f0b9"
        );
    }

    #[test]
    fn a_decline_s_attempt_is_marketplace_s() {
        // createHash("sha256").update(JSON.stringify(["sell-list-decline", attemptId, offerId]))
        // .digest("base64url"), run with Node.
        assert_eq!(
            decline_attempt("3f2504e0-4f89-41d3-9a0c-0305e82c3301", "off_ready"),
            "Apm-cmT8CsgKuwxjl8A032YreUa18nMG2dX5LjfU4w4"
        );
        assert_eq!(base64url(&[0xfb]), "-w");
        assert_eq!(base64url(&[0xfb, 0xff]), "-_8");
        assert_eq!(base64url(&[0xfb, 0xff, 0x01]), "-_8B");
    }

    #[test]
    fn a_post_without_a_valid_attempt_id_gets_one() {
        let key = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
        assert_eq!(attempt_id(key), key);
        assert_ne!(attempt_id("short"), "short");
        assert_ne!(attempt_id("has spaces in it, which no attempt id may"), "has spaces in it, which no attempt id may");
        assert_eq!(attempt_id("").len(), 36);
    }
}
