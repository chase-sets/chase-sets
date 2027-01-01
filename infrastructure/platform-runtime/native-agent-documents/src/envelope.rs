//! What an agent is answered with when it shops: `createUcpEnvelope`.

use serde_json::{Map, Value, json};

/// The version of the protocol that every answer names: `UCP_VERSION`.
pub const VERSION: &str = "2026-08-25";

/// Something an answer says besides what was asked for.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Message {
    kind: &'static str,
    code: &'static str,
    content: String,
    path: Option<String>,
}

impl Message {
    pub fn error(code: &'static str, content: impl Into<String>) -> Self {
        Self::new("error", code, content)
    }

    pub fn warning(code: &'static str, content: impl Into<String>) -> Self {
        Self::new("warning", code, content)
    }

    fn new(kind: &'static str, code: &'static str, content: impl Into<String>) -> Self {
        Self {
            kind,
            code,
            content: content.into(),
            path: None,
        }
    }

    /// Which part of the answer it is about.
    pub fn at(self, path: impl Into<String>) -> Self {
        Self {
            path: Some(path.into()),
            ..self
        }
    }

    fn told(self) -> Value {
        let is_error = self.kind == "error";
        let mut told = json!({ "type": self.kind, "code": self.code, "content": self.content });
        if let Some(path) = self.path {
            told["path"] = path.into();
        }
        if is_error {
            told["severity"] = severity(self.code).into();
        }
        told
    }
}

/// `ucpErrorSeverity`: whether the agent, the buyer or nobody can do something about it.
fn severity(code: &str) -> &'static str {
    let is_recoverable = code.starts_with("invalid_")
        || code.starts_with("idempotency_key_")
        || code.ends_with("_limited")
        || [
            "quantity_unit_mismatch",
            "validation_failed",
            "signed_request_required",
            "profile_unreachable",
        ]
        .contains(&code);
    match code {
        "authentication_required" => "requires_buyer_input",
        _ if is_recoverable => "recoverable",
        _ => "unrecoverable",
    }
}

fn envelope(status: &str, payload: Map<String, Value>, messages: Vec<Message>) -> Value {
    let mut told = Map::new();
    told.insert(
        "ucp".into(),
        json!({ "version": VERSION, "status": status }),
    );
    if !messages.is_empty() {
        let messages = messages.into_iter().map(Message::told).collect();
        told.insert("messages".into(), messages);
    }
    told.extend(payload);
    told.into()
}

/// What was asked for, with what is to be said about it.
pub fn success(payload: Map<String, Value>, messages: Vec<Message>) -> Value {
    envelope("success", payload, messages)
}

/// A checkout. It names no way to pay, because a buyer pays on the pages of the shop.
pub fn checkout(payload: Map<String, Value>) -> Value {
    let mut told = success(payload, Vec::new());
    told["ucp"]["payment_handlers"] = json!({});
    told
}

/// Nothing but why.
pub fn error(why: Message) -> Value {
    envelope("error", Map::new(), vec![why])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_answer_names_the_version_then_the_messages_then_what_was_asked_for() {
        let Value::Object(payload) = json!({ "products": [] }) else {
            unreachable!()
        };
        let plain = success(payload.clone(), vec![]);
        assert_eq!(
            plain.to_string(),
            r#"{"ucp":{"version":"2026-08-25","status":"success"},"products":[]}"#
        );
        let warned = success(
            payload,
            vec![Message::warning("price_filter_ignored", "Not applied.").at("$.products[0]")],
        );
        assert_eq!(
            warned.to_string(),
            concat!(
                r#"{"ucp":{"version":"2026-08-25","status":"success"},"messages":[{"type":"warning","#,
                r#""code":"price_filter_ignored","content":"Not applied.","path":"$.products[0]"}],"products":[]}"#
            )
        );
        let Value::Object(payload) = json!({ "id": "chk_1" }) else {
            unreachable!()
        };
        assert_eq!(
            checkout(payload).to_string(),
            r#"{"ucp":{"version":"2026-08-25","status":"success","payment_handlers":{}},"id":"chk_1"}"#
        );
        let refused = error(Message::error("product_not_found", "None.").at("$.product"));
        assert_eq!(
            refused.to_string(),
            concat!(
                r#"{"ucp":{"version":"2026-08-25","status":"error"},"messages":[{"type":"error","#,
                r#""code":"product_not_found","content":"None.","path":"$.product","severity":"unrecoverable"}]}"#
            )
        );
    }

    #[test]
    fn an_error_says_who_can_do_something_about_it() {
        for (code, expected) in [
            ("invalid_profile_url", "recoverable"),
            ("idempotency_key_mismatch", "recoverable"),
            ("agent_grant_limited", "recoverable"),
            ("profile_unreachable", "recoverable"),
            ("signed_request_required", "recoverable"),
            ("quantity_unit_mismatch", "recoverable"),
            ("validation_failed", "recoverable"),
            ("authentication_required", "requires_buyer_input"),
            ("profile_malformed", "unrecoverable"),
            ("version_unsupported", "unrecoverable"),
            ("not_found", "unrecoverable"),
        ] {
            assert_eq!(severity(code), expected, "{code}");
        }
    }
}
