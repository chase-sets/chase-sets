//! What an account can do with its money now: `GET /account-status` of `api.ts`.

use crate::{
    Stop, milliseconds,
    payouts::{View, availability},
    readiness::{self, Readiness},
    wallet::{self, Spendable},
};
use chase_sets_api_mounts::money;
use chase_sets_event_store::{DbError, Pool, now};
use chase_sets_payments_account_limits::Pools;
use serde_json::{Value, json};

pub async fn read(
    db: &Pool,
    waits: Pools<'_>,
    account: &str,
    may_request: bool,
) -> Result<Value, Stop> {
    let mut session = db.session().await?;
    let wallet = wallet::read(&mut session, account).await?;
    let readiness = readiness::read(&mut session, account).await?;
    drop(session);
    let spendable = wallet::spendable(db, waits, &wallet).await?;
    let now = milliseconds(&now())?;
    Ok(told(
        account,
        &wallet,
        &spendable,
        &readiness,
        may_request,
        now,
    )?)
}

fn told(
    account: &str,
    wallet: &Value,
    spendable: &Spendable,
    readiness: &Readiness,
    may_request: bool,
    now: i64,
) -> Result<Value, DbError> {
    let may = availability(wallet, readiness, may_request, &View::Account, now)?;
    let mut next_actions = Vec::new();
    if !readiness.is_ready() {
        next_actions.push("finish-payout-setup");
    }
    if may["can_request"] == true {
        next_actions.push("request-payout");
    }
    let mut told = json!({
        "account_id": account,
        "wallet": {
            "currency_code": wallet["currency_code"],
            "pending_balance_amount": wallet["pending_balance_amount"],
            "available_balance_amount": wallet["available_balance_amount"],
            "prepaid_balance_amount": wallet["prepaid_balance_amount"],
            "spendable_balance_amount": spendable.amount,
            "can_use_balance_credit": money::stored(&spendable.amount)? > 0,
        },
        "payout_setup": {
            "status": readiness.get("status"),
            "ready": readiness.is_ready(),
            "onboarding_status": readiness.get("onboarding_status"),
            "transfer_capability_status": readiness.get("transfer_capability_status"),
            "payout_capability_status": readiness.get("payout_capability_status"),
            "payout_destination_status": readiness.get("payout_destination_status"),
            "missing_requirements": readiness.get("missing_requirements"),
            "advisory_requirements": readiness.get("advisory_requirements"),
            "disabled_reason": readiness.get("disabled_reason"),
            "requirements_deadline": readiness.get("requirements_deadline"),
            "last_checked_at": readiness.get("updated_at"),
            "steps": readiness.steps(),
        },
        "payouts": {
            "can_request": may["can_request"],
            "unavailable_reasons": may["unavailable_reasons"],
            "unavailable_reason_details": may["unavailable_reason_details"],
        },
        "restrictions": may["unavailable_reasons"],
        "next_actions": next_actions,
    });
    spendable.tell_waiting(&mut told["wallet"])?;
    Ok(told)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_settlement_fulfillment_source_runner::wallet::Waiting;

    /// 2026-12-01T10:00:00Z
    const NOW: i64 = 1_796_119_200_000;

    fn next_actions(
        [available, spendable]: [&str; 2],
        readiness: Value,
        may_request: bool,
    ) -> (Value, Value) {
        let wallet = json!({
            "currency_code": "usd",
            "pending_balance_amount": "2.00",
            "available_balance_amount": available,
            "negative_balance_status": "in-good-standing",
        });
        let readiness = Readiness::example(readiness);
        let spendable = Spendable {
            amount: spendable.to_owned(),
            waiting: None,
        };
        let mut told = told("acc_1", &wallet, &spendable, &readiness, may_request, NOW).unwrap();
        assert_eq!(told["restrictions"], told["payouts"]["unavailable_reasons"]);
        (
            told["next_actions"].take(),
            told["wallet"]["can_use_balance_credit"].take(),
        )
    }

    #[test]
    fn a_wallet_with_added_money_always_says_what_waits() {
        let waits = |id: &str, amount: &str, at: Option<&str>| Waiting {
            funding: id.to_owned(),
            amount: amount.to_owned(),
            spendable: at.map(str::to_owned),
        };
        let at = "2026-12-04T10:00:00.000Z";
        let some = vec![
            waits("wfp_1", "5.00", Some(at)),
            waits("wfp_2", "1.10", None),
        ];
        for (waiting, expected) in [
            (None, json!({})),
            (
                Some(Vec::new()),
                json!({ "prepaid_waiting_amount": "0.00", "prepaid_waiting": [] }),
            ),
            (
                Some(some),
                json!({
                    "prepaid_waiting_amount": "6.10",
                    "prepaid_waiting": [
                        { "funding_id": "wfp_1", "amount": "5.00", "available_at": at },
                        { "funding_id": "wfp_2", "amount": "1.10", "available_at": null },
                    ],
                }),
            ),
        ] {
            let amount = "3.00".to_owned();
            let mut told = json!({});
            Spendable { amount, waiting }
                .tell_waiting(&mut told)
                .unwrap();
            assert_eq!(told, expected);
        }
    }

    #[test]
    fn an_account_is_told_what_it_can_do_next() {
        let ready = json!({
            "status": "ready",
            "missing_requirements": [],
            "updated_at": "2026-12-01T09:00:00.000Z",
        });
        for (balances, readiness, may_request, actions, credit) in [
            (
                ["0.00", "0.00"],
                json!({}),
                true,
                json!(["finish-payout-setup"]),
                false,
            ),
            (
                ["5.00", "5.00"],
                ready.clone(),
                true,
                json!(["request-payout"]),
                true,
            ),
            (["5.00", "5.00"], ready.clone(), false, json!([]), true),
            // Money added by card buys, and is never paid out.
            (["0.00", "5.00"], ready.clone(), true, json!([]), true),
            (["0.00", "0.00"], ready.clone(), true, json!([]), false),
            (["-5.00", "-5.00"], ready, true, json!([]), false),
        ] {
            assert_eq!(
                next_actions(balances, readiness, may_request),
                (actions, json!(credit)),
                "{balances:?} {may_request}"
            );
        }
    }
}
