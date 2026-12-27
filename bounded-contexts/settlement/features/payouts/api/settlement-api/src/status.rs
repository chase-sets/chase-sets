//! What an account can do with its money now: `GET /account-status` of `api.ts`.

use crate::{
    Stop, milliseconds,
    payouts::{View, availability},
    readiness::{self, Readiness},
    wallet,
};
use chase_sets_api_mounts::money;
use chase_sets_event_store::{DbError, Session, now};
use serde_json::{Value, json};

pub async fn read(db: &mut Session, account: &str, may_request: bool) -> Result<Value, Stop> {
    let wallet = wallet::read(db, account).await?;
    let readiness = readiness::read(db, account).await?;
    let spendable = wallet::spendable(db, &wallet).await?;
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
    spendable: &str,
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
    Ok(json!({
        "account_id": account,
        "wallet": {
            "currency_code": wallet["currency_code"],
            "pending_balance_amount": wallet["pending_balance_amount"],
            "available_balance_amount": wallet["available_balance_amount"],
            "prepaid_balance_amount": wallet["prepaid_balance_amount"],
            "spendable_balance_amount": spendable,
            "can_use_balance_credit": money::stored(spendable)? > 0,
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
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let mut told = told("acc_1", &wallet, spendable, &readiness, may_request, NOW).unwrap();
        assert_eq!(told["restrictions"], told["payouts"]["unavailable_reasons"]);
        (
            told["next_actions"].take(),
            told["wallet"]["can_use_balance_credit"].take(),
        )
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
