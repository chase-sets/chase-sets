//! What an account added to its balance: the `GET` of `wallet-funding/api/route.ts`, as `account-view.ts`
//! tells it. Every field is named here, so what a funding holds besides is not answered.

use crate::{Row, renamed, text};
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{Bind, all, unread},
};
use chase_sets_event_store::Pool;
use serde_json::{Value, json};

const LATEST: &str = "\
SELECT funding_id, state
FROM payments_wallet_funding_pages
WHERE account_id = $1
ORDER BY funding_id DESC
LIMIT 100";

pub async fn list(db: &Pool, account: &str) -> Result<Answer, Failed> {
    let rows = all(db, LATEST, &[Bind::Text(account)]).await?;
    let items: Result<Vec<Row>, Failed> = rows.iter().map(item).collect();
    Ok(Answer::ok(json!({ "items": items? })))
}

fn item(row: &Row) -> Result<Row, Failed> {
    let state = row.get("state").ok_or_else(unread)?;
    let mut item = Row::from_iter([("fundingId".to_owned(), text(row, "funding_id")?.into())]);
    item.extend(kept(&state["quote"], QUOTE));
    item.extend(kept(state, ["status"]));
    // A payment can be started for a quote nobody confirmed, whose status still says quoted.
    let started = state["submissionClaimed"] == true
        || state.get("processorPaymentReference") != Some(&Value::Null);
    item.insert("paymentStarted".into(), started.into());
    item.extend(kept(state, ["refundedAmount", "capturedAt"]));
    let matters: Vec<Row> = match &state["refundAttention"] {
        Value::Null => Vec::new(),
        matters => {
            let matters = matters.as_array().ok_or_else(unread)?;
            matters.iter().map(attention).collect::<Result<_, _>>()?
        }
    };
    item.insert("refundAttention".into(), json!(matters));
    let refunds = state["refunds"].as_object().ok_or_else(unread)?;
    let refunds = refunds.values().map(|one| Ok(kept(there(one)?, REFUND)));
    let refunds = refunds.collect::<Result<Vec<Row>, Failed>>()?;
    item.insert("refunds".into(), json!(refunds));
    Ok(item)
}

const QUOTE: [&str; 8] = [
    "accountId",
    "requestedAmount",
    "feeAmount",
    "grossAmount",
    "currencyCode",
    "quoteFingerprint",
    "quotedAt",
    "savedInstrumentId",
];
const REFUND: [&str; 5] = ["refundId", "amount", "status", "exception", "updatedAt"];

/// These fields of an object, those that are there.
fn kept<const N: usize>(from: &Value, fields: [&str; N]) -> Row {
    renamed(from, &fields.map(|field| (field, field)))
}

/// A matter recorded about a refund: that there is one, for which refund and since when.
fn attention(matter: &Value) -> Result<Row, Failed> {
    let mut told = kept(matter, ["reason"]);
    if matter["reason"] == "reservation-after-refusal" {
        told.extend(kept(there(&matter["reservation"])?, ["refundId"]));
        told.insert("status".into(), Value::Null);
        told.extend(kept(matter, ["at"]));
    } else {
        let seen = there(&matter["observation"])?;
        told.extend(kept(seen, ["refundId", "status", "at"]));
    }
    Ok(told)
}

fn there(object: &Value) -> Result<&Value, Failed> {
    object.is_object().then_some(object).ok_or_else(unread)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_funding_is_told_with_its_quote_and_without_what_the_provider_knows() {
        let row = json!({
            "funding_id": "wfp_1",
            "state": {
                "quote": {
                    "accountId": "acc_1", "requestedAmount": "20.00", "quoteFingerprint": "abc",
                    "fundingId": "another", "status": "another", "paymentMethodCategory": "card",
                },
                "status": "captured",
                "capturedAt": null,
                "refundedAmount": "5.00",
                "processorPaymentReference": "pi_1",
                "refunds": {
                    "wfr_1": {
                        "refundId": "wfr_1", "amount": "5.00", "status": "succeeded", "exception": null,
                        "updatedAt": "2026-12-01T00:00:00.000Z", "processorRefundReference": "re_1",
                    },
                },
            },
        });
        let told = item(row.as_object().unwrap()).unwrap();
        assert_eq!(
            Value::Object(told).to_string(),
            json!({
                "fundingId": "wfp_1", "accountId": "acc_1", "requestedAmount": "20.00",
                "quoteFingerprint": "abc", "status": "captured", "paymentStarted": true,
                "refundedAmount": "5.00", "capturedAt": null, "refundAttention": [],
                "refunds": [{
                    "refundId": "wfr_1", "amount": "5.00", "status": "succeeded", "exception": null,
                    "updatedAt": "2026-12-01T00:00:00.000Z",
                }],
            })
            .to_string()
        );
    }

    #[test]
    fn a_payment_is_started_once_it_is_claimed_or_the_provider_has_it() {
        for (claimed, reference, started) in [
            (false, Value::Null, false),
            (true, Value::Null, true),
            (false, json!("pi_1"), true),
        ] {
            let state = json!({
                "status": "quoted", "refunds": {},
                "submissionClaimed": claimed, "processorPaymentReference": reference,
            });
            let row = json!({ "funding_id": "wfp_1", "state": state });
            let told = item(row.as_object().unwrap()).unwrap();
            assert_eq!(told["paymentStarted"], started);
        }
    }

    #[test]
    fn a_matter_is_told_without_what_an_operator_wrote_or_the_provider_said() {
        let answered = "2026-12-03T00:00:00.000Z";
        let state = |matters: Value| {
            let state = json!({ "status": "captured", "refunds": {}, "refundAttention": matters });
            let row = json!({ "funding_id": "wfp_1", "state": state });
            item(row.as_object().unwrap()).map(|told| told["refundAttention"].clone())
        };
        let told = state(json!([
            {
                "reason": "reservation-after-refusal", "at": answered,
                "reservation": { "refundId": "wfr_1", "accountId": "acc_1", "amount": "5.00" },
                "acknowledgement": { "by": "usr_1", "reason": "seen", "at": answered },
            },
            {
                "reason": "unknown-refund-identity",
                "observation": {
                    "refundId": null, "processorRefundReference": "re_1", "amount": "5.00",
                    "currencyCode": "usd", "status": "failed", "evidenceId": "evt_1", "at": answered,
                },
            },
        ]));
        let right = json!([
            {
                "reason": "reservation-after-refusal", "refundId": "wfr_1", "status": null, "at": answered,
            },
            {
                "reason": "unknown-refund-identity", "refundId": null, "status": "failed", "at": answered,
            },
        ]);
        assert_eq!(told.ok(), Some(right));
        assert_eq!(state(Value::Null).ok(), Some(json!([])));
        for unread in [
            json!("one"),
            json!([{ "reason": "reservation-after-refusal" }]),
            json!([{}]),
        ] {
            assert!(state(unread).is_err());
        }
    }
}
