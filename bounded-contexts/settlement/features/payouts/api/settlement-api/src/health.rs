//! What an operator reads of the platform's money as a whole: what it has at Stripe next to the payouts on their
//! way, the wallets that owe money, and the closed accounts that still have some. `getPlatformBalanceForecast`,
//! `getProviderHealth`, the lists of `wallets/read-model/queries.ts` and
//! `wallets/read-model/closed-account-balances.ts`.

use crate::{
    Stop, cents, count, milliseconds, objects,
    operations::{self, Filter},
    refused,
    signals::Signal,
    wallet::wallet,
};
use chase_sets_api_mounts::{Failed, money};
use chase_sets_event_store::{DbError, Pool, Type, column};
use chase_sets_stripe::Stripe;
use serde_json::{Value, json};

const NEGATIVE: &str = concat!(
    "SELECT ",
    wallet!(),
    " FROM settlement_wallet_pages WHERE negative_balance_status <> 'in-good-standing' \
    ORDER BY negative_balance_started_at NULLS LAST, account_id LIMIT 25"
);

const NEGATIVE_COUNT: &str = "SELECT COUNT(*) FROM settlement_wallet_pages WHERE negative_balance_status <> 'in-good-standing'";

/// Captured payments whose wallet balance was no longer all there when they were captured.
const SHORTFALLS: &str = concat!(
    "SELECT ",
    object!(
        payment_id,
        account_id,
        applied_amount text,
        currency_code,
        captured_at time,
        available_balance_amount text,
        negative_balance_started_at time,
        hold_release_reason,
        hold_released_at time,
    ),
    " FROM (SELECT entry.payment_id, entry.account_id, entry.amount AS applied_amount, entry.currency_code, entry.posted_at AS captured_at, \
        wallet.available_balance_amount, wallet.negative_balance_started_at, hold.release_reason AS hold_release_reason, hold.released_at AS hold_released_at \
        FROM settlement_wallet_pages AS wallet JOIN settlement_ledger_entry_pages AS entry ON entry.account_id = wallet.account_id \
        LEFT JOIN settlement_wallet_spend_holds AS hold ON hold.hold_id = 'hold_balance_credit_' || entry.payment_id \
        WHERE wallet.negative_balance_status <> 'in-good-standing' AND entry.kind = 'platform-purchase' AND entry.direction = 'debit' \
        AND entry.payment_id IS NOT NULL AND entry.ledger_entry_id = 'led_balance_credit_' || entry.payment_id \
        AND (entry.posted_at >= wallet.negative_balance_started_at OR hold.release_reason = 'expired')) AS shortfall \
    ORDER BY captured_at DESC, payment_id DESC LIMIT 25"
);

/// Of Identity's database.
const CLOSED: &str = "SELECT account_id FROM identity_accounts \
    WHERE status = 'closed' AND account_id > $1 ORDER BY account_id LIMIT $2";

/// Those of some accounts whose wallet is not empty, whether its amounts add up to nothing, and how many there are.
const LEFT_OVER: &str = concat!(
    "SELECT ",
    object!(
        account_id,
        currency_code,
        available_balance_amount text,
        pending_balance_amount text,
        prepaid_balance_amount text,
        updated_at time,
    ),
    ", available_balance_amount + pending_balance_amount + prepaid_balance_amount = 0, COUNT(*) OVER () \
    FROM settlement_wallet_pages WHERE account_id = ANY($1) \
    AND (available_balance_amount <> 0 OR pending_balance_amount <> 0 OR prepaid_balance_amount <> 0) \
    ORDER BY 2, updated_at NULLS FIRST, account_id LIMIT 25"
);

/// What the payouts on their way take, as `listPayoutsNeedingReconciliation` finds them for a forecast.
const SENT: &str = concat!(
    "SELECT ",
    object!(amount text, net_amount text, currency_code),
    " FROM settlement_payout_pages WHERE status = 'in-transit' ORDER BY updated_at, payout_id LIMIT 500"
);

/// How many of each list `GET /money-health` shows.
const SHOWN: usize = 25;

/// `CLOSED_ACCOUNTS_PER_READ`
const ACCOUNTS_PER_READ: usize = 1_000;

const CURRENCY: &str = "usd";

/// `getPlatformBalanceForecast`: what the platform has at Stripe, and what is left of it when every payout on its
/// way is paid. No connection waits for Stripe.
pub async fn forecast(db: &Pool, stripe: &Stripe) -> Result<Value, Stop> {
    let mut session = db.session().await?;
    let sent = session
        .query_into(SENT, &[], |rows| objects(&rows))
        .await??;
    drop(session);
    let available = stripe
        .balance_shown(CURRENCY)
        .await
        .map_err(|error| Failed(format!("the platform's balance: {error:?}")))?;
    told(available, &sent).map_err(|message| refused(&message))
}

/// What it says, or which of its amounts is none.
fn told(available: i64, sent: &[Value]) -> Result<Value, String> {
    let available = money::within(available)
        .ok_or("Platform available amount must be a valid signed decimal.")?;
    let demand = demand(sent)?;
    let left = money::less(available, demand)
        .map_err(|_| "Platform balance forecast must be a valid signed decimal.")?;
    Ok(json!({
        "currency_code": CURRENCY,
        "available_amount": money::amount(available),
        "pending_payout_demand_amount": money::amount(demand),
        "forecast_after_pending_demand_amount": money::amount(left),
    }))
}

/// What is still to be sent of these payouts, in cents.
fn demand(payouts: &[Value]) -> Result<i64, String> {
    let nets: Vec<i64> = payouts
        .iter()
        .filter(|one| one["currency_code"] == CURRENCY)
        .map(|payout| {
            let net = payout["net_amount"].as_str().or(payout["amount"].as_str());
            cents(net.unwrap_or_default(), "In-transit payout amount", true)
        })
        .collect::<Result<_, _>>()?;
    // As many as are read, each of them money, are far from more than this holds.
    money::within(nets.iter().sum())
        .ok_or_else(|| "Pending payout demand amount must be a valid decimal.".into())
}

/// `getProviderHealth` of a host that has an account at Stripe.
pub fn provider() -> Value {
    Signal::ProviderChecked.record(None, None);
    json!({
        "provider_name": "stripe",
        "adapter_mode": "provider",
        "webhook_signature_required": true,
        "webhook_failure_classes": [
            "signature-invalid",
            "unknown-event",
            "schema-mismatch",
            "handler-failure",
            "inbox-conflict",
        ],
        "platform_balance_supported": true,
        "connected_account_payouts_supported": true,
    })
}

/// `GET /money-health`: the payouts of one account or, without one, of all. Only who reads all of them is told of
/// closed accounts, and the rest is told when those cannot be read.
pub async fn money(
    settlement: &Pool,
    identity: &Pool,
    stripe: &Stripe,
    account: Option<&str>,
) -> Result<Value, Stop> {
    let provider = provider();
    let mut db = settlement.session().await?;
    let payouts = operations::listed(&mut db, account, Filter::All, SHOWN as i64).await?;
    let runs = operations::last_runs(&mut db, 10).await?;
    let negative = objects(&db.query(NEGATIVE, &[]).await?)?;
    let negative_total = count(&mut db, NEGATIVE_COUNT, &[]).await?;
    let shortfalls = objects(&db.query(SHORTFALLS, &[]).await?)?;
    drop(db);
    let closed = match account {
        None => Some(closed(settlement, identity).await),
        Some(_) => None,
    };
    let mut told = json!({
        "payouts_needing_attention": payouts,
        "reconciliation_runs": runs,
        "platform_balance_forecast": forecast(settlement, stripe).await?,
        "provider_health": provider,
        "negative_balance_accounts": negative,
        "negative_balance_total": negative_total,
        "balance_credit_shortfalls": shortfalls,
    });
    if let Some(closed) = closed {
        let (status, items, total) = match closed {
            Ok((items, total)) => ("ok", items.into(), total.into()),
            Err(error) => {
                tracing::warn!(%error, "Closed accounts with money in their wallets could not be read.");
                ("unavailable", Value::Null, Value::Null)
            }
        };
        told["closed_account_balances_status"] = status.into();
        told["closed_account_balances"] = items;
        told["closed_account_balances_total"] = total;
    }
    Ok(told)
}

/// A closed account with money in its wallet, and where it stands in the list: amounts that add up to nothing come
/// last, and of each kind the longest unchanged first.
#[derive(Debug)]
struct LeftOver {
    cancels_out: bool,
    /// None when nobody knows, which is before every time.
    changed: Option<i64>,
    account: String,
    row: Value,
}

/// `createClosedAccountBalances`: the first of the closed accounts with money left, and how many there are. Identity
/// says which accounts are closed, a page at a time.
async fn closed(settlement: &Pool, identity: &Pool) -> Result<(Vec<Value>, i64), DbError> {
    let mut found = Vec::new();
    let mut total = 0;
    let mut after = String::new();
    loop {
        let limit = ACCOUNTS_PER_READ as i64;
        let rows = identity
            .session()
            .await?
            .query(CLOSED, &[(&after, Type::TEXT), (&limit, Type::INT8)])
            .await?;
        let accounts: Vec<String> = rows
            .iter()
            .map(|row| column(row, 0))
            .collect::<Result<_, _>>()?;
        let Some(last) = accounts.last() else {
            break;
        };
        after.clone_from(last);
        let rows = settlement
            .session()
            .await?
            .query(LEFT_OVER, &[(&accounts, Type::TEXT_ARRAY)])
            .await?;
        if let Some(row) = rows.first() {
            let here: i64 = column(row, 2)?;
            total += here;
        }
        for row in &rows {
            let told: Value = column(row, 0)?;
            found.push(LeftOver {
                cancels_out: column(row, 1)?,
                changed: told["updated_at"].as_str().map(milliseconds).transpose()?,
                account: told["account_id"].as_str().unwrap_or_default().to_owned(),
                row: told,
            });
        }
        first(&mut found);
        if accounts.len() < ACCOUNTS_PER_READ {
            break;
        }
    }
    Ok((found.into_iter().map(|one| one.row).collect(), total))
}

/// Puts them in order, and keeps as many as are shown.
fn first(found: &mut Vec<LeftOver>) {
    found.sort_by(|one, other| {
        let place = |of: &LeftOver| (of.cancels_out, of.changed);
        place(one)
            .cmp(&place(other))
            .then_with(|| one.account.cmp(&other.account))
    });
    found.truncate(SHOWN);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_forecast_is_what_is_left_when_every_payout_is_paid() {
        let sent = |net: &str| [json!({ "currency_code": "usd", "net_amount": net })];
        for (available, demand, left) in [
            (10_050, "5.5", ["100.50", "5.50", "95.00"]),
            (0, "0.01", ["0.00", "0.01", "-0.01"]),
            (-250, "0.00", ["-2.50", "0.00", "-2.50"]),
        ] {
            let told = told(available, &sent(demand)).unwrap();
            let [has, owes, after] = left;
            assert_eq!(
                told.to_string(),
                format!(
                    r#"{{"currency_code":"usd","available_amount":"{has}","pending_payout_demand_amount":"{owes}","forecast_after_pending_demand_amount":"{after}"}}"#
                )
            );
        }
        let most = "9999999999.99";
        for (available, sent, wrong) in [
            (
                i64::MAX,
                &sent("none")[..],
                "Platform available amount must be a valid signed decimal.",
            ),
            (
                0,
                &sent("none"),
                "In-transit payout amount must be a valid decimal.",
            ),
            (
                0,
                &[sent(most), sent("0.01")].concat(),
                "Pending payout demand amount must be a valid decimal.",
            ),
            (
                -1,
                &sent(most),
                "Platform balance forecast must be a valid signed decimal.",
            ),
        ] {
            assert_eq!(told(available, sent).unwrap_err(), wrong);
        }
    }

    #[test]
    fn what_is_on_its_way_is_what_sellers_get() {
        let payout = |net: Value, currency: &str| json!({ "amount": "10.00", "net_amount": net, "currency_code": currency });
        let sent = [
            payout(json!("9.75"), "usd"),
            // One from before there were fees.
            payout(Value::Null, "usd"),
            payout(json!("0.00"), "usd"),
            payout(json!("1.00"), "eur"),
        ];
        assert_eq!(demand(&sent).unwrap(), 1_975);
        assert_eq!(demand(&[]).unwrap(), 0);
        for wrong in ["-1.00", "one", "1.005"] {
            assert!(demand(&[payout(json!(wrong), "usd")]).is_err(), "{wrong}");
        }
    }

    #[test]
    fn the_longest_unchanged_come_first_and_the_settled_last() {
        let one = |account: &str, cancels_out, changed| LeftOver {
            cancels_out,
            changed,
            account: account.into(),
            row: account.into(),
        };
        let mut found = vec![
            one("acc_settled", true, None),
            one("acc_new", false, Some(9)),
            one("acc_b", false, Some(3)),
            one("acc_a", false, Some(3)),
            one("acc_unknown", false, None),
        ];
        first(&mut found);
        let accounts: Vec<_> = found.iter().map(|one| one.account.as_str()).collect();
        let told = ["acc_unknown", "acc_a", "acc_b", "acc_new", "acc_settled"];
        assert_eq!(accounts, told);
        found.extend((0..40).map(|at| one(&format!("acc_{at}"), false, Some(5))));
        first(&mut found);
        assert_eq!(found.len(), SHOWN);
        assert!(found.iter().all(|one| !one.cancels_out));
    }
}
