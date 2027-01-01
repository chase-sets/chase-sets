//! What an account added to its balance: two `GET`s of `wallet-funding/api/route.ts`, as `account-view.ts`
//! tells it. Every field is named here, so what a funding holds besides is not answered.

pub mod books;
pub mod reviewed;
pub mod till;

use crate::{Row, payments::MOST_EVENTS, renamed, text};
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{Bind, all, unread},
};
use chase_sets_event_store::{Pool, is_id, read_stream};
use chase_sets_payments_wallet_funding_outcome_runner::asked::refund_before;
use chase_sets_payments_wallet_funding_runner::{FUNDING_STREAM, evolve, initial_state};
use chase_sets_projection_runner::time;
use http::StatusCode;
use serde_json::{Value, json};

const LATEST: &str = "\
SELECT funding_id, state
FROM payments_wallet_funding_pages
WHERE account_id = $1
ORDER BY funding_id DESC
LIMIT 100";

pub async fn list(db: &Pool, account: &str) -> Result<Answer, Failed> {
    let rows = all(db, LATEST, &[Bind::Text(account)]).await?;
    let items = rows.iter().map(|row| {
        let state = row.get("state").ok_or_else(unread)?;
        listed(text(row, "funding_id")?, state)
    });
    let items: Result<Vec<Row>, Failed> = items.collect();
    Ok(Answer::ok(json!({ "items": items? })))
}

/// One of the account's own, as its own events tell it, also where the page behind the list is late. Another account's
/// is not found.
pub async fn single(db: &Pool, account: &str, id: &str) -> Result<Answer, Failed> {
    let state = if is_id("wfp", id) {
        let mut session = db.session().await?;
        let stream = format!("{FUNDING_STREAM}{id}");
        let events = read_stream(&mut session, &stream, MOST_EVENTS).await?;
        folded(events.iter().map(|it| (it.kind.as_str(), &it.payload)))?
    } else {
        Value::Null
    };
    if state["quote"]["accountId"] != account {
        let status = StatusCode::NOT_FOUND;
        return Ok(Answer::refused(status, "funding_not_found", None));
    }
    Ok(Answer::ok(Value::Object(listed(id, &state)?)))
}

/// `evolveWalletFunding` over a whole stream.
pub(crate) fn folded<'a>(
    events: impl Iterator<Item = (&'a str, &'a Value)>,
) -> Result<Value, Failed> {
    let malformed = || Failed("a wallet funding's events could not be read".into());
    let mut state = initial_state();
    for (kind, payload) in events {
        let payload = payload.as_object().ok_or_else(malformed)?;
        state = evolve(state, kind, payload).map_err(|_| malformed())?;
    }
    Ok(Value::Object(state))
}

/// `accountFundingListView`
pub(crate) fn listed(id: &str, state: &Value) -> Result<Row, Failed> {
    let mut item = Row::from_iter([("fundingId".to_owned(), id.into())]);
    item.extend(quoted(&state["quote"])?);
    item.extend(kept(state, ["status"]));
    // A payment can be started for a quote nobody confirmed, whose status still says quoted.
    let started = state["submissionClaimed"] == true
        || state.get("processorPaymentReference") != Some(&Value::Null);
    item.insert("paymentStarted".into(), started.into());
    if state["bankFailure"].is_string() && state["capturedAt"].is_null() {
        item.extend(kept(state, ["bankFailure", "bankFailedAt"]));
    }
    item.extend(kept(state, ["refundedAmount", "capturedAt"]));
    item.insert("refundAttention".into(), matters(state)?);
    let refunds = refunds(state)?.into_iter().map(|(_, refund)| refund);
    item.insert("refunds".into(), refunds.collect());
    Ok(item)
}

/// `accountQuoteView` without the funding's name.
fn quoted(quote: &Value) -> Result<Row, Failed> {
    let mut told = kept(quote, QUOTE);
    let Some(quote) = quote.as_object() else {
        return Ok(told);
    };
    let method = quote.get("paymentMethodCategory").and_then(Value::as_str);
    if let Some(method) = method.filter(|method| !method.is_empty()) {
        told.insert("paymentMethodCategory".into(), method.into());
    }
    if let Some(before) = refund_before(quote).map_err(|_| unread())? {
        let before = time::iso(before).ok_or_else(unread)?;
        told.insert("refundBefore".into(), before.into());
    }
    Ok(told)
}

/// `accountFundingView`: a funding as its account is told of it when it creates it.
pub(crate) fn whole(state: &Value) -> Result<Value, Failed> {
    let mut told = Row::new();
    let quote = &state["quote"];
    let quote = if quote.is_object() {
        let mut own = kept(quote, ["fundingId"]);
        own.extend(quoted(quote)?);
        own.into()
    } else {
        Value::Null
    };
    told.insert("quote".into(), quote);
    told.extend(kept(
        state,
        [
            "status",
            "processorPaymentReference",
            "processorRedirectUrl",
            "submissionClaimed",
            "capturedAt",
            "refundedAmount",
        ],
    ));
    let refunds: Row = refunds(state)?.into_iter().collect();
    told.insert("refunds".into(), refunds.into());
    told.insert("refundAttention".into(), matters(state)?);
    Ok(told.into())
}

/// `accountRefundRequestView`
pub(crate) fn requested(operation: &Value) -> Row {
    let mut told = kept(operation, REFUND);
    told.extend(kept(operation, ["fundingId", "accountId", "currencyCode"]));
    told
}

fn matters(state: &Value) -> Result<Value, Failed> {
    match &state["refundAttention"] {
        Value::Null => Ok(json!([])),
        matters => {
            let matters = matters.as_array().ok_or_else(unread)?;
            let matters: Vec<Row> = matters.iter().map(attention).collect::<Result<_, _>>()?;
            Ok(json!(matters))
        }
    }
}

/// Each refund under its id, in the order they were first recorded.
fn refunds(state: &Value) -> Result<Vec<(String, Value)>, Failed> {
    let refunds = state["refunds"].as_object().ok_or_else(unread)?;
    let refunds = refunds.iter().map(|(id, one)| {
        let refund = kept(there(one)?, REFUND);
        Ok((id.clone(), refund.into()))
    });
    refunds.collect()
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
        let told = listed("wfp_1", &row["state"]).unwrap();
        assert_eq!(
            Value::Object(told).to_string(),
            json!({
                "fundingId": "wfp_1", "accountId": "acc_1", "requestedAmount": "20.00",
                "quoteFingerprint": "abc", "paymentMethodCategory": "card", "status": "captured",
                "paymentStarted": true,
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
    fn whoever_creates_a_funding_is_told_all_of_it_but_what_operators_and_the_provider_know() {
        let mut state = json!({
            "quote": { "accountId": "acc_1", "fundingId": "wfp_1", "paymentMethodCategory": "card" },
            "status": "captured", "processorPaymentReference": "pi_1", "processorRedirectUrl": null,
            "submissionClaimed": true, "capturedAt": null, "refundedAmount": "0.00", "disputes": { "dp_1": "won" },
            "refunds": { "wfr_1": { "refundId": "wfr_1", "status": "pending", "reservationId": "prr_1" } },
        });
        assert_eq!(
            whole(&state).unwrap().to_string(),
            json!({
                "quote": { "fundingId": "wfp_1", "accountId": "acc_1", "paymentMethodCategory": "card" },
                "status": "captured",
                "processorPaymentReference": "pi_1", "processorRedirectUrl": null, "submissionClaimed": true,
                "capturedAt": null, "refundedAmount": "0.00",
                "refunds": { "wfr_1": { "refundId": "wfr_1", "status": "pending" } }, "refundAttention": [],
            })
            .to_string()
        );
        state["quote"] = Value::Null;
        assert_eq!(whole(&state).unwrap()["quote"], Value::Null);
    }

    #[test]
    fn a_debit_is_told_with_why_it_failed_and_until_when_it_can_be_refunded() {
        let mut state = json!({
            "quote": { "quotedAt": "2026-07-01T00:00:00.000Z", "paymentMethodCategory": "bank-account" },
            "status": "cancelled", "bankFailure": "insufficient-funds", "capturedAt": null, "refunds": {},
            "bankFailedAt": "2026-07-04T00:00:00.000Z",
        });
        let told = listed("wfp_1", &state).unwrap();
        assert_eq!(told["refundBefore"], "2026-12-28T00:00:00.000Z");
        assert_eq!(told["bankFailure"], "insufficient-funds");
        assert_eq!(told["bankFailedAt"], state["bankFailedAt"]);
        // Money that came after all is there.
        state["capturedAt"] = json!("2026-07-05T00:00:00.000Z");
        let told = listed("wfp_1", &state).unwrap();
        assert_eq!(told.get("bankFailure"), None);
        assert_eq!(told.get("bankFailedAt"), None);
        state["quote"]["quotedAt"] = json!("soon");
        assert!(listed("wfp_1", &state).is_err());
    }

    #[test]
    fn a_refund_is_told_with_whose_it_is() {
        let refund = json!({
            "accountId": "acc_1", "fundingId": "wfp_1", "refundId": "wfr_1", "currencyCode": "usd", "amount": "5.00",
            "status": "refused", "exception": "authority-refused", "updatedAt": "then", "providerIdempotencyKey": "key",
        });
        assert_eq!(
            Value::Object(requested(&refund)).to_string(),
            json!({
                "refundId": "wfr_1", "amount": "5.00", "status": "refused", "exception": "authority-refused",
                "updatedAt": "then", "fundingId": "wfp_1", "accountId": "acc_1", "currencyCode": "usd",
            })
            .to_string()
        );
    }

    #[test]
    fn a_funding_is_what_its_events_say_and_nothing_else_is_one() {
        let quoted = json!({ "accountId": "acc_1", "requestedAmount": "20.00" });
        let refunded = json!({ "refundId": "wfr_1", "refundAmount": "5.00" });
        let events = [
            ("payments.wallet-funding-quoted", &quoted),
            (
                "payments.wallet-funding-captured",
                &json!({ "occurredAt": "then" }),
            ),
            ("payments.wallet-funding-refunded", &refunded),
        ];
        let state = folded(events.into_iter()).unwrap();
        assert_eq!(state["quote"], quoted);
        assert_eq!(state["status"], "partially-refunded");
        assert_eq!(state["refundedAmount"], "5.00");
        assert_eq!(folded(std::iter::empty()).unwrap()["quote"], Value::Null);
        for (kind, payload) in [
            ("payments.wallet-funding-other", &quoted),
            ("payments.wallet-funding-quoted", &json!("text")),
            (
                "payments.wallet-funding-refunded",
                &json!({ "refundAmount": "x" }),
            ),
        ] {
            assert!(folded([(kind, payload)].into_iter()).is_err(), "{kind}");
        }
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
            let told = listed("wfp_1", &state).unwrap();
            assert_eq!(told["paymentStarted"], started);
        }
    }

    #[test]
    fn a_matter_is_told_without_what_an_operator_wrote_or_the_provider_said() {
        let answered = "2026-12-03T00:00:00.000Z";
        let state = |matters: Value| {
            let state = json!({ "status": "captured", "refunds": {}, "refundAttention": matters });
            listed("wfp_1", &state).map(|told| told["refundAttention"].clone())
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
