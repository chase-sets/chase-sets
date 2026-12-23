//! The seller's wallet, as far as a marketplace label's postage reads it: the
//! balances, the negative status and the entries `evolveWallet` keeps, and the
//! `OpenWallet` and `PostLedgerEntry` branches of `decideWallet` that a label's
//! debit and refund reach.
use crate::Stop;
use chase_sets_projection_runner::{
    Fact, js,
    time::{self, Parsed},
};
use serde_json::{Map, Value, json};

pub const OPENED: &str = "settlement.wallet.opened";
pub const POSTED: &str = "settlement.wallet.ledger-entry-posted";
pub const AVAILABLE: &str = "settlement.wallet.ledger-entry-available-recorded";
pub const ENTERED: &str = "settlement.wallet.negative-balance-entered";
pub const COLLECTIONS: &str = "settlement.wallet.negative-balance-collections-opened";
pub const RECOVERED: &str = "settlement.wallet.negative-balance-recovered";
pub const HOLD_PLACED: &str = "settlement.wallet.spend-hold-placed";
pub const HOLD_RELEASED: &str = "settlement.wallet.spend-hold-released";
pub const HOLD_RETIRED: &str = "settlement.wallet.spend-hold-retired.v1";
pub const HOLD_EXPIRY_SET: &str = "settlement.wallet.spend-hold-expiry-set.v1";
pub const PROOF_CREDIT: &str = "settlement.wallet.staging-proof-credit-posted";

/// `MONEY_AMOUNT_MAX_CENTS`.
const MAX_CENTS: i64 = 999_999_999_999;
const USD: &str = "usd";

/// The entry a label's debit or refund posts.
#[derive(Clone, Debug, PartialEq)]
pub struct Posting<'a> {
    pub account: String,
    pub entry: String,
    pub credit: bool,
    pub cents: i64,
    pub order: String,
    pub description: String,
    pub at: Option<&'a Value>,
}

impl Posting<'_> {
    fn direction(&self) -> &'static str {
        if self.credit { "credit" } else { "debit" }
    }
}

#[derive(Clone, Debug, PartialEq)]
struct Entry {
    id: String,
    kind: String,
    direction: String,
    amount: String,
    currency: String,
    funds: String,
    order: Option<String>,
}

/// `WalletState`, without the members no branch here reads. Balances are cents.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Wallet {
    account: Option<String>,
    currency: Option<String>,
    pending: i64,
    available: i64,
    held: i64,
    credited: i64,
    debited: i64,
    negative: bool,
    entries: Vec<Entry>,
}

pub fn stream(account: &str) -> String {
    format!("settlement.wallet-{account}")
}

impl Wallet {
    /// `evolveWallet` over a complete stream. A type the aggregate does not know
    /// throws, and so does the store's read of a payload that is not an object.
    pub fn fold(history: &[Fact]) -> Result<Self, Stop> {
        let mut wallet = Self::default();
        for event in history {
            let data = event.payload.as_object().ok_or(Stop::Poison)?;
            wallet.evolve(&event.kind, data)?;
        }
        Ok(wallet)
    }

    fn evolve(&mut self, kind: &str, data: &Map<String, Value>) -> Result<(), Stop> {
        match kind {
            OPENED => {
                *self = Self {
                    account: Some(member(data, "accountId")?.into()),
                    currency: Some(member(data, "currencyCode")?.into()),
                    ..Self::default()
                };
            }
            POSTED => {
                let entry = Entry {
                    id: member(data, "ledgerEntryId")?.into(),
                    kind: member(data, "kind")?.into(),
                    direction: member(data, "direction")?.into(),
                    amount: member(data, "amount")?.into(),
                    currency: member(data, "currencyCode")?.into(),
                    funds: member(data, "fundsStatus")?.into(),
                    order: match data.get("orderId") {
                        None | Some(Value::Null) => None,
                        Some(Value::String(order)) => Some(order.clone()),
                        Some(_) => return Err(Stop::Data),
                    },
                };
                let credit = entry.direction == "credit";
                let signed = if credit {
                    entry.amount.clone()
                } else {
                    format!("-{}", entry.amount)
                };
                match entry.funds.as_str() {
                    "pending" => add(&mut self.pending, &signed)?,
                    "available" => add(&mut self.available, &signed)?,
                    _ => {}
                }
                match entry.direction.as_str() {
                    "credit" => add(&mut self.credited, &entry.amount)?,
                    "debit" => add(&mut self.debited, &entry.amount)?,
                    _ => {}
                }
                self.entries.push(entry);
            }
            AVAILABLE => {
                let amount = member(data, "amount")?;
                let id = member(data, "ledgerEntryId")?;
                add(&mut self.pending, &format!("-{amount}"))?;
                add(&mut self.available, amount)?;
                for entry in self.entries.iter_mut().filter(|entry| entry.id == id) {
                    entry.funds = "available".into();
                }
            }
            ENTERED | COLLECTIONS => self.negative = true,
            RECOVERED => self.negative = false,
            HOLD_PLACED => add(&mut self.held, member(data, "amount")?)?,
            HOLD_RELEASED => {
                let cents = signed_cents(member(data, "amount")?).ok_or(Stop::Poison)?;
                self.held = in_range(self.held - cents)?;
            }
            // Neither moves money, and no label posting reads the holds.
            HOLD_RETIRED | HOLD_EXPIRY_SET | PROOF_CREDIT => {}
            _ => return Err(Stop::Poison),
        }
        Ok(())
    }

    /// The wallet's currency, which is US dollars until it is opened.
    pub fn currency(&self) -> &str {
        self.currency.as_deref().unwrap_or(USD)
    }

    /// `ensureWallet`: the fact that opens a wallet nobody has opened.
    pub fn open(&mut self, posting: &Posting<'_>) -> Result<Option<(&'static str, Value)>, Stop> {
        if self.account.is_some() {
            return Ok(None);
        }
        let at = timestamp(posting.at)?;
        *self = Self {
            account: Some(posting.account.clone()),
            currency: Some(USD.into()),
            ..Self::default()
        };
        let data = json!({ "accountId": posting.account, "currencyCode": USD, "openedAt": at });
        Ok(Some((OPENED, data)))
    }

    /// `postWalletEntryExactlyOnce` on an open wallet: the entry, and the change
    /// of the wallet's standing it makes. Nothing when it is already posted.
    pub fn post(&self, posting: &Posting<'_>) -> Result<Vec<(&'static str, Value)>, Stop> {
        let account = self.account.as_ref().ok_or(Stop::Poison)?;
        if self.entries.iter().any(|entry| entry.id == posting.entry) {
            self.holds(posting)?;
            return Ok(Vec::new());
        }
        // `normalizeMoneyAmount` refuses zero.
        if self.currency.as_deref() != Some(USD) || posting.cents <= 0 {
            return Err(Stop::Poison);
        }
        let signed = if posting.credit {
            posting.cents
        } else {
            -posting.cents
        };
        let next = in_range(self.available + signed)?;
        let at = timestamp(posting.at)?;
        let description = match js::trim(&posting.description) {
            "" => Value::Null,
            text => text.into(),
        };
        let mut events = vec![(
            POSTED,
            json!({
                "accountId": account,
                "ledgerEntryId": posting.entry,
                "kind": "platform-purchase",
                "direction": posting.direction(),
                "amount": amount(posting.cents)?,
                "currencyCode": USD,
                "fundsStatus": "available",
                "orderId": posting.order,
                "paymentId": null,
                "payoutId": null,
                "description": description,
                "postedAt": at,
            }),
        )];
        let standing = match (self.negative, next < 0) {
            (false, true) => Some((ENTERED, "enteredAt")),
            (true, false) => Some((RECOVERED, "recoveredAt")),
            _ => None,
        };
        if let Some((kind, key)) = standing {
            let balance = format_cents(next);
            events.push((
                kind,
                json!({ "accountId": account, "balanceAmount": balance, key: at }),
            ));
        }
        Ok(events)
    }

    /// `assertExistingWalletEntryMatches`.
    pub fn holds(&self, posting: &Posting<'_>) -> Result<(), Stop> {
        let expected = amount(posting.cents)?;
        let entry = self
            .entries
            .iter()
            .find(|entry| entry.id == posting.entry)
            .ok_or(Stop::Poison)?;
        let same = entry.kind == "platform-purchase"
            && entry.direction == posting.direction()
            && entry.amount == expected
            && entry.currency == USD
            && entry.funds == "available"
            && entry.order.as_ref() == Some(&posting.order);
        if same { Ok(()) } else { Err(Stop::Poison) }
    }
}

/// A member the incumbent reads as text. Settlement writes no other shape, and
/// the group stalls on one rather than guess what it becomes.
fn member<'a>(data: &'a Map<String, Value>, name: &str) -> Result<&'a str, Stop> {
    data.get(name).and_then(Value::as_str).ok_or(Stop::Data)
}

fn add(total: &mut i64, text: &str) -> Result<(), Stop> {
    let cents = signed_cents(text).ok_or(Stop::Poison)?;
    *total = in_range(*total + cents)?;
    Ok(())
}

/// `centsToSignedMoneyAmount` refuses a larger sum.
fn in_range(cents: i64) -> Result<i64, Stop> {
    if cents.abs() <= MAX_CENTS {
        Ok(cents)
    } else {
        Err(Stop::Poison)
    }
}

/// `trySignedMoneyToCents`: `^-?\d+(?:\.\d{1,2})?$` after a trim, within range.
pub fn signed_cents(text: &str) -> Option<i64> {
    let text = js::trim(text);
    let (negative, unsigned) = match text.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (false, text),
    };
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
    let (whole, fraction) = match unsigned.split_once('.') {
        Some((whole, fraction)) if digits(fraction) && fraction.len() <= 2 => (whole, fraction),
        Some(_) => return None,
        None => (unsigned, ""),
    };
    if !digits(whole) {
        return None;
    }
    let whole = whole.trim_start_matches('0');
    if whole.len() > 10 {
        return None;
    }
    let cents: i64 = format!("{whole}{fraction:0<2}").parse().ok()?;
    Some(if negative { -cents } else { cents })
}

/// `centsToMoneyAmount`.
pub fn amount(cents: i64) -> Result<String, Stop> {
    if (0..=MAX_CENTS).contains(&cents) {
        Ok(format_cents(cents))
    } else {
        Err(Stop::Poison)
    }
}

fn format_cents(cents: i64) -> String {
    let sign = if cents < 0 { "-" } else { "" };
    let absolute = cents.abs();
    format!("{sign}{}.{:02}", absolute / 100, absolute % 100)
}

/// `ensureIsoTimestamp`: the text as it stands, once `Date.parse` accepts it.
/// A missing one never gets this far: its row refuses it first.
fn timestamp(value: Option<&Value>) -> Result<&str, Stop> {
    match value {
        Some(Value::String(text)) => match time::parse(text) {
            Parsed::Ms(_) => Ok(text),
            Parsed::NaN => Err(Stop::Poison),
            Parsed::Unknown => Err(Stop::Time),
        },
        // `Date.parse` can read a number or a list, as the text of either.
        Some(Value::Number(_) | Value::Array(_)) => Err(Stop::Time),
        None | Some(Value::Null | Value::Bool(_) | Value::Object(_)) => Err(Stop::Poison),
    }
}
