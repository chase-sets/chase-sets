//! Whether an account can add to its balance now, and how much: `availability` of `wallet-funding/api/runtime.ts`
//! with `limits-policy.ts`, Settlement's setting for Prepaid Balance, and `wallet-funding-eligibility.ts` of Identity.
//!
//! Nobody can have agreed to the Payments Terms, because the ones that are published cannot be agreed to yet, which
//! `incumbent_tests.rs` watches. So nobody's agreement is looked up, and terms in force refuse every account. In
//! production terms that are not in force refuse it too.

use crate::text;
use chase_sets_api_mounts::{
    Answer, Failed, money,
    rows::{Bind, all, unread},
};
use chase_sets_event_store::Pool;
use chase_sets_policy_documents::{
    Definition, consent,
    governed::{Governed, decoded},
    reads::{self, Policy, Wrong},
};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

pub const PREPAID: &str = "SETTLEMENT_PREPAID_BALANCE_ENABLED";
pub const APPROVED: &str = "PRODUCTION_WALLET_FUNDING_APPROVED";
pub const REFERENCE: &str = "PRODUCTION_WALLET_FUNDING_REFERENCE";
pub const ACCOUNTS: &str = "PRODUCTION_WALLET_FUNDING_ACCOUNT_ALLOWLIST";
pub const RUNTIME: &str = "NODE_ENV";

/// `identityPaymentsTermsActiveVersionPolicy`
pub const TERMS: &str = "identity.payments-terms-active-version";

const STATUS: &str = "SELECT status FROM identity_accounts WHERE account_id = $1";

/// `walletFundingRemainingAmount`, for the only window there is.
const USED: &str = "\
SELECT COALESCE(sum(requested_amount), 0)::text AS amount
FROM payments_wallet_funding_creation_reservations
WHERE account_id = $1
  AND NOT released
  AND created_at > now() - interval '30 days'";

const INVALID: &str = "funding_limits_invalid";

/// What the environment says of adding money by card.
#[derive(Debug, Default)]
pub struct Rules {
    /// Whether Settlement holds it. Money taken while it does not would be shown nowhere.
    is_held: bool,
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
            schema: "payments.wallet-funding-limits/v1: closed positive decimal limits; rollingWindowDays: 30; allowedCurrencies: usd[]; allowedMethods: card[]",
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

/// As an operator sets them at the policy console.
pub static GOVERNED: &[Governed] = &[Governed {
    key: "payments.wallet-funding-limits",
    source: chase_sets_policy_documents::SOURCE,
    decode: |value| decoded(Limits, value),
}];

/// The limits in cents.
#[derive(Debug, PartialEq)]
struct Bounds {
    least: i64,
    most: i64,
    /// Of all that is added in the window.
    in_all: i64,
    takes_dollars: bool,
    takes_cards: bool,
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

/// Whether the only one there can be is in the list. None for any other list.
fn takes(value: &Value, only: &str) -> Option<bool> {
    let list = value.as_array()?;
    let is_known = list.len() <= 1 && list.iter().all(|one| one == only);
    is_known.then_some(!list.is_empty())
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
            takes_dollars: takes(&value["allowedCurrencies"], "usd")?,
            takes_cards: takes(&value["allowedMethods"], "card")?,
        };
        (bounds.least <= bounds.most && bounds.most <= bounds.in_all).then_some(bounds)
    }
}

/// `GET /account/wallet-fundings/availability`
pub async fn read(
    payments: &Pool,
    identity: &Pool,
    rules: &Rules,
    account: &str,
) -> Result<Answer, Failed> {
    let refused = |reason: &str| Ok(Answer::ok(json!({ "available": false, "reason": reason })));
    if let Some(reason) = rules.refusal(account) {
        return refused(reason);
    }
    let of_account = [Bind::Text(account)];
    let found = all(identity, STATUS, &of_account).await?;
    // Terms whose history cannot be read fail the request, whatever the account is.
    let terms = consent::version(identity, TERMS).await?;
    if found.first().map(|row| text(row, "status")).transpose()? != Some("active") {
        return refused("funding_account_not_in_good_standing");
    }
    if terms.is_some() {
        return refused("funding_payments_terms_required");
    }
    if rules.is_production {
        return refused("funding_payments_terms_not_active");
    }
    let Ok(limits) = reads::in_force(payments, Limits).await? else {
        return refused(INVALID);
    };
    let bounds = Bounds::of(&limits).ok_or_else(unread)?;
    if !bounds.takes_dollars {
        return refused("funding_currency_not_allowed");
    }
    if !bounds.takes_cards {
        return refused("funding_method_not_allowed");
    }
    let used = all(payments, USED, &of_account).await?;
    let used = money::stored(text(used.first().ok_or_else(unread)?, "amount")?)?;
    let left = (bounds.in_all - used).max(0);
    if left < bounds.least {
        return refused("funding_rolling_limit_exceeded");
    }
    Ok(Answer::ok(json!({
        "available": true,
        "currencyCode": "usd",
        "minimumAmount": limits["minimumAmount"],
        "maximumAmount": money::amount(left.min(bounds.most)),
        "rollingRemainingAmount": money::amount(left),
    })))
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

    #[test]
    fn limits_are_closed_and_in_order() {
        let launch = Limits.launch();
        let right = Bounds {
            least: 500,
            most: 50_000,
            in_all: 200_000,
            takes_dollars: true,
            takes_cards: true,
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
