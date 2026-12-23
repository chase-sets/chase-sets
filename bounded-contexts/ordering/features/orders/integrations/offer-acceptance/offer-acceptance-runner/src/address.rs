//! `normalizeAddressSnapshot` (`contracts/primitives/address-snapshot.ts`).
use crate::Stop;
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};

const STATUSES: [&str; 4] = ["verified", "corrected", "unverified", "undeliverable"];
const DECISIONS: [&str; 3] = [
    "accepted-suggested",
    "kept-original",
    "provider-unavailable",
];

/// The address as a new event stores it. One without a member it needs throws.
pub fn normalize(address: &Value) -> Result<Value, Stop> {
    let mut normalized = lines(address)?;
    let verification = address.get("verification").map(verification).transpose()?;
    let verification = verification.unwrap_or(Value::Null);
    normalized.insert("verification".into(), verification);
    Ok(Value::Object(normalized))
}

/// Text with something in it, trimmed.
fn text(value: Option<&Value>) -> Option<&str> {
    value
        .and_then(Value::as_str)
        .map(js::trim)
        .filter(|text| !text.is_empty())
}

/// Every member but the verification.
fn lines(address: &Value) -> Result<Map<String, Value>, Stop> {
    let mut normalized = Map::new();
    for name in ["name", "line1", "city", "state", "postalCode"] {
        let line = text(address.get(name)).ok_or(Stop::Poison)?;
        normalized.insert(name.into(), line.into());
    }
    let country = text(address.get("country")).ok_or(Stop::Poison)?;
    normalized.insert("country".into(), country.to_uppercase().into());
    for name in ["company", "line2", "phone", "email"] {
        normalized.insert(name.into(), text(address.get(name)).into());
    }
    Ok(normalized)
}

fn verification(stored: &Value) -> Result<Value, Stop> {
    let status = stored.get("status").and_then(Value::as_str);
    let Some(status) = status.filter(|status| STATUSES.contains(status)) else {
        return Ok(Value::Null);
    };
    let checked = text(stored.get("checkedAt")).unwrap_or("1970-01-01T00:00:00.000Z");
    let mut normalized = json!({
        "status": status,
        "source": text(stored.get("source")).unwrap_or("unknown"),
        "checkedAt": checked,
    });
    let decision = stored.get("buyerDecision").and_then(Value::as_str);
    if let Some(decision) = decision.filter(|decision| DECISIONS.contains(decision)) {
        normalized["buyerDecision"] = decision.into();
    }
    if let Some(suggested) = stored.get("suggestedAddress")
        && (suggested.is_object() || suggested.is_array())
    {
        // Its own verification is dropped, but one that throws still throws.
        normalize(suggested)?;
        normalized["suggestedAddress"] = Value::Object(lines(suggested)?);
    }
    let messages = stored.get("messages").and_then(Value::as_array);
    let messages: Vec<_> = messages
        .into_iter()
        .flatten()
        .filter_map(|message| text(Some(message)))
        .collect();
    if !messages.is_empty() {
        normalized["messages"] = messages.into();
    }
    Ok(normalized)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn address() -> Value {
        json!({
            "name": " Ada ", "line1": "1 Main", "city": "Troy", "state": "ny",
            "postalCode": "12180", "country": "us", "line2": " ", "phone": 5,
        })
    }

    #[test]
    fn an_address_is_trimmed_and_completed() {
        assert_eq!(
            normalize(&address()).unwrap(),
            json!({
                "name": "Ada", "company": null, "line1": "1 Main", "line2": null, "city": "Troy",
                "state": "ny", "postalCode": "12180", "country": "US", "phone": null,
                "email": null, "verification": null,
            })
        );
        for name in ["name", "line1", "city", "state", "postalCode", "country"] {
            for missing in [json!(null), json!(" "), json!(7)] {
                let mut address = address();
                address[name] = missing;
                assert_eq!(normalize(&address), Err(Stop::Poison), "{name}");
            }
        }
        for value in [json!(null), json!([]), json!("1 Main")] {
            assert_eq!(normalize(&value), Err(Stop::Poison));
        }
    }

    #[test]
    fn a_verification_keeps_what_it_knows() {
        let verified = |verification: Value| {
            let mut address = address();
            address["verification"] = verification;
            normalize(&address).map(|address| address["verification"].clone())
        };
        for unknown in [json!(null), json!("verified"), json!({"status": "new"})] {
            assert_eq!(verified(unknown), Ok(Value::Null));
        }
        assert_eq!(
            verified(
                json!({"status": "verified", "source": " ", "buyerDecision": "other",
                "suggestedAddress": null, "messages": [" ", 4]})
            ),
            Ok(json!({"status": "verified", "source": "unknown",
                "checkedAt": "1970-01-01T00:00:00.000Z"}))
        );
        let full = verified(json!({"status": "corrected", "source": "easypost",
            "checkedAt": "2026-12-01T00:00:00.000Z", "buyerDecision": "kept-original",
            "suggestedAddress": address(), "messages": [" moved ", ""]}))
        .unwrap();
        assert_eq!(full["buyerDecision"], "kept-original");
        assert_eq!(full["messages"], json!(["moved"]));
        assert_eq!(full["suggestedAddress"]["country"], "US");
        assert_eq!(full["suggestedAddress"].get("verification"), None);
        for refused in [json!([]), json!({"name": "Ada"})] {
            let stored = json!({"status": "corrected", "suggestedAddress": refused});
            assert_eq!(verified(stored), Err(Stop::Poison));
        }
    }
}
