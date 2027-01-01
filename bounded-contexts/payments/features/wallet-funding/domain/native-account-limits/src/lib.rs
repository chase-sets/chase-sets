//! What limits an account's added money beside the limits every payment has, and how long that money waits before a
//! purchase can take it: `account-limits.ts`, `account-limits-policy.ts` and `spend-wait.ts`. README.md says who asks,
//! and what of the databases that needs.

#[cfg(feature = "event-store")]
mod pools;
#[cfg(test)]
mod tests;

use chase_sets_projection_runner::time::{self, Parsed};
#[cfg(feature = "event-store")]
pub use pools::Pools;
use serde_json::{Map, Value};
use std::{
    collections::BTreeMap,
    time::{SystemTime, UNIX_EPOCH},
};

/// `walletFundingAccountLimitsPolicy`
pub const POLICY: &str = "payments.wallet-funding-account-limits";

const HOUR_MS: i64 = 60 * 60 * 1_000;
const DAY_MS: i64 = 24 * HOUR_MS;
const MOST_DAYS: i64 = 365;
const MOST_HOURS: i64 = 30 * 24;

/// The document `resolvePolicy` picks.
pub const IN_FORCE: &str = "\
SELECT value::text FROM platform_policy_documents \
WHERE policy_key = $1::text AND status = 'active' AND effective_from <= $2::text::timestamptz \
  AND (effective_until IS NULL OR $2::text::timestamptz < effective_until) \
ORDER BY effective_from DESC, updated_at DESC, document_id DESC LIMIT 1";

/// `walletFundingStartTimes`, with the ids as one JSON list.
pub const STARTED: &str = "\
SELECT funding_id, created_at::text FROM payments_wallet_funding_creation_reservations \
WHERE funding_id IN (SELECT jsonb_array_elements_text($1::text::jsonb))";

/// `createAccountCreatedAtReader`
pub const CREATED: &str = "\
SELECT recorded_at::text FROM event_store_events \
WHERE stream_id = $1::text ORDER BY stream_version LIMIT 1";

/// Rows with each column as PostgreSQL writes it.
pub type Rows = Vec<Vec<Option<String>>>;

/// Why something could not be read. It names no value.
pub type Unread = String;

/// The two databases, for statements whose parameters are all text.
pub trait Reads {
    fn payments(
        &mut self,
        sql: &'static str,
        params: &[&str],
    ) -> impl Future<Output = Result<Rows, Unread>>;
    fn identity(
        &mut self,
        sql: &'static str,
        params: &[&str],
    ) -> impl Future<Output = Result<Rows, Unread>>;
}

/// How many hours added money waits (`WalletFundingSpendWait`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Wait {
    pub new: i64,
    pub established: i64,
}

/// `WalletFundingAccountLimits`, with its amounts in cents.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Limits {
    /// The most unspent added money an account may hold, payments under way included.
    pub most_held: i64,
    /// How many days an account counts as new. With none it never does.
    pub new_days: i64,
    /// Of one payment of a new account.
    pub new_most: i64,
    /// Of all that a new account adds in the window.
    pub new_in_all: i64,
    /// Of money paid by card, the only way there is.
    pub card: Wait,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            most_held: 200_000,
            new_days: 30,
            new_most: 10_000,
            new_in_all: 20_000,
            card: Wait {
                new: 72,
                established: 0,
            },
        }
    }
}

/// An object with no members but these.
fn closed<'a>(value: &'a Value, names: &[&str]) -> Option<&'a Map<String, Value>> {
    let object = value.as_object()?;
    let is_known = |name: &String| names.contains(&name.as_str());
    object.keys().all(is_known).then_some(object)
}

/// `/^(0|[1-9]\d{0,7})\.\d{2}$/` in cents, and more than nothing.
fn amount(value: Option<&Value>, otherwise: i64) -> Option<i64> {
    let Some(value) = value else {
        return Some(otherwise);
    };
    let (whole, part) = value.as_str()?.split_once('.')?;
    let is_number = |text: &str| text.bytes().all(|byte| byte.is_ascii_digit());
    let is_short = (1..=8).contains(&whole.len()) && (whole == "0" || !whole.starts_with('0'));
    if !is_short || part.len() != 2 || !is_number(whole) || !is_number(part) {
        return None;
    }
    let cents = whole.parse::<i64>().ok()? * 100 + part.parse::<i64>().ok()?;
    (cents > 0).then_some(cents)
}

fn count(value: Option<&Value>, otherwise: i64, most: i64) -> Option<i64> {
    let Some(value) = value else {
        return Some(otherwise);
    };
    let number = value.as_f64()?;
    let is_right = number.fract() == 0.0 && (0.0..=most as f64).contains(&number);
    is_right.then_some(number as i64)
}

/// What a member holds, and an empty object for one that is missing or null (`?? {}`).
fn inner(of: &Map<String, Value>, name: &str) -> Value {
    let given = of.get(name).filter(|value| !value.is_null());
    given.cloned().unwrap_or_else(|| Value::Object(Map::new()))
}

impl Limits {
    /// `decodeWalletFundingAccountLimits`. A member that is missing has its default. None for a document that is no
    /// such policy.
    pub fn decode(stored: &Value) -> Option<Self> {
        let usual = Self::default();
        let members = [
            "maximumBalanceAmount",
            "newAccountDays",
            "newAccountMaximumAmount",
            "newAccountRollingThirtyDayMaximumAmount",
            "spendWaitHours",
        ];
        let document = closed(stored, &members)?;
        let waits = inner(document, "spendWaitHours");
        let card = inner(closed(&waits, &["card"])?, "card");
        let card = closed(&card, &["newAccount", "established"])?;
        let hours = |name, otherwise| count(card.get(name), otherwise, MOST_HOURS);
        let of = |name, otherwise| amount(document.get(name), otherwise);
        let limits = Self {
            most_held: of("maximumBalanceAmount", usual.most_held)?,
            new_days: count(document.get("newAccountDays"), usual.new_days, MOST_DAYS)?,
            new_most: of("newAccountMaximumAmount", usual.new_most)?,
            new_in_all: of("newAccountRollingThirtyDayMaximumAmount", usual.new_in_all)?,
            card: Wait {
                new: hours("newAccount", usual.card.new)?,
                established: hours("established", usual.card.established)?,
            },
        };
        (limits.new_most <= limits.new_in_all).then_some(limits)
    }

    /// `newAccountUntil`: when an account stops counting as new. None when nobody can say when it was created.
    pub fn new_until(&self, created: Option<i64>) -> Option<i64> {
        created.map(|created| created + self.new_days * DAY_MS)
    }

    /// `isNewAccount`. One whose age is not known counts as new.
    pub fn is_new(&self, created: Option<i64>, at: i64) -> bool {
        self.new_days != 0 && self.new_until(created).is_none_or(|until| at < until)
    }

    /// `longestSpendWaitMs`
    fn longest(&self) -> i64 {
        self.card.new.max(self.card.established) * HOUR_MS
    }

    /// `fundingSpendableAt`. How old the account was when the payment was started decides, and one nobody knows the
    /// start of waits as a new account's.
    fn spendable_at(&self, created: Option<i64>, started: Option<i64>, captured: i64) -> i64 {
        let is_new = started.is_none_or(|started| self.is_new(created, started));
        let hours = if is_new {
            self.card.new
        } else {
            self.card.established
        };
        captured + hours * HOUR_MS
    }
}

fn millis(text: &str) -> Result<i64, Unread> {
    match time::parse(text) {
        Parsed::Ms(at) => Ok(at),
        Parsed::NaN | Parsed::Unknown => Err("a time that cannot be read".to_owned()),
    }
}

fn now() -> Result<String, Unread> {
    let since = SystemTime::now().duration_since(UNIX_EPOCH).ok();
    let now = since.and_then(|since| i64::try_from(since.as_millis()).ok());
    now.and_then(time::iso).ok_or_else(|| "no time".to_owned())
}

/// A column that is never null.
fn text(row: &[Option<String>], at: usize) -> Result<&str, Unread> {
    let value = row.get(at).and_then(Option::as_deref);
    value.ok_or_else(|| "a row without its value".to_owned())
}

/// The limits that hold now.
pub async fn in_force(reads: &mut impl Reads) -> Result<Limits, Unread> {
    let found = reads.payments(IN_FORCE, &[POLICY, &now()?]).await?;
    let Some(row) = found.first() else {
        return Ok(Limits::default());
    };
    let stored = serde_json::from_str(text(row, 0)?).ok();
    let limits = stored.as_ref().and_then(Limits::decode);
    limits.ok_or_else(|| INVALID.to_owned())
}

/// What a document that is no such policy is refused with.
pub const INVALID: &str = "funding_account_limits_invalid";

/// When the account was created, in milliseconds. None for one that Identity has no history of.
pub async fn created(reads: &mut impl Reads, account: &str) -> Result<Option<i64>, Unread> {
    let stream = format!("identity.account-{account}");
    let found = reads.identity(CREATED, &[&stream]).await?;
    let first = found.first().map(|row| text(row, 0)).transpose()?;
    first.map(millis).transpose()
}

/// `spendableAt`: when each funding of an account can first be spent, by its id. Each is given with when it was
/// captured.
pub async fn spendable_at(
    reads: &mut impl Reads,
    account: &str,
    at: &str,
    fundings: &[(&str, &str)],
) -> Result<BTreeMap<String, String>, Unread> {
    let limits = in_force(reads).await?;
    let at = millis(at)?;
    let captured: Vec<(&str, i64)> = fundings
        .iter()
        .map(|(id, captured)| Ok((*id, millis(captured)?)))
        .collect::<Result<_, Unread>>()?;
    let may_wait = captured.iter();
    let may_wait = may_wait.filter(|(_, captured)| captured + limits.longest() > at);
    let may_wait: Vec<&str> = may_wait.map(|(id, _)| *id).collect();
    // Money older than the longest wait can be spent whatever the account's age, so nobody is asked.
    let (mut created_at, mut started) = (None, BTreeMap::new());
    if !may_wait.is_empty() {
        created_at = created(reads, account).await?;
        let ids = Value::from(may_wait).to_string();
        for row in reads.payments(STARTED, &[&ids]).await? {
            started.insert(text(&row, 0)?.to_owned(), millis(text(&row, 1)?)?);
        }
    }
    let told = captured.into_iter().map(|(id, captured)| {
        let from = limits.spendable_at(created_at, started.get(id).copied(), captured);
        let from = time::iso(from).ok_or_else(|| "a time out of range".to_owned())?;
        Ok((id.to_owned(), from))
    });
    told.collect()
}
