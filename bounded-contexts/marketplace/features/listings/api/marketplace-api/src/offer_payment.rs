//! What a buyer lets be charged when an offer is accepted, and what could pay for it: `read` of
//! `runtime.ts` of the offer payment authorization.

use crate::{consent, refused};
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_marketplace_offer_payment_authorization_runner::schema::{Record, record};
use http::StatusCode;
use serde_json::{Value, json};

const STANDING: &str = "SELECT state, generation, use_balance, instrument_id, instrument_category, \
    consent_version, latest_held_order_id, stream_version \
    FROM marketplace_offer_payment_authorizations WHERE account_id = $1";

/// `readBuyerInstruments` and `isEligibleInstrument`.
const INSTRUMENTS: &str = "SELECT instrument_id, category, display_label, \
    (readiness = 'ready' AND checkout_eligible \
    AND (removed_at IS NULL OR (isfinite(removed_at) AND removed_at > now()))) AS is_eligible \
    FROM marketplace_buyer_payment_instruments \
    WHERE account_id = $1 AND category IN ('card', 'bank-account') ORDER BY instrument_id";

/// `GET /account/offer-payment`
pub async fn read(db: &Pool, buyer: &str) -> Result<Answer, Failed> {
    let standing = rows::all(db, STANDING, &[Bind::Text(buyer)]).await?;
    let standing = standing.into_iter().next().map(Value::Object);
    let snapshot = json!({ "buyerAccountId": buyer, "snapshot": snapshot(standing.as_ref()) });
    // What no command stores is told as if the caller had sent it.
    let Some(held) = snapshot.as_object().and_then(record) else {
        return Ok(refused(StatusCode::BAD_REQUEST, "invalid_authority"));
    };
    let instruments = rows::all(db, INSTRUMENTS, &[Bind::Text(buyer)]).await?;
    let instruments: Vec<Value> = instruments.into_iter().map(Value::Object).collect();
    let version = standing.map_or(json!(0), |row| row["stream_version"].clone());
    let consent = consent::version(db).await?;
    Ok(Answer::ok(told(
        buyer,
        version,
        &held,
        &instruments,
        consent,
    )))
}

/// A row as the snapshot it was made of, or that of a buyer who allowed nothing yet.
fn snapshot(row: Option<&Value>) -> Value {
    let Some(row) = row else {
        return json!({
            "state": "none",
            "generation": 0,
            "source": null,
            "consentVersion": null,
            "latestHeldOrderId": null,
        });
    };
    let has_instrument = row["instrument_id"]
        .as_str()
        .is_some_and(|id| !id.is_empty());
    let source = (row["use_balance"] == true || has_instrument).then(|| {
        json!({
            "useBalance": row["use_balance"],
            "instrumentId": row["instrument_id"],
            "category": row["instrument_category"],
        })
    });
    json!({
        "state": row["state"],
        "generation": row["generation"],
        "source": source,
        "consentVersion": row["consent_version"],
        "latestHeldOrderId": row["latest_held_order_id"],
    })
}

fn told(
    buyer: &str,
    version: Value,
    held: &Record<'_>,
    instruments: &[Value],
    consent: Option<&str>,
) -> Value {
    let source = held.source.map(|source| {
        let mut known = instruments.iter();
        let used = known.find(|known| known["instrument_id"].as_str() == source.instrument_id);
        json!({
            "useBalance": source.use_balance,
            "instrumentId": source.instrument_id,
            "category": source.category,
            "displayLabel": used.map(|used| &used["display_label"]),
        })
    });
    let eligible = instruments
        .iter()
        .filter(|known| known["is_eligible"] == true);
    let eligible = eligible.map(|known| {
        json!({
            "instrumentId": known["instrument_id"],
            "category": known["category"],
            "displayLabel": known["display_label"],
        })
    });
    json!({
        "authorizationId": format!("marketplace.offer-payment-authorization-{buyer}"),
        "version": version,
        "state": held.state,
        "generation": held.generation,
        "source": source,
        "consentVersion": held.consent_version,
        "latestHeldOrderId": held.latest_held_order_id,
        "eligibleInstruments": eligible.collect::<Vec<_>>(),
        "policyActivation": { "version": consent },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_projection_runner::js;

    fn row(extra: Value) -> Value {
        let mut row = json!({
            "state": "active",
            "generation": 2,
            "use_balance": false,
            "instrument_id": "pm_1",
            "instrument_category": "card",
            "consent_version": "offer-automatic-charge-v1",
            "latest_held_order_id": null,
            "stream_version": 4,
        });
        let extra = extra.as_object().unwrap().clone();
        row.as_object_mut().unwrap().extend(extra);
        row
    }

    fn held(row: Option<&Value>, instruments: &[Value]) -> Option<Value> {
        let data = json!({ "buyerAccountId": "acc_1", "snapshot": snapshot(row) });
        let held = record(data.as_object().unwrap())?;
        Some(told("acc_1", json!(4), &held, instruments, None))
    }

    #[test]
    fn a_buyer_who_allowed_nothing_is_told_so() {
        assert_eq!(
            js::stringify(&held(None, &[]).unwrap()),
            r#"{"authorizationId":"marketplace.offer-payment-authorization-acc_1","version":4,"state":"none","generation":0,"source":null,"consentVersion":null,"latestHeldOrderId":null,"eligibleInstruments":[],"policyActivation":{"version":null}}"#
        );
    }

    #[test]
    fn a_source_is_told_by_its_label_and_only_what_can_pay_is_offered() {
        let instruments = [
            json!({ "instrument_id": "pm_1", "category": "card", "display_label": "Visa", "is_eligible": false }),
            json!({ "instrument_id": "pm_2", "category": "bank-account", "display_label": "Bank", "is_eligible": true }),
        ];
        let told = held(Some(&row(json!({}))), &instruments).unwrap();
        assert_eq!(
            js::stringify(&told["source"]),
            r#"{"useBalance":false,"instrumentId":"pm_1","category":"card","displayLabel":"Visa"}"#
        );
        assert_eq!(
            js::stringify(&told["eligibleInstruments"]),
            r#"[{"instrumentId":"pm_2","category":"bank-account","displayLabel":"Bank"}]"#
        );
        let unknown = held(Some(&row(json!({}))), &[]).unwrap();
        assert_eq!(unknown["source"]["displayLabel"], Value::Null);
        let balance =
            json!({ "use_balance": true, "instrument_id": null, "instrument_category": null });
        let balance = held(Some(&row(balance)), &instruments).unwrap();
        assert_eq!(
            js::stringify(&balance["source"]),
            r#"{"useBalance":true,"instrumentId":null,"category":null,"displayLabel":null}"#
        );
        let none = json!({ "state": "revoked", "instrument_id": "", "instrument_category": null });
        assert_eq!(held(Some(&row(none)), &[]).unwrap()["source"], Value::Null);
    }

    #[test]
    fn what_no_command_stores_is_not_told() {
        for extra in [
            json!({ "state": "open" }),
            json!({ "generation": -1 }),
            json!({ "instrument_category": "cash" }),
            json!({ "instrument_category": null }),
            json!({ "consent_version": "v1" }),
            json!({ "latest_held_order_id": "" }),
        ] {
            assert_eq!(held(Some(&row(extra.clone())), &[]), None, "{extra}");
        }
    }
}
