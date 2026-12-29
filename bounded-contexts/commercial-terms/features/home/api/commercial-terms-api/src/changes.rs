//! The policies the context names after an account, and the documents it has from before there were policy
//! documents: `policy-runtime.ts` and `legacy-policy-events.ts`.

use chase_sets_event_store::Stored;
use chase_sets_policy_documents::{Document, Stop, text, unknown};
use chase_sets_projection_runner::js;

/// The document a stream of a schedule or an agreement holds: `evolveCommercialTermsPolicyDocument`. They
/// also have the events they had before they were policy documents.
pub fn stored(history: &[Stored]) -> Result<Document, Stop> {
    Document::stored_with(history, |event, is_held| {
        let (id, policy) = match event.kind.as_str() {
            "commercial-terms.schedule.created" => {
                let of = text(event, "accountType")?;
                ("scheduleId", format!("commercial-terms.schedule.{of}"))
            }
            "commercial-terms.agreement.created" => {
                let policy = agreement_policy(text(event, "accountId")?)?;
                ("agreementId", policy)
            }
            "commercial-terms.schedule.revised" | "commercial-terms.agreement.revised"
                if is_held =>
            {
                return Ok(None);
            }
            _ => return Err(unknown().into()),
        };
        Ok(Some(Document::held(text(event, id)?, policy)))
    })
}

/// `normalizeCommercialAccountId`
pub fn account_id(text: &str) -> Result<&str, Stop> {
    let account = js::trim(text);
    if !account.starts_with("acc_") {
        return Err(Stop::refused("Account ID must start with acc_."));
    }
    Ok(account)
}

/// `commercialTermsAgreementPolicyKey`
pub fn agreement_policy(account: &str) -> Result<String, Stop> {
    let account = account_id(account)?.to_lowercase().replace('_', "-");
    Ok(format!("commercial-terms.agreement.{account}"))
}

/// What `definePolicy` asks of a key.
pub fn checked_policy(key: String) -> Result<String, Stop> {
    let is_part = |part: &str| {
        part.starts_with(|first: char| first.is_ascii_lowercase())
            && part
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
    };
    if key.split('.').all(is_part) {
        return Ok(key);
    }
    Err(Stop::Refused(format!(
        "Policy key '{key}' must be dotted lowercase, e.g. '<context-name>.<policy-name>'."
    )))
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use serde_json::{Value, json};

    pub fn event(kind: &str, payload: Value) -> Stored {
        Stored {
            id: "evt_1".into(),
            version: 1,
            position: 1,
            kind: kind.into(),
            payload,
            metadata: json!({}),
            performed_by_user_id: "usr_1".into(),
            for_account_id: "acc_1".into(),
        }
    }

    fn held(history: &[Stored]) -> Result<(String, String), Stop> {
        stored(history).map(|document| (document.id, document.policy))
    }

    #[test]
    fn a_document_from_before_is_known_by_what_it_was() {
        let old = |of: &str, what: &str, fields: Value| {
            event(&format!("commercial-terms.{of}.{what}"), fields)
        };
        let schedule = json!({ "scheduleId": "cts_1", "accountType": "business" });
        let agreement = json!({ "agreementId": "cag_1", "accountId": "acc_A_b" });
        for (of, fields, id, policy) in [
            (
                "schedule",
                schedule,
                "cts_1",
                "commercial-terms.schedule.business",
            ),
            (
                "agreement",
                agreement,
                "cag_1",
                "commercial-terms.agreement.acc-a-b",
            ),
        ] {
            let history = [old(of, "created", fields), old(of, "revised", json!({}))];
            assert_eq!(held(&history), Ok((id.into(), policy.into())));
            // Nothing says what this one is of.
            assert_eq!(held(&history[1..]), Err(unknown().into()));
        }
        assert_eq!(held(&[event("a.b", json!({}))]), Err(unknown().into()));
    }

    #[test]
    fn a_policy_of_an_account_is_named_by_its_id() {
        let key = |account| agreement_policy(account).and_then(checked_policy);
        assert_eq!(
            key(" acc_01HX "),
            Ok("commercial-terms.agreement.acc-01hx".into())
        );
        let wrong = Stop::refused("Account ID must start with acc_.");
        assert_eq!(key("usr_1"), Err(wrong));
        assert_eq!(
            key("acc_1 2"),
            Err(Stop::refused(
                "Policy key 'commercial-terms.agreement.acc-1 2' must be dotted lowercase, e.g. '<context-name>.<policy-name>'."
            ))
        );
    }
}
