use catalog_scope_sync_count_quote::{RedactedScrydexUsage, ScrydexCreditState};
use serde_json::{Value, json};

#[test]
fn scrydex_wire_cases_keep_only_redacted_period_and_credits() {
    let fixtures: Value = serde_json::from_str(include_str!("scrydex-usage-cases.json")).unwrap();
    for case in fixtures["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let mut data = fixtures["base"].as_object().unwrap().to_owned();
        data.extend(case["patch"].as_object().unwrap().to_owned());
        let private = "synthetic-account-must-not-be-retained";
        data.insert("team_id".into(), json!(private));
        data.insert(
            "daily_usage".into(),
            json!([{ "credits": 1000, "account": private }]),
        );
        let usage = RedactedScrydexUsage::from_success(
            &json!({ "data": data }),
            case["at"].as_i64().unwrap(),
        );
        assert_eq!(
            json!([
                usage.total_credits,
                usage.remaining_credits,
                usage.used_credits,
                usage.overage_credits_consumed
            ]),
            case["balances"],
            "{name}"
        );
        let period = usage.billing_period.map(|period| {
            json!([
                period.starts_at_ms,
                period.ends_at_ms,
                period.overage_credits_consumed
            ])
        });
        assert_eq!(json!(period), case["period"], "{name}");
        assert_eq!(
            format!("{:?}", usage.credit_state()),
            case["state"].as_str().unwrap(),
            "{name}"
        );
        assert!(!format!("{usage:?}").contains(private), "{name}");
    }
}

#[test]
fn malformed_envelopes_and_ambiguous_calendar_boundaries_cannot_supply_usage() {
    for body in [
        Value::Null,
        json!({ "credits_remaining": 123 }),
        json!({ "data": [{"credits_remaining": 123}] }),
        json!({ "data": { "period_start": "1970-02-30T00:00Z", "period_end": "1970-04-01T00:00Z",
            "credits_remaining": 123, "overage_credits_consumed": 0 } }),
        json!({ "data": { "period_start": "1970-01-01", "period_end": "1970-01-01",
            "credits_remaining": 123, "overage_credits_consumed": 0 } }),
    ] {
        let usage = RedactedScrydexUsage::from_success(&body, 0);
        assert_eq!(usage, RedactedScrydexUsage::default());
        assert_eq!(usage.credit_state(), ScrydexCreditState::Unknown);
    }
}
