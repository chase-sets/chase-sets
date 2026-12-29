//! What is told of an account's saved methods whenever one of them changes: `publishCheckoutAffordances` and
//! `mapCheckoutAffordanceInstrument` of `runtime.ts`, and `checkout-affordances.ts`.

use crate::{Row, digest, methods::is_backed, text};
use chase_sets_api_mounts::Failed;
use chase_sets_projection_runner::{event_store::PAYLOAD_LIMIT, js};
use serde_json::{Value, json};

pub const PUBLISHED: &str = "payments.checkout-affordances-published";
/// `KEPT_METHODS_MAX_BYTES`
const KEPT: usize = 48 * 1024;

pub fn stream(account: &str) -> String {
    format!("payments.checkout-affordances-{account}")
}

/// One method, without the provider's names for it.
pub fn told(row: &Row) -> Result<Value, Failed> {
    let readiness = text(row, "readiness")?;
    Ok(json!({
        "instrumentId": row["instrument_id"],
        "paymentMethodCategory": row["payment_method_category"],
        "instrumentRiskClusterKey": risk(row)?,
        "displayLabel": row["display_label"],
        "confirmationExperience": row["confirmation_experience"],
        "readiness": readiness,
        "checkoutEligible": readiness == "ready" && is_backed(row),
        "isDefault": row["is_default"],
        "removedAt": row["removed_at"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }))
}

/// `instrumentRiskClusterKey`: the same card has the same one, whoever saved it.
fn risk(row: &Row) -> Result<Option<String>, Failed> {
    let provider = text(row, "provider")?;
    let category = text(row, "payment_method_category")?;
    let fingerprint = row.get("provider_fingerprint").and_then(Value::as_str);
    let fingerprint = fingerprint.filter(|it| !it.is_empty() && category != "platform-credit");
    Ok(fingerprint.map(|it| {
        let hash = digest(&format!("{provider}:{category}:{it}"));
        format!("instrument:{hash}")
    }))
}

fn bytes(value: &Value) -> usize {
    js::stringify(value).len()
}

/// `checkoutAffordancePayloads`: one event with all of them. Where they do not fit, there are several. Each has the
/// methods that are not removed, as many as 48 KiB hold, and every other method is in one of them. A reader puts the
/// list of each event in the place of the last one, so what can be paid with is there all the time.
pub fn payloads(account: &str, methods: Vec<Value>, at: &str) -> Vec<Value> {
    let payload = |methods: &[Value]| json!({ "accountId": account, "savedCheckoutInstruments": methods, "publishedAt": at });
    let whole = payload(&methods);
    if bytes(&whole) <= PAYLOAD_LIMIT {
        return vec![whole];
    }
    let available = PAYLOAD_LIMIT - bytes(&payload(&[]));
    // Each with the comma behind it.
    let sized = methods.into_iter().map(|method| {
        let size = bytes(&method) + 1;
        (method, size)
    });
    let sized: Vec<(Value, usize)> = sized.collect();
    let largest = sized.iter().map(|(_, size)| *size).max().unwrap_or(0);
    // There is room for the largest beside them.
    let most = KEPT.min(available.saturating_sub(largest));

    let (mut kept, mut others, mut held) = (Vec::new(), Vec::new(), 0);
    for (method, size) in sized {
        if method["readiness"] != "removed" && held + size <= most {
            kept.push(method);
            held += size;
        } else {
            others.push((method, size));
        }
    }
    let mut parts: Vec<Vec<Value>> = Vec::new();
    let mut filled = 0;
    for (method, size) in others {
        match parts.last_mut().filter(|_| filled + size <= available) {
            Some(part) => part.push(method),
            None => {
                parts.push([kept.as_slice(), &[method]].concat());
                filled = held;
            }
        }
        filled += size;
    }
    parts.iter().map(|part| payload(part)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    fn row(change: Value) -> Row {
        let mut row = json!({
            "instrument_id": "sci_1", "payment_method_category": "card", "provider": "stripe",
            "provider_customer_reference": "cus_1", "provider_reference": "pm_1",
            "provider_fingerprint": "print", "display_label": "Visa", "readiness": "ready",
            "confirmation_experience": "trusted-payment-step", "is_default": true,
            "removed_at": null, "created_at": "2026-12-01T00:00:00.000Z",
            "updated_at": "2026-12-02T00:00:00.000Z", "consent_text": "secret",
        });
        for (name, value) in change.as_object().unwrap() {
            row[name] = value.clone();
        }
        row.as_object().unwrap().clone()
    }

    #[test]
    fn a_method_is_told_without_the_provider_s_names() {
        let method = told(&row(json!({}))).unwrap();
        let key = format!("instrument:{}", digest("stripe:card:print"));
        let right = json!({
            "instrumentId": "sci_1", "paymentMethodCategory": "card",
            "instrumentRiskClusterKey": key, "displayLabel": "Visa",
            "confirmationExperience": "trusted-payment-step", "readiness": "ready",
            "checkoutEligible": true, "isDefault": true, "removedAt": null,
            "createdAt": "2026-12-01T00:00:00.000Z", "updatedAt": "2026-12-02T00:00:00.000Z",
        });
        assert_eq!(method.to_string(), right.to_string());
        for change in [
            json!({ "readiness": "removed" }),
            json!({ "provider_reference": " \u{feff}" }),
            json!({ "provider_customer_reference": null }),
        ] {
            assert_eq!(told(&row(change)).unwrap()["checkoutEligible"], false);
        }
        for change in [
            json!({ "provider_fingerprint": null }),
            json!({ "provider_fingerprint": "" }),
            json!({ "payment_method_category": "platform-credit" }),
        ] {
            let method = told(&row(change)).unwrap();
            assert_eq!(method["instrumentRiskClusterKey"], Value::Null);
        }
    }

    fn method(name: &str, readiness: &str, size: usize) -> Value {
        json!({ "instrumentId": name, "readiness": readiness, "displayLabel": "x".repeat(size) })
    }

    fn many(name: &str, readiness: &str, count: usize) -> Vec<Value> {
        let one = |n| method(&format!("{name}{n}"), readiness, 1_000);
        (0..count).map(one).collect()
    }

    fn names(payload: &Value) -> Vec<&str> {
        let methods = payload["savedCheckoutInstruments"].as_array().unwrap();
        let names = methods.iter().map(|it| it["instrumentId"].as_str());
        names.collect::<Option<_>>().unwrap()
    }

    #[test]
    fn a_list_that_fits_is_one_event_to_the_last_byte() {
        let of = |size| payloads("acc_1", vec![method("a", "ready", size)], "now");
        let room = PAYLOAD_LIMIT - bytes(&of(0)[0]);
        assert_eq!(payloads("acc_1", Vec::new(), "now").len(), 1);
        assert_eq!(bytes(&of(room)[0]), PAYLOAD_LIMIT);
        // The event store refuses one that is too large by itself.
        let over = of(room + 1);
        assert_eq!(over.len(), 1);
        assert_eq!(bytes(&over[0]), PAYLOAD_LIMIT + 1);
    }

    #[test]
    fn a_longer_list_keeps_what_can_be_used_in_every_event() {
        let methods = [many("used", "ready", 4), many("gone", "removed", 200)].concat();
        let told = payloads("acc_1", methods, "now");
        let mut gone = Vec::new();
        for payload in &told {
            assert!(bytes(payload) <= PAYLOAD_LIMIT);
            let names = names(payload);
            let (used, others) = names.split_at(4);
            assert_eq!(used, ["used0", "used1", "used2", "used3"]);
            gone.extend(others.iter().map(ToString::to_string));
        }
        let right: Vec<String> = (0..200).map(|n| format!("gone{n}")).collect();
        assert_eq!(gone, right);
        assert_eq!(told.len(), 4);
    }

    #[test]
    fn more_than_48_kib_of_used_methods_are_spread_as_well() {
        let told = payloads("acc_1", many("used", "ready", 90), "now");
        let next = names(&told[1]);
        let in_both = |name: &&&str| next.contains(*name);
        let kept = names(&told[0]).iter().take_while(in_both).count();
        let size = bytes(&method("used10", "ready", 1_000)) + 1;
        assert!(kept * size <= KEPT && (kept + 2) * size > KEPT, "{kept}");
        let all: BTreeSet<&str> = told.iter().flat_map(names).collect();
        assert_eq!(all.len(), 90);
        assert!(told.iter().all(|payload| bytes(payload) <= PAYLOAD_LIMIT));
    }
}
