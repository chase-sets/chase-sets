//! Whether an account can add to its balance now, and how much: `availability` of `wallet-funding/api/runtime.ts`
//! with `limits-policy.ts` and `account-limits.ts`, the two sums of `read-model/queries.ts`, Settlement's setting for
//! Prepaid Balance and its wallets, and `wallet-funding-eligibility.ts` of Identity.
//!
//! While the Payments Terms are in force, somebody has to have agreed to them for the account. While they are not,
//! production refuses every account.

use crate::{
    funding::books::{Halt, folded, rule},
    text,
};
use chase_sets_api_mounts::{
    Answer, Failed, money,
    rows::{Bind, all, unread},
};
use chase_sets_event_store::{DbError, Pool, Session, Type, column, now};
use chase_sets_payments_account_limits::{
    self as account_limits, Method, Pools, created, in_force,
};
use chase_sets_policy_documents::{
    Definition,
    agreements::PAYMENTS,
    consent,
    reads::{self, Policy, Wrong},
};
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use serde_json::{Value, json};
use std::{collections::BTreeMap, time::Duration};

pub const PREPAID: &str = "SETTLEMENT_PREPAID_BALANCE_ENABLED";
pub const APPROVED: &str = "PRODUCTION_WALLET_FUNDING_APPROVED";
pub const REFERENCE: &str = "PRODUCTION_WALLET_FUNDING_REFERENCE";
pub const ACCOUNTS: &str = "PRODUCTION_WALLET_FUNDING_ACCOUNT_ALLOWLIST";
pub const RUNTIME: &str = "NODE_ENV";

const STATUS: &str = "SELECT status FROM identity_accounts WHERE account_id = $1";

/// `walletFundingRemainingAmount`, for the only window there is. A debit that is still on its way counts for as long as
/// it is, and a page that is behind only counts it longer.
const USED: &str = "\
SELECT COALESCE(sum(requested_amount), 0)::text AS amount
FROM payments_wallet_funding_creation_reservations c
WHERE c.account_id = $1
  AND NOT c.released
  AND (c.created_at > now() - interval '30 days'
    OR (c.payment_method_category = 'bank-account' AND NOT EXISTS (
      SELECT 1 FROM payments_wallet_funding_pages p
      WHERE p.funding_id = c.funding_id AND p.state->>'capturedAt' IS NOT NULL)))";

/// Every payment that was started and not ended, for `walletFundingBalanceRoom`.
const STARTED: &str = "\
SELECT funding_id, requested_amount::text AS amount
FROM payments_wallet_funding_creation_reservations
WHERE account_id = $1
  AND NOT released";

/// The Payments Terms are in force, and nobody agreed to them for the account.
pub const NOT_AGREED: &str = "funding_payments_terms_required";
/// What an account is told with that.
pub const AGREES_AT: &str =
    "An account owner must agree to the Payments Terms on Your agreements before adding money.";

/// Nobody can say in time what the account holds.
pub const UNAVAILABLE: &str = "funding_balance_unavailable";
/// The longest a request waits to learn that (`BALANCE_DEADLINE_MS`).
const LOOKS_FOR: Duration = Duration::from_secs(5);

pub const INVALID: &str = "funding_limits_invalid";
pub const NO_CURRENCY: &str = "funding_currency_not_allowed";
pub const NO_METHOD: &str = "funding_method_not_allowed";
pub const NONE_LEFT: &str = "funding_rolling_limit_exceeded";
pub const NO_ROOM: &str = "funding_balance_limit_exceeded";
pub const TOO_MUCH: &str = "funding_above_maximum";

/// What the environment says of adding money.
#[derive(Debug, Default)]
pub struct Rules {
    /// Whether Settlement holds it. Money taken while it does not would be shown nowhere.
    pub is_held: bool,
    is_production: bool,
    is_approved: bool,
    /// Empty stands for every account.
    accounts: Vec<String>,
}

impl Rules {
    /// `setting` tells nothing for one that is empty.
    pub fn of<'a>(setting: impl Fn(&str) -> Option<&'a str>, environment: &str) -> Self {
        let accounts = setting(ACCOUNTS).unwrap_or_default().split(',');
        let accounts = accounts.map(js::trim).filter(|account| !account.is_empty());
        Self {
            is_held: setting(PREPAID) == Some("true"),
            is_production: setting(environment).or_else(|| setting(RUNTIME)) == Some("production"),
            is_approved: setting(APPROVED) == Some("true") && setting(REFERENCE).is_some(),
            accounts: accounts.map(str::to_owned).collect(),
        }
    }

    /// Why nobody is looked up at all.
    fn refusal(&self, account: &str) -> Option<&'static str> {
        if !self.is_held {
            return Some("funding_prepaid_balance_off");
        }
        if !self.is_production {
            return None;
        }
        if !self.is_approved {
            return Some("funding_production_not_approved");
        }
        let is_listed = self.accounts.is_empty() || self.accounts.iter().any(|it| it == account);
        (!is_listed).then_some("funding_account_not_allowlisted")
    }
}

/// `walletFundingLimitsPolicy`
#[derive(Clone, Copy, Debug)]
pub struct Limits;

impl Policy for Limits {
    fn definition(self) -> Definition {
        Definition {
            context: crate::NAME,
            source: chase_sets_policy_documents::SOURCE,
            key: "payments.wallet-funding-limits",
            schema: "payments.wallet-funding-limits/v1: closed positive decimal limits; rollingWindowDays: 30; allowedCurrencies: usd[]; allowedMethods: unique card and/or bank-account, or []",
        }
    }

    fn launch(self) -> Value {
        json!({
            "minimumAmount": "5.00",
            "maximumAmount": "500.00",
            "rollingThirtyDayMaximumAmount": "2000.00",
            "rollingWindowDays": 30,
            "allowedCurrencies": ["usd"],
            "allowedMethods": ["card"],
        })
    }

    fn decode(self, stored: Value) -> Result<Value, Wrong> {
        if Bounds::of(&stored).is_some() {
            Ok(stored)
        } else {
            Err(Wrong::Refused(INVALID.to_owned()))
        }
    }
}

/// The limits in cents.
#[derive(Debug, PartialEq)]
pub struct Bounds {
    pub least: i64,
    pub most: i64,
    /// Of all that is added in the window.
    in_all: i64,
    pub takes_dollars: bool,
    /// In the order of the policy.
    pub methods: Vec<Method>,
}

/// `/^(0|[1-9]\d{0,7})\.\d{2}$/`, and more than nothing.
fn amount(value: &Value) -> Option<i64> {
    let text = value.as_str()?;
    let (whole, part) = text.split_once('.')?;
    let is_number = |text: &str| text.bytes().all(|byte| byte.is_ascii_digit());
    let is_short = (1..=8).contains(&whole.len()) && (whole == "0" || !whole.starts_with('0'));
    let is_shaped = is_short && part.len() == 2 && is_number(whole) && is_number(part);
    is_shaped
        .then(|| money::cents(text))?
        .filter(|cents| *cents > 0)
}

/// Whether dollars are in a list that can have nothing else. None for any other list.
fn takes_dollars(value: &Value) -> Option<bool> {
    let list = value.as_array()?;
    let is_known = list.len() <= 1 && list.iter().all(|one| one == "usd");
    is_known.then_some(!list.is_empty())
}

/// The methods of a list that has each only once. None for any other list.
fn methods(value: &Value) -> Option<Vec<Method>> {
    let list = value.as_array()?;
    let methods = list.iter().map(|one| Method::of(one.as_str()?));
    let methods: Vec<Method> = methods.collect::<Option<_>>()?;
    let is_unique = methods.len() <= 2 && (methods.len() < 2 || methods[0] != methods[1]);
    is_unique.then_some(methods)
}

impl Bounds {
    /// `decodeWalletFundingLimits`
    fn of(value: &Value) -> Option<Self> {
        if value.as_object()?.len() != 6 || value["rollingWindowDays"].as_f64() != Some(30.0) {
            return None;
        }
        let bounds = Self {
            least: amount(&value["minimumAmount"])?,
            most: amount(&value["maximumAmount"])?,
            in_all: amount(&value["rollingThirtyDayMaximumAmount"])?,
            takes_dollars: takes_dollars(&value["allowedCurrencies"])?,
            methods: methods(&value["allowedMethods"])?,
        };
        (bounds.least <= bounds.most && bounds.most <= bounds.in_all).then_some(bounds)
    }

    /// `accountFundingLimits` of a new account: the lower of its own and everybody's.
    fn lowered(self, own: &account_limits::Limits) -> Self {
        Self {
            most: self.most.min(own.new_most),
            in_all: self.in_all.min(own.new_in_all),
            ..self
        }
    }
}

/// The databases that say what an account may add.
#[derive(Clone, Copy)]
pub struct Sources<'a> {
    pub payments: &'a Pool,
    pub settlement: &'a Pool,
    pub identity: &'a Pool,
}

impl<'a> Sources<'a> {
    fn asked(&self) -> Pools<'a> {
        Pools {
            payments: self.payments,
            identity: self.identity,
        }
    }
}

/// When an account was created, in milliseconds. None where Identity has no history of it.
pub type Created = Option<i64>;

/// `requireFundingOpen`: refuses an account that cannot pay for any amount now.
pub async fn open(sources: Sources<'_>, rules: &Rules, account: &str) -> Result<Created, Halt> {
    if let Some(reason) = rules.refusal(account) {
        return Err(Halt::Rule(reason));
    }
    let found = all(sources.identity, STATUS, &[Bind::Text(account)]).await?;
    // What cannot be read of the terms or of the account's age fails the request, whatever the account is.
    let terms = consent::authority(sources.identity, PAYMENTS.policy).await?;
    let has_agreed = match terms.active {
        None => None,
        Some(_) => {
            let standing = PAYMENTS.standing_by(Some(&terms));
            let agreed = PAYMENTS.acceptance_by(sources.identity, standing, account);
            Some(agreed.await?.is_given())
        }
    };
    let created = created(&mut sources.asked(), account).await;
    let created = created.map_err(Halt::Failed)?;
    let status = found.first().map(|row| text(row, "status")).transpose()?;
    rule(
        status == Some("active"),
        "funding_account_not_in_good_standing",
    )?;
    rule(
        !rules.is_production || has_agreed.is_some(),
        "funding_payments_terms_not_active",
    )?;
    rule(has_agreed.unwrap_or(true), NOT_AGREED)?;
    Ok(created)
}

/// The limits in force for every payment.
pub async fn bounds(payments: &Pool) -> Result<Bounds, Halt> {
    let limits = reads::in_force(payments, Limits).await?;
    let limits = limits.map_err(|_| Halt::Rule(INVALID))?;
    Ok(Bounds::of(&limits).ok_or_else(unread)?)
}

/// What is left of each funding the account's wallet was credited with, in cents, one with nothing left included.
pub type Held = BTreeMap<String, i64>;

pub async fn held(settlement: &Pool, account: &str) -> Result<Held, Halt> {
    let (wallet, _) = folded(&mut settlement.session().await?, account).await?;
    let lots = wallet.added_lots();
    Ok(lots.map(|(id, left)| (id.to_owned(), left)).collect())
}

/// `lookAtBalance`: looks at what an account holds, for the payment `id` where there is one. A look that fails or takes
/// too long is logged and refuses the request.
pub async fn look<T>(
    id: Option<&str>,
    looked: impl Future<Output = Result<T, Halt>>,
) -> Result<T, Halt> {
    let why = match tokio::time::timeout(LOOKS_FOR, looked).await {
        Ok(Ok(told)) => return Ok(told),
        Ok(Err(Halt::Rule(rule))) => return Err(Halt::Rule(rule)),
        Ok(Err(failed)) => Failed::from(failed).0,
        Err(_) => "no answer in time".into(),
    };
    tracing::warn!(%why, funding_id = id, "What an account holds could not be read, so it cannot add funds now.");
    Err(Halt::Rule(UNAVAILABLE))
}

/// What one more payment must fit under, with the wallet as it was when the request looked (`allowanceFor`).
pub struct Allowance {
    /// A new account's own where those are lower.
    pub bounds: Bounds,
    pub most_held: i64,
    pub held: Held,
    own: account_limits::Limits,
    created: Created,
    is_new: bool,
}

/// The limits an account has beside everybody's.
pub async fn own_limits(sources: Sources<'_>) -> Result<account_limits::Limits, Halt> {
    let limits = in_force(&mut sources.asked()).await;
    limits.map_err(|why| match why {
        why if why == account_limits::INVALID => Halt::Rule(account_limits::INVALID),
        why => Halt::Failed(why),
    })
}

impl Allowance {
    pub async fn of(
        settlement: &Pool,
        account: &str,
        created: Created,
        own: account_limits::Limits,
        bounds: Bounds,
    ) -> Result<Self, Halt> {
        let Parsed::Ms(at) = time::parse(&now()) else {
            return Err(unread().into());
        };
        let held = look(None, held(settlement, account)).await?;
        Ok(Self::at(at, created, own, bounds, held))
    }

    fn at(
        at: i64,
        created: Created,
        own: account_limits::Limits,
        bounds: Bounds,
        held: Held,
    ) -> Self {
        let is_new = own.is_new(created, at);
        Self {
            bounds: if is_new { bounds.lowered(&own) } else { bounds },
            most_held: own.most_held,
            held,
            own,
            created,
            is_new,
        }
    }

    /// `requireWalletFundingRoom`: refuses an amount that does not fit.
    pub async fn fits(
        &self,
        db: &mut Session,
        account: &str,
        cents: i64,
    ) -> Result<Result<(), Halt>, DbError> {
        if cents > left(db, account, &self.bounds).await? {
            return Ok(Err(Halt::Rule(NONE_LEFT)));
        }
        let room = room(db, account, &self.held, self.most_held, None).await?;
        Ok(rule(room.is_some_and(|room| cents <= room), NO_ROOM))
    }

    /// `WalletFundingAvailability`, of an account with `left` in the window and `room` in its wallet.
    fn told(&self, left: i64, room: i64) -> Result<Value, Failed> {
        let Bounds { least, most, .. } = self.bounds;
        let allowed = [(left, NONE_LEFT), (room, NO_ROOM), (most, TOO_MUCH)];
        let short = allowed.iter().find(|(cents, _)| *cents < least);
        let mut told = match short {
            Some((_, reason)) => json!({ "available": false, "reason": reason }),
            None => json!({
                "available": true,
                "currencyCode": "usd",
                "minimumAmount": money::amount(least),
                "maximumAmount": money::amount(left.min(room).min(most)),
                "rollingRemainingAmount": money::amount(left),
            }),
        };
        let methods = self.bounds.methods.iter().map(|method| method.name());
        told["allowedMethods"] = methods.collect();
        told["maximumBalanceAmount"] = money::amount(self.most_held).into();
        told["balanceRemainingAmount"] = money::amount(room).into();
        told["newAccount"] = if self.is_new {
            let until = self.own.new_until(self.created);
            let until = until.map(|until| time::iso(until).ok_or_else(unread));
            json!({
                "until": until.transpose()?,
                "maximumAmount": money::amount(most),
                "rollingThirtyDayMaximumAmount": money::amount(self.bounds.in_all),
            })
        } else {
            Value::Null
        };
        let waits = [Method::Card, Method::Bank].map(|method| {
            let hours = self.own.wait(method).hours(self.is_new);
            (method.name().to_owned(), Value::from(hours))
        });
        told["spendWaitHours"] = Value::Object(waits.into_iter().collect());
        Ok(told)
    }
}

/// `walletFundingRemainingAmount`: how much more the account can add in the window, in cents.
async fn left(db: &mut Session, account: &str, bounds: &Bounds) -> Result<i64, DbError> {
    let used = db.query(USED, &[(&account, Type::TEXT)]).await?;
    let used: String = column(used.first().ok_or(DbError::Column)?, 0)?;
    Ok((bounds.in_all - money::stored(&used)?).max(0))
}

/// `walletFundingBalanceRoom`: how much more the account can add before it holds `most`, in cents. A payment that was
/// started and not ended counts in full until the wallet lists it, and then as what is left of it. `held` has to be
/// read before this is: a funding credited in between counts too much then, and never too little. The payment `own`,
/// which asks, is not counted but has to be there: without it there is no answer, because it has ended.
pub async fn room(
    db: &mut Session,
    account: &str,
    held: &Held,
    most: i64,
    own: Option<&str>,
) -> Result<Option<i64>, DbError> {
    let mut counted: i64 = held.values().sum();
    let mut is_there = own.is_none();
    for row in db.query(STARTED, &[(&account, Type::TEXT)]).await? {
        let id: String = column(&row, 0)?;
        let amount: String = column(&row, 1)?;
        if own == Some(&*id) {
            is_there = true;
        } else if !held.contains_key(&id) {
            counted += money::stored(&amount)?;
        }
    }
    Ok(is_there.then_some((most - counted).max(0)))
}

/// `GET /account/wallet-fundings/availability`
pub async fn read(sources: Sources<'_>, rules: &Rules, account: &str) -> Result<Answer, Failed> {
    match available(sources, rules, account).await {
        Ok(told) => Ok(Answer::ok(told)),
        Err(Halt::Rule(reason)) => {
            let mut refused = json!({ "available": false, "reason": reason });
            if reason == NOT_AGREED {
                refused["message"] = AGREES_AT.into();
            }
            Ok(Answer::ok(refused))
        }
        Err(failed) => Err(failed.into()),
    }
}

async fn available(sources: Sources<'_>, rules: &Rules, account: &str) -> Result<Value, Halt> {
    let created = open(sources, rules, account).await?;
    let own = own_limits(sources).await?;
    let bounds = bounds(sources.payments).await?;
    let allowance = Allowance::of(sources.settlement, account, created, own, bounds).await?;
    rule(allowance.bounds.takes_dollars, NO_CURRENCY)?;
    rule(!allowance.bounds.methods.is_empty(), NO_METHOD)?;
    let mut db = sources.payments.session().await?;
    let left = left(&mut db, account, &allowance.bounds).await?;
    let room = room(&mut db, account, &allowance.held, allowance.most_held, None).await?;
    Ok(allowance.told(left, room.ok_or_else(unread)?)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    const ENVIRONMENT: &str = "DEPLOYMENT_ENVIRONMENT";

    fn refusal(settings: &[(&str, &'static str)], account: &str) -> Option<&'static str> {
        let settings: HashMap<&str, &str> = settings.iter().copied().collect();
        Rules::of(|name| settings.get(name).copied(), ENVIRONMENT).refusal(account)
    }

    #[test]
    fn the_environment_opens_it() {
        let off = Some("funding_prepaid_balance_off");
        let on = (PREPAID, "true");
        assert_eq!(refusal(&[], "acc_1"), off);
        assert_eq!(refusal(&[(PREPAID, "TRUE")], "acc_1"), off);
        for elsewhere in [
            vec![on],
            vec![on, (ENVIRONMENT, "staging"), (RUNTIME, "production")],
            vec![on, (RUNTIME, "test")],
        ] {
            assert_eq!(refusal(&elsewhere, "acc_1"), None, "{elsewhere:?}");
        }
        for production in [(ENVIRONMENT, "production"), (RUNTIME, "production")] {
            let closed = Some("funding_production_not_approved");
            let approved = [on, production, (APPROVED, "true"), (REFERENCE, "ticket")];
            assert_eq!(refusal(&approved[..2], "acc_1"), closed);
            assert_eq!(refusal(&approved[..3], "acc_1"), closed);
            assert_eq!(refusal(&approved, "acc_1"), None);
            let mut listed = approved.to_vec();
            listed.push((ACCOUNTS, "acc_1, acc_2,"));
            assert_eq!(refusal(&listed, "acc_2"), None);
            let others = Some("funding_account_not_allowlisted");
            assert_eq!(refusal(&listed, "acc_3"), others);
            listed.push((ACCOUNTS, " , "));
            assert_eq!(refusal(&listed, "acc_3"), None);
        }
    }

    const DAY: i64 = 24 * 60 * 60 * 1_000;

    fn allowed(created: Created, at: i64) -> Allowance {
        let own = account_limits::Limits::default();
        let bounds = Bounds::of(&Limits.launch()).unwrap();
        Allowance::at(at, created, own, bounds, Held::new())
    }

    #[test]
    fn a_new_account_has_the_lower_limits_until_its_thirtieth_day_has_passed() {
        for (created, at, is_new) in [
            (Some(0), 30 * DAY - 1, true),
            (Some(0), 30 * DAY, false),
            (None, 400 * DAY, true),
        ] {
            let allowance = allowed(created, at);
            let Bounds { most, in_all, .. } = allowance.bounds;
            let right = if is_new {
                (10_000, 20_000)
            } else {
                (50_000, 200_000)
            };
            assert_eq!((most, in_all), right, "{created:?} {at}");
            assert_eq!(allowance.most_held, 200_000);
        }
        // Everybody's limits stay where a new account's are higher.
        let own = account_limits::Limits {
            new_most: 60_000,
            new_in_all: 300_000,
            ..Default::default()
        };
        let usual = || Bounds::of(&Limits.launch()).unwrap();
        assert_eq!(usual().lowered(&own), usual());
    }

    #[test]
    fn what_is_available_is_told_with_its_limits() {
        assert_eq!(
            allowed(Some(0), DAY)
                .told(15_000, 200_000)
                .unwrap()
                .to_string(),
            json!({
                "available": true, "currencyCode": "usd", "minimumAmount": "5.00", "maximumAmount": "100.00",
                "rollingRemainingAmount": "150.00", "allowedMethods": ["card"], "maximumBalanceAmount": "2000.00",
                "balanceRemainingAmount": "2000.00",
                "newAccount": {
                    "until": "1970-01-31T00:00:00.000Z", "maximumAmount": "100.00",
                    "rollingThirtyDayMaximumAmount": "200.00",
                },
                "spendWaitHours": { "card": 72, "bank-account": 72 },
            })
            .to_string()
        );
        let unknown = allowed(None, DAY).told(15_000, 200_000).unwrap();
        assert_eq!(unknown["newAccount"]["until"], Value::Null);
        let grown = allowed(Some(0), 30 * DAY);
        let told = grown.told(40_000, 30_000).unwrap();
        assert_eq!(told["maximumAmount"], "300.00");
        assert_eq!(told["newAccount"], Value::Null);
        assert_eq!(
            told["spendWaitHours"],
            json!({ "card": 0, "bank-account": 0 })
        );
        for (left, room, reason) in [
            (499, 0, NONE_LEFT),
            (500, 499, NO_ROOM),
            (0, 200_000, NONE_LEFT),
        ] {
            let told = grown.told(left, room).unwrap();
            assert_eq!(
                (&told["available"], &told["reason"]),
                (&json!(false), &json!(reason))
            );
            assert_eq!(told["balanceRemainingAmount"], money::amount(room));
            assert_eq!(told.get("maximumAmount"), None);
        }
        let mut small = allowed(Some(0), DAY);
        small.bounds.most = 499;
        let told = small.told(499, 499).unwrap();
        assert_eq!(told["reason"], NONE_LEFT);
        assert_eq!(small.told(500, 500).unwrap()["reason"], TOO_MUCH);
    }

    #[test]
    fn limits_are_closed_and_in_order() {
        let launch = Limits.launch();
        let right = Bounds {
            least: 500,
            most: 50_000,
            in_all: 200_000,
            takes_dollars: true,
            methods: vec![Method::Card],
        };
        assert_eq!(Bounds::of(&launch), Some(right));
        for (name, value, is_read) in [
            ("minimumAmount", json!("500.00"), true),
            ("minimumAmount", json!("500.01"), false),
            ("minimumAmount", json!("0.00"), false),
            ("minimumAmount", json!("05.00"), false),
            ("minimumAmount", json!("5.0"), false),
            ("minimumAmount", json!("5"), false),
            ("minimumAmount", json!("-5.00"), false),
            ("minimumAmount", json!(5), false),
            ("maximumAmount", json!("2000.01"), false),
            ("rollingThirtyDayMaximumAmount", json!("99999999.99"), true),
            (
                "rollingThirtyDayMaximumAmount",
                json!("100000000.00"),
                false,
            ),
            ("rollingWindowDays", json!(30.0), true),
            ("rollingWindowDays", json!("30"), false),
            ("rollingWindowDays", json!(31), false),
            ("allowedCurrencies", json!([]), true),
            ("allowedCurrencies", json!(["usd", "usd"]), false),
            ("allowedCurrencies", json!(["eur"]), false),
            ("allowedMethods", json!([]), true),
            ("allowedMethods", json!(["bank-account"]), true),
            ("allowedMethods", json!(["bank-account", "card"]), true),
            ("allowedMethods", json!(["card", "card"]), false),
            (
                "allowedMethods",
                json!(["card", "bank-account", "card"]),
                false,
            ),
            ("allowedMethods", json!(["link"]), false),
            ("allowedMethods", json!("card"), false),
            ("note", json!(1), false),
        ] {
            let mut limits = launch.clone();
            limits[name] = value.clone();
            assert_eq!(Bounds::of(&limits).is_some(), is_read, "{name} {value}");
        }
        for value in [json!(null), json!([]), json!({})] {
            assert_eq!(Bounds::of(&value), None);
        }
    }
}
