//! What a payout would cost and what is in the way of it: `previewPayoutRequest` of
//! `payouts/api/payout-request-lifecycle.ts`. It stores nothing but how Stripe has the seller's account, and that
//! only where it was not looked at for long and nothing else is wrong with it.

use crate::{
    Stop, cents,
    payouts::{self, Funds, NEGATIVE, NO_BALANCE, PAUSED, REFRESH, REQUIREMENTS, Reason, SETUP},
    readiness::{self, Readiness},
    refused,
    setup::{Seller, category},
    signals::Signal,
};
use chase_sets_api_mounts::{Failed, coerce, money};
use chase_sets_event_store::{DbError, Pool, Session, Type, column, now};
use chase_sets_policy_documents as documents;
use chase_sets_settlement_payout_policy_windows::Policy;
use serde_json::{Value, json};

pub const COOLING: Reason = (
    "payout-destination-cooling-period",
    "Your payout destination changed recently. You can request a payout once the waiting period ends.",
);
const RELEASE: Reason = (
    "payout-release-hold-active",
    "Money from recent sales is on hold until delivery and our checks are done.",
);
const TOO_LITTLE: Reason = (
    "amount-below-minimum",
    "Enter at least the minimum payout amount.",
);
const TOO_MUCH: Reason = (
    "amount-above-maximum",
    "Enter no more than the maximum payout amount.",
);
const ALL_FEE: Reason = ("payout-amount-below-fee", "Enter more than the payout fee.");
const OVER_BALANCE: Reason = (
    "amount-exceeds-available-balance",
    "Enter no more than your available balance.",
);
const SUPPORT: Reason = (
    "support-hold-active",
    "Some of this money is on hold until a support request is resolved.",
);
const PLATFORM: Reason = (
    "platform-balance-insufficient",
    "Payouts are temporarily unavailable. Try again later.",
);
const UNCONFIRMED: Reason = (
    "payout-reconciliation-required",
    "We're still confirming an earlier payout.",
);
#[cfg(test)]
pub const REASONS: [Reason; 9] = [
    COOLING,
    RELEASE,
    TOO_LITTLE,
    TOO_MUCH,
    ALL_FEE,
    OVER_BALANCE,
    SUPPORT,
    PLATFORM,
    UNCONFIRMED,
];

/// `getAccountPayoutRiskSummary`: whether a payout failed lately, and whether one was asked for and not sent.
const RISK: &str = "SELECT \
    EXISTS (SELECT FROM settlement_payout_pages WHERE account_id = $1 AND status = 'failed' AND updated_at > NOW() - INTERVAL '7 days'), \
    EXISTS (SELECT FROM settlement_payout_pages WHERE account_id = $1 AND status = 'requested' AND updated_at < NOW() - INTERVAL '15 minutes')";

/// `listActivePayoutIdsInUtcMonth`: whether there is any.
const PAID_OUT: &str = "SELECT EXISTS (SELECT FROM event_store_events AS requested \
    WHERE requested.event_type = 'settlement.payout.requested' AND requested.payload ->> 'accountId' = $1 \
    AND (requested.payload ->> 'requestedAt')::timestamptz >= $2::timestamptz \
    AND (requested.payload ->> 'requestedAt')::timestamptz < $3::timestamptz \
    AND requested.payload ->> 'payoutId' IS NOT NULL \
    AND NOT EXISTS (SELECT FROM event_store_events AS failed WHERE failed.stream_id = requested.stream_id AND failed.event_type = 'settlement.payout.failed'))";

/// How much a seller asks for.
#[derive(Debug, PartialEq, Eq)]
pub enum Amount {
    Minimum,
    Available,
    Given(String),
}

impl Amount {
    pub fn read(body: &Value) -> Result<Self, Stop> {
        if body.is_null() {
            return Err(refused(
                "Cannot read properties of null (reading 'amountSelection')",
            ));
        }
        let selection = match body.get("amountSelection") {
            None | Some(Value::Null) => "",
            Some(Value::String(selection)) => selection,
            Some(_) => "none",
        };
        if !matches!(selection, "" | "minimum" | "available") {
            return Err(refused(
                "Payout amount selection must be minimum or available.",
            ));
        }
        let given = given(body)?;
        Ok(match selection {
            "minimum" => Self::Minimum,
            "available" => Self::Available,
            _ => Self::Given(given),
        })
    }

    /// In cents.
    fn of(&self, funds: &Funds, bounds: &Bounds) -> Result<i64, Stop> {
        let cents = match self {
            Self::Minimum => Ok(bounds.least),
            Self::Available => Ok(funds.available.clamp(0, bounds.most)),
            Self::Given(text) => cents(text, FIELD, false),
        };
        match cents {
            Ok(0) => Err(refused(&format!("{FIELD} must be greater than zero."))),
            Ok(cents) => Ok(cents),
            Err(message) => Err(refused(&message)),
        }
    }
}

/// The amount a body says, whatever it is.
pub fn given(body: &Value) -> Result<String, Stop> {
    match body.get("amount") {
        None | Some(Value::Null) => Ok(String::new()),
        Some(amount) => coerce::string(amount)
            .ok_or_else(|| refused("Cannot convert object to primitive value")),
    }
}

pub const FIELD: &str = "Payout amount";

/// The least and the most of one payout, in cents.
pub struct Bounds {
    pub least: i64,
    pub most: i64,
}

impl Bounds {
    pub fn of(policy: &Value) -> Result<Self, DbError> {
        let cents = |name: &str| money::stored(policy[name].as_str().unwrap_or_default());
        Ok(Self {
            least: cents("minimumAmount")?,
            most: cents("maximumAmount")?,
        })
    }
}

/// `payoutFeeAmount` and what the first payout of a month costs beside it, in cents.
#[derive(Debug, PartialEq, Eq)]
pub struct Fee {
    pub each: i64,
    pub monthly: i64,
}

impl Fee {
    pub fn all(&self) -> i64 {
        self.each + self.monthly
    }

    pub fn of(amount: i64, policy: &Value, is_first: bool) -> Result<Self, DbError> {
        let cents = |name: &str| money::stored(policy[name].as_str().unwrap_or_default());
        let share = policy["percentageBps"].as_i64().ok_or(DbError::Column)?;
        Ok(Self {
            // A part of a cent is a whole one.
            each: (amount * share + 9_999) / 10_000 + cents("fixedAmount")?,
            monthly: if is_first {
                cents("firstPayoutOfMonthFixedAmount")?
            } else {
                0
            },
        })
    }
}

/// `evolvePayoutMonth`: whether the month's own history begins with the payouts from before it, and those in it
/// that did not fail. None for a history nobody writes.
fn month<'a>(history: impl Iterator<Item = (&'a str, &'a Value)>) -> Option<(bool, Vec<&'a str>)> {
    let (mut has_begun, mut active) = (false, Vec::new());
    for (kind, payload) in history {
        let payout = || payload["payoutId"].as_str();
        match kind {
            "settlement.payout.monthly-baseline-recorded" => {
                if !has_begun {
                    has_begun = true;
                    let before = payload["activePayoutIds"].as_array()?.iter();
                    active = before.map(Value::as_str).collect::<Option<_>>()?;
                }
            }
            "settlement.payout.monthly-request-counted" => {
                let payout = payout()?;
                if !active.contains(&payout) {
                    active.push(payout);
                }
            }
            "settlement.payout.monthly-request-released" => {
                let payout = payout()?;
                active.retain(|other| *other != payout);
            }
            _ => return None,
        }
    }
    Some((has_begun, active))
}

/// The first moments of the month of a time and of the next one: `payoutUtcMonthWindow`.
fn window(at: &str) -> Option<[String; 2]> {
    let (year, month) = at.get(..7)?.split_once('-')?;
    let (year, month): (u32, u32) = (year.parse().ok()?, month.parse().ok()?);
    let (after, next) = if month == 12 {
        (year + 1, 1)
    } else {
        (year, month + 1)
    };
    let first = |year: u32, month: u32| format!("{year:04}-{month:02}-01T00:00:00.000Z");
    Some([first(year, month), first(after, next)])
}

impl Seller<'_> {
    /// `POST /payouts/preview`
    pub async fn preview(&self, asked: &Amount) -> Result<Value, Stop> {
        let at = now();
        let (db, account) = (self.books.db, self.account);
        let mut session = db.session().await?;
        let mut readiness = readiness::read(&mut session, account).await?;
        let funds = payouts::funds(&mut session, account).await?;
        let (bounds, _) = payouts::policy(&mut session, Policy::Bounds, &now()).await?;
        let (has_failed, is_unconfirmed) = risk(&mut session, account).await?;
        let (fees, document) = payouts::policy(&mut session, Policy::Fee, &at).await?;
        // Nothing of the database waits for Stripe.
        drop(session);
        let is_first = is_first(db, account, &at).await?;
        let platform = self.platform().await?;

        let bounds = Bounds::of(&bounds)?;
        let amount = asked.of(&funds, &bounds)?;
        let fee = Fee::of(amount, &fees, is_first)?;
        let platform = within(platform)?;

        let mut reasons = Vec::new();
        let today = crate::milliseconds(&now())?;
        if readiness.is_only_stale(today)? {
            match self.check(&readiness).await {
                Ok(checked) => readiness = checked,
                Err(_) => reasons.push(REFRESH),
            }
        }
        let quote = Quote {
            amount,
            bounds,
            fee,
            platform,
            is_first,
            has_failed,
            is_unconfirmed,
        };
        for reason in quote.reasons(&funds, &readiness)? {
            if !reasons.contains(&reason) {
                reasons.push(reason);
            }
        }
        let label = &fees["label"];
        Ok(quote.told(account, &funds, label, document.as_deref(), &reasons))
    }

    /// `readPlatformBalance`, in cents.
    pub async fn platform(&self) -> Result<i64, Stop> {
        self.books
            .stripe
            .balance_shown("usd")
            .await
            .map_err(|error| {
                Signal::BalanceUnavailable.record(Some(self.account), Some(&category(error)));
                refused(PLATFORM.1)
            })
    }
}

/// What the platform has, if the domain takes it for money.
pub fn within(platform: i64) -> Result<i64, Stop> {
    money::within(platform)
        .ok_or_else(|| refused("Platform available amount must be a valid signed decimal."))
}

/// Whether a payout failed lately, and whether one was asked for and not sent.
pub async fn risk(db: &mut Session, account: &str) -> Result<(bool, bool), DbError> {
    let risk = db.query(RISK, &[(&account, Type::TEXT)]).await?;
    let risk = risk.first().ok_or(DbError::Column)?;
    Ok((column(risk, 0)?, column(risk, 1)?))
}

/// Whether a payout asked for at this time is the first one of its month.
pub async fn is_first(db: &Pool, account: &str, at: &str) -> Result<bool, Stop> {
    let stream = format!("settlement.payout-month-{account}-{}", &at[..7]);
    let history = documents::history(db, &stream).await.map_err(damaged)?;
    let events = history.iter().map(|event| (&*event.kind, &event.payload));
    let (has_begun, active) =
        month(events).ok_or_else(|| Failed("a month of payouts cannot be read".into()))?;
    Ok(active.is_empty() && (has_begun || !paid_out(db, account, at).await?))
}

/// What is wrong with a history is nothing its reader can mend.
fn damaged(stop: documents::Stop) -> Stop {
    Stop::Failed(match stop {
        documents::Stop::Failed(failed) => failed,
        _ => Failed("a month of payouts cannot be read".into()),
    })
}

async fn paid_out(db: &Pool, account: &str, at: &str) -> Result<bool, Stop> {
    let [from, until] = window(at).ok_or(DbError::Column)?;
    let of = [
        (&account as _, Type::TEXT),
        (&from as _, Type::TEXT),
        (&until as _, Type::TEXT),
    ];
    let rows = db.session().await?.query(PAID_OUT, &of).await?;
    Ok(column(rows.first().ok_or(DbError::Column)?, 0)?)
}

/// What is known of a payout that somebody thinks of. Amounts are in cents.
struct Quote {
    amount: i64,
    bounds: Bounds,
    fee: Fee,
    /// What the platform has at Stripe.
    platform: i64,
    is_first: bool,
    has_failed: bool,
    is_unconfirmed: bool,
}

impl Quote {
    fn net(&self) -> i64 {
        (self.amount - self.fee.all()).max(0)
    }

    /// Every reason why it cannot be asked for now.
    fn reasons(&self, funds: &Funds, readiness: &Readiness) -> Result<Vec<Reason>, DbError> {
        let today = crate::milliseconds(&now())?;
        let has_none = funds.available <= 0;
        let (amount, net) = (self.amount, self.net());
        let reasons = [
            (
                !readiness.is_ready() || !readiness.has_provider_account(),
                SETUP,
            ),
            (readiness.is_ready() && readiness.is_stale(today)?, REFRESH),
            (readiness.has_missing_requirements(), REQUIREMENTS),
            (readiness.is_cooling(today)?, COOLING),
            (has_none, NO_BALANCE),
            (funds.is_negative()?, NEGATIVE),
            (has_none && funds.pending()? > 0, RELEASE),
            (amount < self.bounds.least, TOO_LITTLE),
            (amount > self.bounds.most, TOO_MUCH),
            (net == 0, ALL_FEE),
            (funds.available < amount, OVER_BALANCE),
            (funds.on_hold > 0, SUPPORT),
            (net > 0 && self.platform < net, PLATFORM),
            (self.has_failed, PAUSED),
            (self.is_unconfirmed, UNCONFIRMED),
        ];
        let reasons = reasons.into_iter();
        Ok(reasons
            .filter_map(|(holds, reason)| holds.then_some(reason))
            .collect())
    }

    fn told(
        &self,
        account: &str,
        funds: &Funds,
        label: &Value,
        policy: Option<&str>,
        reasons: &[Reason],
    ) -> Value {
        let (each, monthly) = (
            money::amount(self.fee.each),
            money::amount(self.fee.monthly),
        );
        let mut lines = vec![json!({ "code": "payout-fee", "label": label, "amount": each })];
        if self.fee.monthly > 0 {
            lines.push(json!({
                "code": "monthly-active-fee",
                "label": "First payout of the month",
                "amount": monthly,
            }));
        }
        let codes: Vec<_> = reasons.iter().map(|(code, _)| code).collect();
        let details: Vec<_> = reasons
            .iter()
            .map(|(code, message)| json!({ "code": code, "message": message }))
            .collect();
        json!({
            "account_id": account,
            "requested_amount": money::amount(self.amount),
            "fee_amount": money::amount(self.fee.all()),
            "net_amount": money::amount(self.net()),
            "monthly_active_fee_amount": monthly,
            "is_first_payout_of_month": self.is_first,
            "fee_policy_version": policy.unwrap_or("fallback"),
            "fee_lines": lines,
            "currency_code": "usd",
            "available_balance_amount": money::amount(funds.available),
            "platform_available_amount": money::amount(self.platform),
            "estimated_wallet_balance_after": money::amount((funds.available - self.amount).max(0)),
            "can_request": reasons.is_empty(),
            "unavailable_reasons": codes,
            "unavailable_reason_details": details,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::readiness::DAY;
    use chase_sets_projection_runner::time;

    fn message<T>(told: Result<T, Stop>) -> String {
        let Err(Stop::Refused(refused)) = told else {
            panic!("it was not refused");
        };
        let message = refused.body["error"]["message"].as_str();
        message.unwrap().to_owned()
    }

    fn funds(available: &str, change: Value) -> Funds {
        let mut wallet = json!({
            "currency_code": "usd",
            "available_balance_amount": available,
            "pending_balance_amount": "0.00",
            "negative_balance_status": "in-good-standing",
        });
        for (name, value) in change.as_object().unwrap() {
            wallet[name] = value.clone();
        }
        Funds {
            available: money::cents(available).unwrap(),
            on_hold: 0,
            set_aside: 0,
            wallet,
        }
    }

    fn quote(amount: i64) -> Quote {
        let policy = Policy::Fee.launch();
        Quote {
            amount,
            bounds: Bounds::of(&Policy::Bounds.launch()).unwrap(),
            fee: Fee::of(amount, &policy, true).unwrap(),
            platform: 1_000_000,
            is_first: true,
            has_failed: false,
            is_unconfirmed: false,
        }
    }

    fn ready(change: Value) -> Readiness {
        let mut page = json!({
            "status": "ready",
            "provider_reference": "acct_1",
            "missing_requirements": [],
            "updated_at": now(),
        });
        for (name, value) in change.as_object().unwrap() {
            page[name] = value.clone();
        }
        Readiness::example(page)
    }

    #[test]
    fn an_amount_is_given_or_one_of_two() {
        for (body, right) in [
            (json!({}), Amount::Given(String::new())),
            (json!([]), Amount::Given(String::new())),
            (json!("minimum"), Amount::Given(String::new())),
            (json!({ "amount": 5.5 }), Amount::Given("5.5".into())),
            (json!({ "amount": ["7"] }), Amount::Given("7".into())),
            (
                json!({ "amount": null, "amountSelection": "" }),
                Amount::Given(String::new()),
            ),
            (
                json!({ "amount": "x", "amountSelection": "minimum" }),
                Amount::Minimum,
            ),
            (json!({ "amountSelection": "available" }), Amount::Available),
        ] {
            assert_eq!(Amount::read(&body).unwrap(), right, "{body}");
        }
        for (body, told) in [
            (
                Value::Null,
                "Cannot read properties of null (reading 'amountSelection')",
            ),
            (
                json!({ "amountSelection": "Minimum", "amount": { "toString": 1 } }),
                "Payout amount selection must be minimum or available.",
            ),
            (
                json!({ "amountSelection": 0 }),
                "Payout amount selection must be minimum or available.",
            ),
            (
                json!({ "amountSelection": "minimum", "amount": { "toString": 1 } }),
                "Cannot convert object to primitive value",
            ),
        ] {
            assert_eq!(message(Amount::read(&body)), told, "{body}");
        }
    }

    #[test]
    fn an_amount_is_money_and_all_of_it_is_no_more_than_one_payout_may_be() {
        let bounds = Bounds::of(&Policy::Bounds.launch()).unwrap();
        let of = |asked: Amount, available| asked.of(&funds(available, json!({})), &bounds);
        let given = |text: &str| Amount::Given(text.into());
        for (asked, available, cents) in [
            (Amount::Minimum, "0.00", 500),
            (Amount::Available, "7.31", 731),
            (Amount::Available, "10000.01", 1_000_000),
            (given(" 3.5 "), "0.00", 350),
            (given("20000"), "0.00", 2_000_000),
        ] {
            assert_eq!(of(asked, available).unwrap(), cents);
        }
        let nothing = "Payout amount must be greater than zero.";
        for (asked, told) in [
            (Amount::Available, nothing),
            (given("0"), nothing),
            (given(""), "Payout amount must be a valid decimal."),
            (given("-1"), "Payout amount must be a valid decimal."),
        ] {
            assert_eq!(message(of(asked, "-5.00")), told);
        }
    }

    #[test]
    fn a_fee_is_rounded_up_and_the_first_of_a_month_may_cost_more() {
        let policy = |share: i64, each: &str, first: &str| json!({ "label": "Fee", "percentageBps": share, "fixedAmount": each, "firstPayoutOfMonthFixedAmount": first });
        for (amount, policy, is_first, each, monthly) in [
            (1_000, policy(25, "0.25", "2.00"), true, 28, 200),
            (1_000, policy(25, "0.25", "2.00"), false, 28, 0),
            (400, policy(25, "0.00", "0.00"), true, 1, 0),
            (401, policy(25, "0.00", "0.00"), true, 2, 0),
            (
                999_999_999_999,
                policy(1_000, "5.00", "5.00"),
                true,
                100_000_000_500,
                500,
            ),
        ] {
            assert_eq!(
                Fee::of(amount, &policy, is_first).unwrap(),
                Fee { each, monthly }
            );
        }
    }

    #[test]
    fn a_month_has_the_payouts_that_did_not_fail() {
        let counted = (
            "settlement.payout.monthly-request-counted",
            json!({ "payoutId": "pyo_2" }),
        );
        let released = (
            "settlement.payout.monthly-request-released",
            json!({ "payoutId": "pyo_1" }),
        );
        let before = |ids: Value| {
            (
                "settlement.payout.monthly-baseline-recorded",
                json!({ "activePayoutIds": ids }),
            )
        };
        let told = |events: &[(&str, Value)]| {
            let events = events.iter().map(|(kind, payload)| (*kind, payload));
            month(events).map(|(has_begun, active)| (has_begun, active.join(" ")))
        };
        let is = |has_begun, active: &str| Some((has_begun, active.to_owned()));
        assert_eq!(told(&[]), is(false, ""));
        let first = before(json!(["pyo_1"]));
        assert_eq!(told(std::slice::from_ref(&first)), is(true, "pyo_1"));
        assert_eq!(told(&[first.clone(), released.clone()]), is(true, ""));
        let twice = [first, counted.clone(), counted, before(json!([])), released];
        assert_eq!(told(&twice), is(true, "pyo_2"));
        assert_eq!(told(&[("settlement.payout.requested", json!({}))]), None);
        assert_eq!(told(&[before(json!(null))]), None);
    }

    #[test]
    fn a_month_ends_where_the_next_begins() {
        let of = |at: &str| window(at).unwrap();
        let first = |month: &str| format!("{month}-01T00:00:00.000Z");
        assert_eq!(
            of("2026-12-31T23:59:59.999Z"),
            [first("2026-12"), first("2027-01")]
        );
        assert_eq!(
            of("2026-09-01T00:00:00.000Z"),
            [first("2026-09"), first("2026-10")]
        );
    }

    #[test]
    fn a_payout_with_nothing_in_the_way_is_told_whole() {
        let quote = quote(1_000);
        let funds = funds("25.00", json!({}));
        assert_eq!(quote.reasons(&funds, &ready(json!({}))).unwrap(), []);
        let label = json!("Payout fee");
        assert_eq!(
            quote
                .told("acc_1", &funds, &label, Some("pol_1"), &[])
                .to_string(),
            r#"{"account_id":"acc_1","requested_amount":"10.00","fee_amount":"0.28","net_amount":"9.72","monthly_active_fee_amount":"0.00","is_first_payout_of_month":true,"fee_policy_version":"pol_1","fee_lines":[{"code":"payout-fee","label":"Payout fee","amount":"0.28"}],"currency_code":"usd","available_balance_amount":"25.00","platform_available_amount":"10000.00","estimated_wallet_balance_after":"15.00","can_request":true,"unavailable_reasons":[],"unavailable_reason_details":[]}"#
        );
    }

    #[test]
    fn everything_in_the_way_is_told_in_order() {
        let codes = |quote: &Quote, funds: &Funds, readiness: &Readiness| {
            let reasons = quote.reasons(funds, readiness).unwrap();
            reasons
                .iter()
                .map(|(code, _)| *code)
                .collect::<Vec<_>>()
                .join(" ")
        };
        let small = Quote {
            has_failed: true,
            is_unconfirmed: true,
            ..quote(10)
        };
        let owing = Funds {
            on_hold: 1,
            ..funds(
                "-1.00",
                json!({ "pending_balance_amount": "3.00", "negative_balance_status": "negative" }),
            )
        };
        let open = ready(json!({
            "status": "pending",
            "missing_requirements": ["bank"],
            "payout_destination_changed_at": now(),
        }));
        assert_eq!(
            codes(&small, &owing, &open),
            "payout-setup-incomplete provider-requirements-open payout-destination-cooling-period \
            no-available-wallet-balance negative-balance-active payout-release-hold-active amount-below-minimum \
            payout-amount-below-fee amount-exceeds-available-balance support-hold-active recent-payout-failure \
            payout-reconciliation-required"
        );
        let large = Quote {
            platform: 5,
            ..quote(1_000_001)
        };
        let old = time::iso(crate::milliseconds(&now()).unwrap() - 31 * DAY);
        let stale = ready(json!({ "updated_at": old, "payout_destination_changed_at": old }));
        assert_eq!(
            codes(&large, &funds("20000.00", json!({})), &stale),
            "payout-setup-refresh-required amount-above-maximum platform-balance-insufficient"
        );
    }
}
