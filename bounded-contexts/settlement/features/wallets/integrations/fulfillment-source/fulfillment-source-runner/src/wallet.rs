//! A wallet, as far as native code moves money in it: the balances, the negative
//! status, the entries and the spend holds `evolveWallet` keeps, and the
//! `OpenWallet`, `PostLedgerEntry`, `CreditSellerCapture`,
//! `MarkLedgerEntryAvailable`, `RefundBalanceCredit`, `ReleaseSpendHold`,
//! `RetireSpendHold`, `SetSpendHoldExpiry` and `EvaluateNegativeBalanceCollections`
//! branches of `decideWallet`. `refund` has the ones of a refund to the card, `outside`
//! the one of refunds made elsewhere, and `funding` the ones of money the account adds
//! by card, which `shown` tells. `placed` has `PlaceSpendHold` as a purchase with no
//! other funding asks for it, and `payout` what a payout takes.
//! Every command also takes back the lost card disputes that nothing waits on.
use crate::{PURCHASE, Stop};
use chase_sets_projection_runner::{
    Fact, js,
    time::{self, Parsed},
};
use prepaid::{Added, Portion};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

pub use prepaid::{Funding, Prepaid, Rule, Waiting};

pub mod funding;
pub mod outside;
pub mod payout;
pub mod placed;
pub mod prepaid;
pub mod refund;
mod shown;
pub mod waiting;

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
/// `DEFAULT_SPEND_HOLD_TTL_MS`.
const HOLD_MS: i64 = 72 * 60 * 60 * 1000;
const DAY_MS: i64 = 24 * 60 * 60 * 1000;
const USD: &str = "usd";
const REFUND: &str = "refund";
/// `BALANCE_CREDIT_REFUND_ENTRY_PREFIX`.
const RETURNED: &str = "led_balance_credit_refund_";

/// An event a wallet command decides.
pub type Event = (&'static str, Value);

/// A `PostLedgerEntry` command in US dollars, and the wallet it is for.
#[derive(Clone, Debug, PartialEq)]
pub struct Posting<'a> {
    pub account: String,
    pub entry: String,
    pub kind: &'static str,
    pub credit: bool,
    pub cents: i64,
    /// Its `fundsStatus`: pending, or available.
    pub pending: bool,
    pub order: Option<String>,
    pub payment: Option<String>,
    pub description: String,
    /// Its `allowNegativeBalance`.
    pub overdraw: bool,
    pub prepaid: Prepaid,
    pub at: Option<&'a Value>,
}

impl Posting<'_> {
    fn direction(&self) -> &'static str {
        if self.credit { "credit" } else { "debit" }
    }
    fn funds(&self) -> &'static str {
        if self.pending { "pending" } else { "available" }
    }
    /// A debit that refunds an order and is asked for at once.
    fn is_refund(&self) -> bool {
        self.kind == REFUND && !self.credit && !self.pending
    }
}

/// A `ChargeSpendHold` command in US dollars: what a purchase paid with the wallet cost, which ends
/// the hold it was made on.
pub struct Charge<'a> {
    pub account: String,
    pub hold: String,
    /// The `ledgerEntryId`.
    pub entry: String,
    pub cents: i64,
    /// Why the hold ends.
    pub reason: &'static str,
    pub description: String,
    pub at: Option<&'a Value>,
    /// For what the hold does not cover.
    pub rule: &'a Rule,
}

/// A `CreditSellerCapture` command: a captured payment's proceeds for one order.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Capture<'a> {
    pub proceeds: Proceeds,
    pub cents: i64,
    pub order: &'a str,
    pub payment: &'a str,
    pub at: Option<&'a Value>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Proceeds {
    Sale,
    Rebate,
}

impl Proceeds {
    fn kind(self) -> &'static str {
        match self {
            Self::Sale => "sale",
            Self::Rebate => "rebate",
        }
    }
    fn prefix(self) -> &'static str {
        match self {
            Self::Sale => "led_sale",
            Self::Rebate => "led_shipping_allowance",
        }
    }
    /// What a credit says, and how an offset names it.
    fn named(self) -> (&'static str, &'static str) {
        match self {
            Self::Sale => ("Item sale proceeds", "item sale proceeds"),
            Self::Rebate => ("Shipping allowance", "shipping allowance"),
        }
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
    payment: Option<String>,
    /// Its `payoutId` is null.
    unpaid: bool,
    /// The payout it is of, as text.
    payout: Option<String>,
    /// Its `availableAt` is not null: pending funds that were released.
    cleared: bool,
    /// The money added by card that it moved.
    portions: Vec<Portion>,
    /// The spend it gives back (`refundOfLedgerEntryId`).
    returns: Option<String>,
    /// Its `postedAt` as it is stored.
    at: Value,
}

impl Entry {
    /// The fact that what this pending entry moves is not pending any more. Only a debit says
    /// which way it goes.
    fn freed(&self, account: &str, at: &str) -> Event {
        let mut data = json!({
            "accountId": account,
            "ledgerEntryId": self.id,
            "amount": self.amount,
            "availableAt": at,
        });
        if self.direction == "debit" {
            data["direction"] = "debit".into();
        }
        (AVAILABLE, data)
    }
    fn is_sale_credit(&self) -> bool {
        self.direction == "credit" && ["sale", "rebate"].contains(&self.kind.as_str())
    }
    fn is_refund_debit(&self) -> bool {
        self.direction == "debit" && self.kind == REFUND
    }
}

/// What one payment for an order brought an account, and what was refunded of it.
struct Sale<'a> {
    credits: Vec<&'a Entry>,
    refunds: Vec<&'a Entry>,
}

impl<'a> Sale<'a> {
    /// What of it is pending: the credits, then the refunds, each as they were posted.
    fn pending(&self) -> Vec<&'a Entry> {
        let all = self.credits.iter().chain(&self.refunds).copied();
        all.filter(|own| own.funds == "pending").collect()
    }
    fn total(entries: &[&Entry]) -> Result<i64, Stop> {
        entries.iter().try_fold(0, |sum, own| {
            in_range(sum + signed_cents(&own.amount).ok_or(Stop::Poison)?)
        })
    }
}

/// What an entry moved, and when it says it was posted.
#[derive(Clone, Debug, PartialEq)]
pub struct Moved {
    pub cents: i64,
    pub at: Value,
}

#[derive(Clone, Debug, PartialEq)]
struct Hold {
    id: Value,
    payment: Value,
    amount: String,
    active: bool,
    /// Why it ended (`releaseReason`).
    ended: Option<String>,
    placed: Value,
    /// Its `expiresAt`: null for a hold no sweep may release yet, and none for one
    /// whose fact has no such member, which the aggregate takes for a time.
    expires: Option<Value>,
    /// The money added by card that it reserves.
    portions: Vec<Portion>,
    /// What it holds of available balance, when it reserves some of the other.
    available: Option<i64>,
}

/// `WalletNegativeBalanceStatus`
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Standing {
    #[default]
    Good,
    Negative,
    Collections,
}

impl Standing {
    pub const fn name(self) -> &'static str {
        match self {
            Self::Good => "in-good-standing",
            Self::Negative => "negative",
            Self::Collections => "collections",
        }
    }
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
    status: Standing,
    /// Since when it owes money (`negativeBalanceStartedAt`).
    since: Option<Value>,
    entries: Vec<Entry>,
    holds: Vec<Hold>,
    added: Added,
    /// When its last event happened (`updatedAt`).
    updated: Option<Value>,
}

pub fn stream(account: &str) -> String {
    format!("settlement.wallet-{account}")
}

/// `balanceCreditHoldId`: the hold on the wallet credit a payment uses.
pub fn payment_hold(payment: &str) -> String {
    format!("hold_balance_credit_{payment}")
}

impl Wallet {
    /// `evolveWallet` over a complete stream. A type the aggregate does not know
    /// throws, and so does the store's read of a payload that is not an object.
    pub fn fold(history: &[Fact]) -> Result<Self, Stop> {
        let mut wallet = Self::default();
        for event in history {
            wallet.apply(&event.kind, &event.payload)?;
        }
        Ok(wallet)
    }

    /// The next event of the stream, for a caller that reads it in pages.
    pub fn apply(&mut self, kind: &str, payload: &Value) -> Result<(), Stop> {
        self.evolve(kind, payload.as_object().ok_or(Stop::Poison)?)
    }

    /// The wallet after the events a command decided.
    pub fn record(&mut self, events: &[Event]) -> Result<(), Stop> {
        events
            .iter()
            .try_for_each(|(kind, data)| self.apply(kind, data))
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
                    order: optional(data, "orderId")?,
                    payment: optional(data, "paymentId")?,
                    unpaid: data.get("payoutId") == Some(&Value::Null),
                    payout: data
                        .get("payoutId")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    cleared: false,
                    portions: prepaid::portions(data)?,
                    returns: optional(data, "refundOfLedgerEntryId")?,
                    at: data.get("postedAt").cloned().unwrap_or_default(),
                };
                // Only what is not money added by card moves the other balances.
                let cents = signed_cents(&entry.amount).ok_or(Stop::Poison)?;
                let moved = in_range(cents - prepaid::sum(&entry.portions))?;
                let credit = entry.direction == "credit";
                let (change, total) = if credit {
                    (moved, &mut self.credited)
                } else {
                    (-moved, &mut self.debited)
                };
                *total = in_range(*total + moved)?;
                match entry.funds.as_str() {
                    "pending" => self.pending = in_range(self.pending + change)?,
                    "available" => self.available = in_range(self.available + change)?,
                    _ => {}
                }
                self.added.moved(&entry.portions, credit);
                if let Some(id) = data.get("spendHoldId") {
                    for hold in self.holds.iter_mut().filter(|hold| hold.id == *id) {
                        hold.portions = prepaid::less(&hold.portions, &entry.portions);
                    }
                }
                self.entries.push(entry);
            }
            AVAILABLE => {
                // The sign goes before the amount, so an amount that has one already is none.
                let taken = signed_cents(&format!("-{}", member(data, "amount")?));
                let taken = taken.ok_or(Stop::Poison)?;
                let id = member(data, "ledgerEntryId")?;
                // The fact says which way it goes, not the entry it is of.
                let is_debit = data.get("direction").and_then(Value::as_str) == Some("debit");
                let cents = if is_debit { taken } else { -taken };
                self.pending = in_range(self.pending - cents)?;
                self.available = in_range(self.available + cents)?;
                for entry in self.entries.iter_mut().filter(|entry| entry.id == id) {
                    entry.funds = "available".into();
                    entry.cleared = data.get("availableAt") != Some(&Value::Null);
                }
            }
            ENTERED | COLLECTIONS => {
                let (status, since) = if kind == ENTERED {
                    (Standing::Negative, "enteredAt")
                } else {
                    (Standing::Collections, "negativeSince")
                };
                self.status = status;
                self.since = data.get(since).cloned();
            }
            RECOVERED => (self.status, self.since) = (Standing::Good, None),
            HOLD_PLACED => {
                let amount = member(data, "amount")?;
                let portions = prepaid::portions(data)?;
                let cents = signed_cents(amount).ok_or(Stop::Poison)? - prepaid::sum(&portions);
                self.held = in_range(self.held + cents)?;
                self.holds.push(Hold {
                    available: (!portions.is_empty()).then_some(cents),
                    portions,
                    placed: data.get("placedAt").cloned().unwrap_or_default(),
                    expires: data.get("expiresAt").cloned(),
                    ..hold(data, amount, true)
                });
            }
            HOLD_RELEASED => {
                let id = data.get("holdId").unwrap_or(&Value::Null);
                let first = self.holds.iter().find(|hold| hold.id == *id);
                let cents = match first.and_then(|hold| hold.available) {
                    Some(cents) => cents,
                    None => signed_cents(member(data, "amount")?).ok_or(Stop::Poison)?,
                };
                self.held = in_range(self.held - cents)?;
                for hold in self.holds.iter_mut().filter(|hold| hold.id == *id) {
                    hold.active = false;
                    hold.ended = data
                        .get("reason")
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                }
            }
            HOLD_RETIRED => self.holds.push(hold(data, "0.00", false)),
            HOLD_EXPIRY_SET => {
                let id = data.get("holdId").unwrap_or(&Value::Null);
                for hold in self.holds.iter_mut().filter(|hold| hold.id == *id) {
                    hold.expires = data.get("expiresAt").cloned();
                }
            }
            // It moves no money, and no command here reads what it keeps.
            PROOF_CREDIT => {}
            _ => self.added.evolve(kind, data)?,
        }
        if let Some(name) = moment(kind) {
            self.updated = data.get(name).cloned();
        }
        Ok(())
    }

    /// The wallet's currency, which is US dollars until it is opened.
    pub fn currency(&self) -> &str {
        self.currency.as_deref().unwrap_or(USD)
    }

    /// Whose it is. None for one nobody has opened.
    pub fn account(&self) -> Option<&str> {
        self.account.as_deref()
    }

    /// What can be spent of it without the money added by card, in cents.
    pub fn available(&self) -> i64 {
        self.available
    }

    /// What waits for its clearance, in cents.
    pub fn pending(&self) -> i64 {
        self.pending
    }

    pub fn status(&self) -> Standing {
        self.status
    }

    /// Whether an entry is posted already.
    pub fn has(&self, entry: &str) -> bool {
        self.entries.iter().any(|own| own.id == entry)
    }

    /// `computeWalletBalanceRevision`: another one after every entry.
    pub fn revision(&self) -> String {
        let updated = match &self.updated {
            None | Some(Value::Null) => "none".into(),
            Some(Value::String(at)) => at.clone(),
            Some(other) => js::stringify(other),
        };
        let basis = [
            self.entries.len().to_string(),
            format_cents(self.available),
            format_cents(self.pending),
            self.status.name().into(),
            updated,
        ];
        let digest = Sha256::digest(basis.join("|"));
        let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
        format!("wbr_{}", &hex[..24])
    }

    /// `ensureWallet`: the fact that opens a wallet nobody has opened.
    pub fn open(&self, account: &str, at: Option<&Value>) -> Result<Vec<Event>, Stop> {
        if self.account.is_some() {
            return self.settled(Vec::new());
        }
        let at = timestamp(at)?;
        let data = json!({ "accountId": account, "currencyCode": USD, "openedAt": at });
        Ok(vec![(OPENED, data)])
    }

    /// `postWalletEntryExactlyOnce` on an open wallet: `post`, and an entry
    /// that is already posted has to say the same.
    pub fn post_exactly_once(
        &self,
        posting: &Posting<'_>,
        rule: &Rule,
    ) -> Result<Vec<Event>, Stop> {
        if self.has(&posting.entry) {
            self.matches(posting)?;
        }
        self.post_by(posting, rule)
    }

    /// What the entry of this name moved, or none when there is no such entry.
    pub fn moved(&self, entry: &str) -> Result<Option<Moved>, Stop> {
        let named = self.entries.iter().find(|own| own.id == entry);
        let told = named.map(|own| {
            let cents = signed_cents(&own.amount).ok_or(Stop::Poison)?;
            let at = own.at.clone();
            Ok(Moved { cents, at })
        });
        told.transpose()
    }

    /// `postWalletEntryIdempotently` on an open wallet: the entry, and the change
    /// of the wallet's standing it makes. Nothing when it is already posted. A spend takes
    /// money added by card last: `post_by` has the rule that says which of it does not wait.
    pub fn post(&self, posting: &Posting<'_>) -> Result<Vec<Event>, Stop> {
        self.post_by(posting, &Rule::default())
    }

    /// `post` for a spend, with the rule for the fundings of `fundings_of`.
    pub fn post_by(&self, posting: &Posting<'_>, rule: &Rule) -> Result<Vec<Event>, Stop> {
        if self.account.is_some() && self.has(&posting.entry) {
            return Ok(Vec::new());
        }
        self.settled(self.decide(posting, rule)?)
    }

    /// `decideLedgerEntryPosting`: money added by card pays or takes back its part
    /// of the entry, and only the rest moves available balance. A refund that returns
    /// the rest of its sale first clears what is pending of the sale, in the same append.
    /// Only the balance after all of it decides the wallet's standing. Any other refund
    /// takes what it can from its sale's pending money.
    fn decide(&self, posting: &Posting<'_>, rule: &Rule) -> Result<Vec<Event>, Stop> {
        // `normalizeMoneyAmount` refuses zero.
        if self.account.is_none() {
            return Err(Stop::Poison);
        }
        if self.currency.as_deref() != Some(USD) || posting.cents <= 0 {
            return Err(Stop::Poison);
        }
        let refunded = self.refunded_in_full(posting)?;
        if refunded.is_empty() {
            return match self.refunded_from_pending(posting)? {
                0 => self.entry(posting, self.portions(posting, rule)?),
                cents => self.refund_in_part(posting, cents),
            };
        }
        let (mut events, wallet) = self.cleared(&refunded, timestamp(posting.at)?)?;
        events.extend(wallet.entry(posting, (Vec::new(), None))?);
        Ok(events)
    }

    /// `refundFromPendingSale`: what of a refund its sale's pending credits cover, less the
    /// refunds that are pending against them already.
    fn refunded_from_pending(&self, posting: &Posting<'_>) -> Result<i64, Stop> {
        if !posting.is_refund() {
            return Ok(0);
        }
        let sale = self.sale(posting.order.as_deref(), posting.payment.as_deref());
        let left = sale.pending().iter().try_fold(0, |left, own| {
            let cents = signed_cents(&own.amount).ok_or(Stop::Poison)?;
            in_range(left + if own.is_sale_credit() { cents } else { -cents })
        })?;
        Ok(left.clamp(0, posting.cents))
    }

    /// `decidePartialRefundPosting`: so much of the refund is pending with its sale, and only
    /// the rest takes other money. That rest keeps the entry's name, by which a refund is found.
    fn refund_in_part(&self, posting: &Posting<'_>, cents: i64) -> Result<Vec<Event>, Stop> {
        let none = || (Vec::new(), None);
        let rest = posting.cents - cents;
        let mut waiting = Posting {
            cents,
            pending: true,
            ..posting.clone()
        };
        if rest == 0 {
            return self.entry(&waiting, none());
        }
        waiting.entry.push_str("_pending");
        if self.has(&waiting.entry) {
            return Err(Stop::Poison);
        }
        let mut events = self.entry(&waiting, none())?;
        let mut wallet = self.clone();
        wallet.record(&events)?;
        let rest = Posting {
            cents: rest,
            ..posting.clone()
        };
        events.extend(wallet.entry(&rest, none())?);
        Ok(events)
    }

    /// The facts that these entries are not pending any more, and the wallet after them.
    fn cleared(&self, entries: &[&Entry], at: &str) -> Result<(Vec<Event>, Self), Stop> {
        let account = self.account.as_ref().ok_or(Stop::Poison)?;
        let events: Vec<_> = entries.iter().map(|own| own.freed(account, at)).collect();
        let mut wallet = self.clone();
        wallet.record(&events)?;
        Ok((events, wallet))
    }

    /// `entriesOfSale`: nothing where the order or the payment is not named.
    fn sale(&self, order: Option<&str>, payment: Option<&str>) -> Sale<'_> {
        let is_named = [order, payment]
            .iter()
            .all(|id| id.is_some_and(|id| !id.is_empty()));
        let entries = self.entries.iter().filter(|own| {
            is_named && own.order.as_deref() == order && own.payment.as_deref() == payment
        });
        let entries: Vec<_> = entries.collect();
        let of = |is: fn(&Entry) -> bool| entries.iter().copied().filter(|own| is(own)).collect();
        Sale {
            credits: of(Entry::is_sale_credit),
            refunds: of(Entry::is_refund_debit),
        }
    }

    /// `pendingEntriesRefundedInFull`: what is pending of the sale whose refunds, this one
    /// included, reach everything it was credited.
    fn refunded_in_full(&self, posting: &Posting<'_>) -> Result<Vec<&Entry>, Stop> {
        if !posting.is_refund() {
            return Ok(Vec::new());
        }
        let sale = self.sale(posting.order.as_deref(), posting.payment.as_deref());
        let refunded = in_range(Sale::total(&sale.refunds)? + posting.cents)?;
        Ok(if refunded >= Sale::total(&sale.credits)? {
            sale.pending()
        } else {
            Vec::new()
        })
    }

    /// The entry with the money added by card that it moves, and what that is of.
    fn entry(
        &self,
        posting: &Posting<'_>,
        (portions, from): (Vec<Portion>, prepaid::Origin<'_>),
    ) -> Result<Vec<Event>, Stop> {
        let account = self.account.as_ref().ok_or(Stop::Poison)?;
        let moved = posting.cents - prepaid::sum(&portions);
        let spends = !posting.credit && !posting.pending && !posting.overdraw;
        if spends && self.available < moved {
            return Err(Stop::Poison);
        }
        let next = in_range(match (posting.pending, posting.credit) {
            (true, _) => self.available,
            (false, true) => self.available + moved,
            (false, false) => self.available - moved,
        })?;
        let at = timestamp(posting.at)?;
        let description = match js::trim(&posting.description) {
            "" => Value::Null,
            text => text.into(),
        };
        let mut data = json!({
            "accountId": account,
            "ledgerEntryId": posting.entry,
            "kind": posting.kind,
            "direction": posting.direction(),
            "amount": amount(posting.cents)?,
            "currencyCode": USD,
            "fundsStatus": posting.funds(),
            "orderId": posting.order,
            "paymentId": posting.payment,
            "payoutId": null,
            "description": description,
            "postedAt": at,
        });
        if !portions.is_empty() {
            data["prepaidPortions"] = prepaid::written(&portions)?;
            if let Some((name, id)) = from {
                data[name] = id.into();
            }
        }
        let mut events = vec![(POSTED, data)];
        events.extend(self.standing(account, next, at));
        Ok(events)
    }

    /// Gives back all that the entry `charge` took, once, as the entry `refund`.
    /// Nothing when it was never charged or is given back already.
    pub fn give_back(
        &self,
        charge: &str,
        refund: &str,
        description: String,
        at: Option<&Value>,
    ) -> Result<Vec<Event>, Stop> {
        let named = |id: &str| self.entries.iter().find(|entry| entry.id == id);
        let (Some(charged), None) = (named(charge), named(refund)) else {
            return Ok(Vec::new());
        };
        let account = self.account.clone().ok_or(Stop::Poison)?;
        let (mut wallet, mut events) = (self.clone(), self.open(&account, at)?);
        wallet.record(&events)?;
        events.extend(wallet.post(&Posting {
            account,
            entry: refund.into(),
            kind: PURCHASE,
            credit: true,
            cents: signed_cents(&charged.amount).ok_or(Stop::Poison)?,
            pending: false,
            order: None,
            payment: None,
            description,
            overdraw: false,
            prepaid: Prepaid::Returns(charge.into()),
            at,
        })?);
        Ok(events)
    }

    /// `RefundBalanceCredit` on a wallet that is open: what one refund returns of
    /// the balance a payment applied, once. A payment's refunds together return no
    /// more than its capture took.
    pub fn return_applied(
        &self,
        payment: &str,
        refund: &str,
        cents: i64,
        at: Option<&Value>,
    ) -> Result<Vec<Event>, Stop> {
        let account = self.account.as_ref().ok_or(Stop::Poison)?;
        let entry = format!("{RETURNED}{payment}_{refund}");
        let of_payment = |direction: &'static str| {
            let entries = self.entries.iter();
            entries.filter(move |own| {
                own.payment.as_deref() == Some(payment) && own.direction == direction
            })
        };
        let mut total = cents;
        for own in of_payment("credit").filter(|own| own.id.starts_with(RETURNED)) {
            let returned = signed_cents(&own.amount).ok_or(Stop::Poison)?;
            if own.id == entry {
                let same = own.kind == PURCHASE && own.currency == USD && returned == cents;
                return if same {
                    self.settled(Vec::new())
                } else {
                    Err(Stop::Poison)
                };
            }
            total = in_range(total + returned)?;
        }
        let capture = format!("led_balance_credit_{payment}");
        let applied = of_payment("debit").find(|own| own.id == capture);
        let applied = applied.ok_or(Stop::Poison)?;
        if total > signed_cents(&applied.amount).ok_or(Stop::Poison)? {
            return Err(Stop::Poison);
        }
        let posted = self.decide(
            &Posting {
                account: account.clone(),
                entry,
                kind: PURCHASE,
                credit: true,
                cents,
                pending: false,
                order: None,
                payment: Some(payment.into()),
                description: format!("Refund of wallet balance applied to payment {payment}"),
                overdraw: false,
                // The prepaid part goes back to its lots, which are never paid out to a bank.
                prepaid: Prepaid::Returns(capture),
                at,
            },
            &Rule::default(),
        )?;
        self.settled(posted)
    }

    /// `negativeBalanceTransitionEvents`: what the next available balance changes
    /// of the wallet's standing.
    fn standing(&self, account: &str, next: i64, at: &str) -> Option<Event> {
        let (kind, key) = match (self.status != Standing::Good, next < 0) {
            (false, true) => (ENTERED, "enteredAt"),
            (true, false) => (RECOVERED, "recoveredAt"),
            _ => return None,
        };
        let balance = format_cents(next);
        let data = json!({ "accountId": account, "balanceAmount": balance, key: at });
        Some((kind, data))
    }

    /// `EvaluateNegativeBalanceCollections`: collections open for an account that has
    /// owed `threshold` cents or more for so many days, once.
    pub fn collect(&self, threshold: i64, days: i64, at: &str) -> Result<Vec<Event>, Stop> {
        let account = self.account.as_ref().ok_or(Stop::Poison)?;
        let since = self.since.as_ref().filter(|since| !since.is_null());
        let (Standing::Negative, Some(since)) = (self.status, since) else {
            return self.settled(Vec::new());
        };
        let moment = |at: &str| match time::parse(at) {
            Parsed::Ms(ms) => Ok(ms),
            _ => Err(Stop::Time),
        };
        let earliest = moment(since.as_str().ok_or(Stop::Data)?)? + days * DAY_MS;
        if self.available > -threshold || moment(at)? < earliest {
            return self.settled(Vec::new());
        }
        let data = json!({
            "accountId": account,
            "balanceAmount": format_cents(self.available),
            "negativeSince": since,
            "thresholdAmount": amount(threshold)?,
            "gracePeriodDays": days,
            "openedAt": at,
        });
        self.settled(vec![(COLLECTIONS, data)])
    }

    /// `MarkLedgerEntryAvailable`: a pending credit's funds are available, and the
    /// change of the wallet's standing that makes. Nothing when they already are. A sale with
    /// refunds that are pending against it clears as a whole, so that what was refunded of it
    /// is never available.
    pub fn clear(&self, entry: &str, at: Option<&Value>) -> Result<Vec<Event>, Stop> {
        let account = self.account.as_ref().ok_or(Stop::Poison)?;
        let mut entries = self.entries.iter();
        let found = entries.find(|own| own.id == entry).ok_or(Stop::Poison)?;
        if found.funds == "available" {
            return self.settled(Vec::new());
        }
        if found.direction != "credit" {
            return Err(Stop::Poison);
        }
        let at = timestamp(at)?;
        let pending = match found.is_sale_credit() {
            true => self
                .sale(found.order.as_deref(), found.payment.as_deref())
                .pending(),
            false => Vec::new(),
        };
        let has_refunds = pending.iter().any(|own| own.is_refund_debit());
        let entries = if has_refunds { pending } else { vec![found] };
        let (mut events, wallet) = self.cleared(&entries, at)?;
        events.extend(self.standing(account, wallet.available, at));
        self.settled(events)
    }

    /// `CreditSellerCapture` on an open wallet: the proceeds as pending funds,
    /// after what an overdrawn wallet owes is made available. Nothing when the
    /// capture is already credited, and a throw when only part of it is.
    pub fn capture(&self, capture: &Capture<'_>) -> Result<Vec<Event>, Stop> {
        self.settled(self.credits(capture)?)
    }

    fn credits(&self, capture: &Capture<'_>) -> Result<Vec<Event>, Stop> {
        let account = self.account.as_ref().ok_or(Stop::Poison)?;
        if self.currency.as_deref() != Some(USD) {
            return Err(Stop::Poison);
        }
        amount(capture.cents)?;
        timestamp(capture.at)?;
        let Capture { order, payment, .. } = *capture;
        let kind = capture.proceeds.kind();
        let base = format!("{}_{payment}_{order}", capture.proceeds.prefix());
        let pending = format!("{base}_pending");
        let entries = self.entries.iter();
        let found: Vec<_> = entries
            .filter(|entry| entry.id == base || entry.id == pending)
            .collect();
        if !found.is_empty() {
            let same = found.iter().all(|entry| {
                entry.kind == kind
                    && entry.direction == "credit"
                    && entry.currency == USD
                    && entry.order.as_deref() == Some(order)
                    && entry.payment.as_deref() == Some(payment)
                    && entry.unpaid
                    && signed_cents(&entry.amount).is_some_and(|cents| cents > 0)
            });
            let named = |id: &String| found.iter().find(|entry| entry.id == *id);
            let whole = match (found.len(), named(&base), named(&pending)) {
                (1, Some(_), None) => true,
                (2, Some(base), Some(pending)) => {
                    base.funds == "available"
                        && !base.cleared
                        && (pending.funds == "pending" || pending.cleared)
                }
                _ => false,
            };
            let cents = found.iter().filter_map(|entry| signed_cents(&entry.amount));
            return if same && whole && cents.sum::<i64>() == capture.cents {
                Ok(Vec::new())
            } else {
                Err(Stop::Poison)
            };
        }
        let offset = capture.cents.min((-self.available).max(0));
        let (proceeds, lowered) = capture.proceeds.named();
        let credit = |cents, pending, entry: &str, description| Posting {
            account: account.clone(),
            entry: entry.into(),
            kind,
            credit: true,
            cents,
            pending,
            order: Some(order.into()),
            payment: Some(payment.into()),
            description,
            overdraw: false,
            prepaid: Prepaid::Untouched,
            at: capture.at,
        };
        let rest = if offset > 0 { &pending } else { &base };
        let legs = [
            credit(
                capture.cents - offset,
                true,
                rest,
                format!("{proceeds} for order {order}"),
            ),
            credit(
                offset,
                false,
                &base,
                format!("Negative balance offset from {lowered} for order {order}"),
            ),
        ];
        let (mut wallet, mut events) = (self.clone(), Vec::new());
        for leg in legs.iter().filter(|leg| leg.cents > 0) {
            let posted = wallet.decide(leg, &Rule::default())?;
            wallet.record(&posted)?;
            events.extend(posted);
        }
        Ok(events)
    }

    /// `ReleaseSpendHold`: the first hold with the id is released once. A hold may
    /// have been placed without its payment, and its release then says so too.
    pub fn release(
        &self,
        hold: &str,
        reason: &str,
        at: Option<&Value>,
    ) -> Result<Vec<Event>, Stop> {
        self.settled(self.released(hold, reason, at)?)
    }

    fn released(&self, hold: &str, reason: &str, at: Option<&Value>) -> Result<Vec<Event>, Stop> {
        let account = self.account.as_ref().ok_or(Stop::Poison)?;
        let found = self.holds.iter().find(|held| held.id == hold);
        let Some(held) = found.filter(|held| held.active) else {
            return Ok(Vec::new());
        };
        if !(held.payment.is_string() || held.payment.is_null()) {
            return Err(Stop::Data);
        }
        let data = json!({
            "accountId": account,
            "holdId": hold,
            "paymentId": held.payment,
            "amount": held.amount,
            "reason": reason,
            "releasedAt": timestamp(at)?,
        });
        Ok(vec![(HOLD_RELEASED, data)])
    }

    /// The first active hold with this id or one made after it (`<id>_1`), and whether
    /// any of them ended for this reason.
    pub fn active_hold(&self, id: &str, reason: &str) -> (Option<String>, bool) {
        let of = |hold: &&Hold| {
            let rest = hold.id.as_str().and_then(|own| own.strip_prefix(id));
            rest.is_some_and(|rest| rest.is_empty() || rest.starts_with('_'))
        };
        let active = self.holds.iter().filter(of).find(|hold| hold.active);
        let active = active.and_then(|hold| hold.id.as_str()).map(str::to_owned);
        let mut ended = self.holds.iter().filter(of);
        (
            active,
            ended.any(|hold| hold.ended.as_deref() == Some(reason)),
        )
    }

    /// `ChargeSpendHold` on an open wallet: the hold ends and the purchase is charged in
    /// one decision, once. What the hold set aside pays first, of the money added by card and
    /// of available balance. The rest is taken as any spend's: from added money that does not
    /// wait, then available balance, then added money that waits, then below zero.
    pub fn charge(&self, charge: &Charge<'_>) -> Result<Vec<Event>, Stop> {
        if self.account.is_none() || charge.cents <= 0 {
            return Err(Stop::Poison);
        }
        if let Some(own) = self.entries.iter().find(|own| own.id == charge.entry) {
            let same = own.kind == PURCHASE
                && own.direction == "debit"
                && own.currency == USD
                && signed_cents(&own.amount) == Some(charge.cents);
            return if same {
                self.settled(Vec::new())
            } else {
                Err(Stop::Poison)
            };
        }
        if self.currency.as_deref() != Some(USD) {
            return Err(Stop::Poison);
        }
        let mut holds = self.holds.iter();
        let held = holds.find(|hold| hold.active && hold.id == charge.hold.as_str());
        let mut events = self.released(&charge.hold, charge.reason, charge.at)?;
        let mut wallet = self.clone();
        wallet.record(&events)?;
        let portions = wallet.draw_for(charge.cents, held, false, charge.rule)?;
        events.extend(wallet.entry(
            &Posting {
                account: charge.account.clone(),
                entry: charge.entry.clone(),
                kind: PURCHASE,
                credit: false,
                cents: charge.cents,
                pending: false,
                order: None,
                payment: None,
                description: charge.description.clone(),
                overdraw: true,
                prepaid: Prepaid::Spends,
                at: charge.at,
            },
            (portions, None),
        )?);
        self.settled(events)
    }

    /// `RetireSpendHold`: the hold of a payment that will never be made is released, or
    /// when none was placed yet, recorded so that none can be. Nothing when either has
    /// already happened.
    pub fn retire(
        &self,
        account: &str,
        payment: &str,
        reason: &str,
        at: Option<&Value>,
    ) -> Result<Vec<Event>, Stop> {
        let (Some(own), Some(currency)) = (&self.account, &self.currency) else {
            return Err(Stop::Poison);
        };
        if own != account {
            return Err(Stop::Poison);
        }
        let id = payment_hold(payment);
        if let Some(held) = self.holds.iter().find(|held| held.id == id.as_str()) {
            if !held.payment.is_null() && held.payment != payment {
                return Err(Stop::Poison);
            }
            return self.release(&id, reason, at);
        }
        let data = json!({
            "accountId": own,
            "holdId": id,
            "paymentId": payment,
            "currencyCode": currency,
            "reason": reason,
            "retiredAt": timestamp(at)?,
        });
        self.settled(vec![(HOLD_RETIRED, data)])
    }

    /// `SetSpendHoldExpiry`: a hold placed without an expiry gets the one it would have
    /// had. Nothing for a hold that has one, is released or was never placed.
    pub fn set_expiry(&self, hold: &str, at: Option<&Value>) -> Result<Vec<Event>, Stop> {
        let account = self.account.as_ref().ok_or(Stop::Poison)?;
        let found = self.holds.iter().find(|held| held.id == hold);
        let Some(held) =
            found.filter(|held| held.active && held.expires.as_ref().is_some_and(Value::is_null))
        else {
            return self.settled(Vec::new());
        };
        let Parsed::Ms(placed) = time::parse(timestamp(Some(&held.placed))?) else {
            return Err(Stop::Time);
        };
        let expires = time::iso(placed + HOLD_MS).ok_or(Stop::Poison)?;
        let data = json!({
            "accountId": account,
            "holdId": hold,
            "expiresAt": expires,
            "setAt": timestamp(at)?,
        });
        self.settled(vec![(HOLD_EXPIRY_SET, data)])
    }

    /// `assertExistingWalletEntryMatches`.
    pub fn matches(&self, posting: &Posting<'_>) -> Result<(), Stop> {
        let expected = amount(posting.cents)?;
        let entry = self
            .entries
            .iter()
            .find(|entry| entry.id == posting.entry)
            .ok_or(Stop::Poison)?;
        let same = entry.kind == posting.kind
            && entry.direction == posting.direction()
            && entry.amount == expected
            && entry.currency == USD
            && entry.funds == posting.funds()
            && entry.order == posting.order;
        if same { Ok(()) } else { Err(Stop::Poison) }
    }
}

/// A member the incumbent reads as text. Settlement writes no other shape, and
/// the group stalls on one rather than guess what it becomes.
fn member<'a>(data: &'a Map<String, Value>, name: &str) -> Result<&'a str, Stop> {
    data.get(name).and_then(Value::as_str).ok_or(Stop::Data)
}

/// A member that is text or null.
fn optional(data: &Map<String, Value>, name: &str) -> Result<Option<String>, Stop> {
    match data.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => Ok(Some(text.clone())),
        Some(_) => Err(Stop::Data),
    }
}

fn hold(data: &Map<String, Value>, amount: &str, active: bool) -> Hold {
    let of = |name: &str| data.get(name).cloned().unwrap_or_default();
    Hold {
        id: of("holdId"),
        payment: of("paymentId"),
        amount: amount.into(),
        active,
        ended: None,
        placed: Value::Null,
        expires: Some(Value::Null),
        portions: Vec::new(),
        available: None,
    }
}

/// The member that says when an event happened. A proof credit moves no time.
fn moment(kind: &str) -> Option<&'static str> {
    Some(match kind {
        OPENED | COLLECTIONS => "openedAt",
        POSTED => "postedAt",
        AVAILABLE => "availableAt",
        ENTERED => "enteredAt",
        RECOVERED => "recoveredAt",
        HOLD_PLACED => "placedAt",
        HOLD_RELEASED | prepaid::REFUND_RELEASED => "releasedAt",
        HOLD_RETIRED => "retiredAt",
        HOLD_EXPIRY_SET => "setAt",
        prepaid::FUNDED => "capturedAt",
        prepaid::REFUND_RESERVED => "reservedAt",
        prepaid::REFUND_COMMITTED => "committedAt",
        prepaid::REFUND_FAILURE_CREDITED => "creditedAt",
        prepaid::REFUND_EXCEPTION | prepaid::DISPUTE_LOST => "recordedAt",
        prepaid::CLAWED_BACK => "appliedAt",
        _ => return None,
    })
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
