//! What paying for orders costs, and how a payment that did not succeed is tried again:
//! `getCheckoutStatus`, `previewCheckoutStatus` and `getCheckoutRecoveryOptions` of `runtime.ts`.
//!
//! No part is ever paid from a balance here. That needs the buyer's agreement to the current Terms
//! of Service, and the ones that are published cannot be agreed to yet, which `incumbent_tests.rs`
//! watches.

use crate::{Row, fees, orders, payments, text};
use chase_sets_api_mounts::{
    Answer, Failed, Query, money,
    rows::{Bind, all, unread},
};
use chase_sets_event_store::{Pool, now, read_stream};
use chase_sets_payments_account_limits::Pools;
use chase_sets_projection_runner::js;
use chase_sets_settlement_fulfillment_source_runner::wallet::{Rule, Wallet, stream};
use http::StatusCode;
use serde_json::{Value, json};
use std::collections::HashMap;

const ORDERS: &str = "\
SELECT order_id, status, total_amount::text AS total_amount
FROM payments_order_inputs
WHERE buyer_account_id = $1
  AND order_id = ANY($2)";

/// `getWallet` and `getAccountActiveSpendHoldAmount`
const BALANCE: &str = "\
SELECT
  available_balance_amount::text AS available,
  prepaid_balance_amount::text AS prepaid,
  held.amount AS held
FROM settlement_wallet_pages
CROSS JOIN (
  SELECT COALESCE(SUM(amount - prepaid_amount), 0)::text AS amount
  FROM settlement_wallet_spend_holds
  WHERE account_id = $1
    AND status = 'active'
) AS held
WHERE account_id = $1";

pub(crate) const RECOVERY: &str = "checkout-recovery";
pub(crate) const NOT_DOLLARS: &str = "Only USD payments are supported.";
pub(crate) const NOTHING_TO_PAY: (&str, &str) = (
    "no-payable-order-balance",
    "There is no payable order balance.",
);
pub(crate) const TERMS_NOT_ACCEPTED: (&str, &str) = (
    "wallet-terms-not-accepted",
    "Accept the current Terms of Service to use wallet balance as payment.",
);

const DOLLARS: &str = "usd";
const INVALID: &str = "validation_failed";

/// Why a read ends without an answer.
#[derive(Debug, PartialEq)]
pub(crate) enum Stop {
    /// `PaymentsDomainError`: its code and what the caller is told.
    Refused(&'static str, String),
    Failed(Failed),
}

impl From<Failed> for Stop {
    fn from(failed: Failed) -> Self {
        Self::Failed(failed)
    }
}

fn refused(message: impl Into<String>) -> Stop {
    Stop::Refused(INVALID, message.into())
}

/// The databases a read asks.
pub struct Checkout<'a> {
    pub payments: &'a Pool,
    pub settlement: &'a Pool,
    pub identity: &'a Pool,
    pub terms: &'a Pool,
    pub account: &'a str,
}

/// How the buyer means to pay.
#[derive(Debug, PartialEq)]
struct Means {
    /// What to take from the balance, in cents.
    credit: i64,
    method: &'static str,
}

/// `normalizeMoneyAmount`
pub(crate) fn asked_money(field: &str, text: &str) -> Result<i64, Stop> {
    let text = js::trim(text);
    let cents = money::cents(text).filter(|_| !text.starts_with('-'));
    cents.ok_or_else(|| refused(format!("{field} must be a valid decimal.")))
}

/// `normalizeMarketplaceCheckoutFeePaymentMethodCategory`
pub(crate) fn method(asked: Option<&str>) -> &'static str {
    match js::trim(asked.unwrap_or_default()) {
        "bank-account" | "bank_account" | "bank" => "bank-account",
        "platform-credit" | "platform_credit" | "credit" => fees::CREDIT,
        _ => "card",
    }
}

fn means(query: &Query) -> Result<Means, Stop> {
    let currency = js::trim(query.get("currencyCode").unwrap_or(DOLLARS));
    if !currency.eq_ignore_ascii_case(DOLLARS) {
        return Err(refused(NOT_DOLLARS));
    }
    let credit = query.get("requestedBalanceCreditAmount").unwrap_or("0.00");
    Ok(Means {
        credit: asked_money("Balance credit amount", credit)?,
        method: method(query.get("paymentMethodCategory")),
    })
}

fn told(answer: Result<Value, Stop>) -> Result<Answer, Failed> {
    match answer {
        Ok(body) => Ok(Answer::ok(body)),
        Err(Stop::Refused(code, message)) => {
            Ok(Answer::error(StatusCode::BAD_REQUEST, code, &message))
        }
        Err(Stop::Failed(failed)) => Err(failed),
    }
}

/// `preview` for a card and no balance, which asks for nothing but the fee in force.
pub async fn by_card(terms: &Pool, amount: &str) -> Result<Answer, Failed> {
    let status = async {
        let amount = asked_money("Checkout amount", amount)?;
        let means = Means {
            credit: 0,
            method: method(None),
        };
        let (policy, _) = fees::in_force(terms).await?;
        Ok(priced(&policy, &[], amount, &means, false)?)
    };
    told(status.await)
}

impl Checkout<'_> {
    pub async fn status(&self, query: &Query) -> Result<Answer, Failed> {
        let status = async {
            let ids = orders::asked(query).map_err(refused)?;
            let amount = self.total(&ids).await?;
            self.cost(&ids, amount, &means(query)?).await
        };
        told(status.await)
    }

    pub async fn preview(&self, query: &Query) -> Result<Answer, Failed> {
        let status = async {
            let amount = asked_money("Checkout amount", query.get("amount").unwrap_or("0.00"))?;
            self.cost(&[], amount, &means(query)?).await
        };
        told(status.await)
    }

    /// Every refusal has the same code here.
    pub async fn recovery(&self, query: &Query) -> Result<Answer, Failed> {
        told(self.recover(query).await.map_err(|stop| match stop {
            Stop::Refused(_, message) => refused(message),
            failed => failed,
        }))
    }

    async fn recover(&self, query: &Query) -> Result<Value, Stop> {
        let ids = orders::asked(query).map_err(refused)?;
        let means = means(query)?;
        let amount = self.total(&ids).await?;
        let status = self.cost(&ids, amount, &means).await?;
        let first = reference(self.account, &ids, DOLLARS, means.credit, means.method);
        let (reference, is_begun) = self.next(first).await?;
        let can_start = &status["can_start_payment"];
        let action = match can_start.as_bool() {
            _ if is_begun => "use-existing-payment",
            Some(true) => "start-payment",
            _ => "unavailable",
        };
        Ok(json!({
            "recovery_reference_id": reference,
            "can_recover": can_start,
            "recommended_action": action,
            "checkout_status": status,
        }))
    }

    /// `findCheckoutRecovery`: a payment that failed or was cancelled is followed by one that is
    /// named after it.
    async fn next(&self, first: String) -> Result<(String, bool), Failed> {
        let (db, account) = (self.payments, self.account);
        let mut reference = first.clone();
        loop {
            let named = payments::named(db, account, RECOVERY, &reference).await?;
            let payment = match &named {
                Some(named) => payments::recorded(db, account, &named.id).await?,
                None => None,
            };
            let Some(payment) = payment else {
                return Ok((reference, false));
            };
            if !matches!(text(&payment, "status")?, "failed" | "cancelled") {
                return Ok((reference, true));
            }
            reference = format!("{first}:after:{}", text(&payment, "payment_id")?);
        }
    }

    /// `loadAccountOrders` and `sumOrderAmounts`
    async fn total(&self, ids: &[&str]) -> Result<i64, Stop> {
        let binds = [Bind::Text(self.account), Bind::Texts(ids)];
        let rows = all(self.payments, ORDERS, &binds).await?;
        eligible(&rows, ids)?;
        sum(&rows)
    }

    /// `buildCheckoutStatusFromAmount`
    async fn cost(&self, ids: &[&str], amount: i64, means: &Means) -> Result<Value, Stop> {
        let is_withheld = amount > 0 && means.credit > 0 && self.has_balance().await?;
        let (policy, _) = fees::in_force(self.terms).await?;
        Ok(priced(&policy, ids, amount, means, is_withheld)?)
    }

    /// `resolveBalanceCredit`, as far as whether there is anything to spend.
    async fn has_balance(&self) -> Result<bool, Failed> {
        let binds = [Bind::Text(self.account)];
        let wallet = all(self.settlement, BALANCE, &binds).await?;
        let Some(wallet) = wallet.first() else {
            return Ok(false);
        };
        let cents = |column| money::cents(text(wallet, column)?).ok_or_else(unread);
        if cents("prepaid")? > 0 {
            return self.has_prepaid().await;
        }
        Ok(cents("available")? > cents("held")?)
    }

    /// Of a wallet that holds money added by card, only its events say what is set aside, and only Payments and
    /// Identity when the money stops waiting. Where they cannot say, all of it waits.
    async fn has_prepaid(&self) -> Result<bool, Failed> {
        let mut db = self.settlement.session().await?;
        let mut wallet = Wallet::default();
        for event in read_stream(&mut db, &stream(self.account), usize::MAX).await? {
            wallet
                .apply(&event.kind, &event.payload)
                .map_err(|_| Failed("a wallet's events could not be read".into()))?;
        }
        drop(db);
        let mut waits = Pools {
            payments: self.payments,
            identity: self.identity,
        };
        let warn = |line: &str| tracing::warn!("{line}");
        let (at, fundings) = (now(), wallet.fundings());
        let rule = Rule::asked(&mut waits, self.account, &at, &fundings, warn).await;
        let spendable = wallet.spendable(&rule);
        Ok(money::cents(&spendable).ok_or_else(unread)? > 0)
    }
}

/// `loadAccountOrders`: each of the orders is there and may be paid for now.
pub(crate) fn eligible(rows: &[Row], ids: &[&str]) -> Result<(), Stop> {
    let mut found = HashMap::new();
    for row in rows {
        found.insert(text(row, "order_id")?, row);
    }
    for id in ids {
        let order = found.get(id).ok_or_else(|| {
            Stop::Refused(
                "order_input_not_ready",
                format!("Order {id} was not found."),
            )
        })?;
        match text(order, "status")? {
            "pending-payment" => {}
            status => {
                let code = match status {
                    "pending-reservation" => "order_not_payment_ready",
                    _ => INVALID,
                };
                let message = format!("Order {id} is not eligible for payment in status {status}.");
                return Err(Stop::Refused(code, message));
            }
        }
    }
    Ok(())
}

/// `sumOrderAmounts`: what they cost together.
pub(crate) fn sum(orders: &[Row]) -> Result<i64, Stop> {
    let mut total = 0;
    for order in orders {
        total += match asked_money("Order total", text(order, "total_amount")?)? {
            0 => return Err(refused("Order total must be greater than zero.")),
            cents => cents,
        };
    }
    Ok(money::within(total).ok_or_else(unread)?)
}

/// `checkoutRecoveryReference`
pub(crate) fn reference(
    account: &str,
    ids: &[&str],
    currency: &str,
    credit: i64,
    method: &str,
) -> String {
    let mut ids = ids.to_vec();
    ids.sort_unstable();
    let (ids, credit) = (ids.join(","), money::amount(credit));
    [account, &ids, currency, &credit, method].join(":")
}

fn priced(
    policy: &Value,
    ids: &[&str],
    amount: i64,
    means: &Means,
    is_withheld: bool,
) -> Result<Value, Failed> {
    let quotes = fees::quotes(policy, amount)?;
    // An order that costs nothing is quoted for no method that takes money.
    let chosen = quotes
        .iter()
        .find(|quote| quote["payment_method_category"] == means.method)
        .unwrap_or(&quotes[0]);
    let mut reasons = Vec::new();
    if amount == 0 {
        reasons.push(NOTHING_TO_PAY);
    }
    if is_withheld {
        reasons.push(TERMS_NOT_ACCEPTED);
    }
    let codes: Vec<&str> = reasons.iter().map(|(code, _)| *code).collect();
    let details: Vec<Value> = reasons
        .iter()
        .map(|(code, message)| json!({ "code": code, "message": message }))
        .collect();
    let amount_told = money::amount(amount);
    Ok(json!({
        "order_ids": ids,
        "currency_code": DOLLARS,
        "amount": amount_told,
        "marketplace_checkout_fee": chosen,
        "payment_method_quotes": quotes,
        "wallet_credit": {
            "requested_amount": money::amount(means.credit),
            "applied_amount": "0.00",
            "external_amount": amount_told,
        },
        "can_start_payment": amount > 0,
        "unavailable_reasons": codes,
        "unavailable_reason_details": details,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_commercial_terms_public_fee_windows::Policy;

    #[test]
    fn an_amount_is_asked_for_in_cents_or_refused() {
        for (text, cents) in [
            ("0", 0),
            (" 12.5 ", 1_250),
            ("9999999999.99", 999_999_999_999),
        ] {
            assert_eq!(asked_money("Checkout amount", text), Ok(cents), "{text}");
        }
        let no = || Err(refused("Checkout amount must be a valid decimal."));
        for text in ["", " ", "-0", "-1", "1.001", "1e2", "10000000000", "NaN"] {
            assert_eq!(asked_money("Checkout amount", text), no(), "{text}");
        }
    }

    #[test]
    fn the_means_are_read_from_the_query() {
        let read = |query: &str| means(&Query::parse(Some(query)));
        let of = |credit, method| Ok(Means { credit, method });
        assert_eq!(read(""), of(0, "card"));
        assert_eq!(
            read("currencyCode=%20USD&requestedBalanceCreditAmount=5&paymentMethodCategory=bank"),
            of(500, "bank-account")
        );
        assert_eq!(read("paymentMethodCategory=%20credit"), of(0, fees::CREDIT));
        assert_eq!(read("paymentMethodCategory=Bank"), of(0, "card"));
        for (query, message) in [
            ("currencyCode=", NOT_DOLLARS),
            (
                "currencyCode=eur&requestedBalanceCreditAmount=x",
                NOT_DOLLARS,
            ),
            (
                "requestedBalanceCreditAmount=",
                "Balance credit amount must be a valid decimal.",
            ),
        ] {
            assert_eq!(read(query), Err(refused(message)), "{query}");
        }
    }

    #[test]
    fn a_retry_is_named_after_the_orders_in_one_order() {
        assert_eq!(
            reference("acc_1", &["ord_2", "ord_1"], DOLLARS, 150, "card"),
            "acc_1:ord_1,ord_2:usd:1.50:card"
        );
    }

    fn told(amount: i64, method: &'static str, is_withheld: bool) -> Value {
        let means = Means {
            credit: 500,
            method,
        };
        priced(
            &Policy::Checkout.launch(),
            &["ord_1"],
            amount,
            &means,
            is_withheld,
        )
        .unwrap()
    }

    #[test]
    fn a_balance_that_cannot_be_used_leaves_the_whole_amount_to_pay() {
        let status = told(1_000, "bank-account", true);
        assert_eq!(status["amount"], "10.00");
        assert_eq!(
            status["wallet_credit"],
            json!({ "requested_amount": "5.00", "applied_amount": "0.00", "external_amount": "10.00" })
        );
        assert_eq!(status["can_start_payment"], true);
        assert_eq!(status["unavailable_reasons"], json!([TERMS_NOT_ACCEPTED.0]));
        assert_eq!(
            status["unavailable_reason_details"][0]["message"],
            TERMS_NOT_ACCEPTED.1
        );
        let fee = &status["marketplace_checkout_fee"];
        assert_eq!(fee["payment_method_category"], "bank-account");
        assert_eq!(told(1_000, "card", false)["unavailable_reasons"], json!([]));
    }

    #[test]
    fn nothing_to_pay_is_no_payment() {
        let status = told(0, "card", false);
        assert_eq!(status["can_start_payment"], false);
        assert_eq!(status["unavailable_reasons"], json!([NOTHING_TO_PAY.0]));
        let fee = &status["marketplace_checkout_fee"];
        assert_eq!(fee["payment_method_category"], fees::CREDIT);
        assert_eq!(fee["total_amount"], "0.00");
    }
}
