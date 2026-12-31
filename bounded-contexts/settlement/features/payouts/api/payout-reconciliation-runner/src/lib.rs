//! Settlement's `settlement.payout-reconciliation` as a leased scheduled job. It asks
//! Stripe how each unsettled payout stands and completes it, fails it, or sends what was
//! never sent, and gives a failed payout's money back to the seller's wallet once the
//! platform has it. See the README for how it decides.
use chase_sets_projection_runner::{
    Fact,
    time::{self, Parsed},
};
use chase_sets_settlement_fulfillment_source_runner::wallet::{self, Posting, Prepaid, Wallet};
use chase_sets_settlement_payout_runner::{
    COMPLETED, FAILED, IN_TRANSIT_RECORDED, PROVIDER_REFERENCES_RECORDED, REQUESTED,
};
use serde_json::{Value, json};

#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod records;
pub mod sql;
#[cfg(test)]
mod tests;

pub(crate) const BASELINE: &str = "settlement.payout.monthly-baseline-recorded";
pub(crate) const COUNTED: &str = "settlement.payout.monthly-request-counted";
pub(crate) const RELEASED: &str = "settlement.payout.monthly-request-released";

/// The only currency Settlement moves.
pub const USD: &str = "usd";
const MS_PER_DAY: i64 = 86_400_000;
/// How long a payout may keep being tried before a person is asked to look at it.
const TRYING_MS: i64 = 60 * 60 * 1000;

/// An event a command decided: its type and payload.
pub type Event = (&'static str, Value);

/// Why nothing is done for a payout, or what a person is asked to look at: a code that is
/// safe to log, and what is recorded, in the incumbent's words where it has any.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Refused {
    pub code: &'static str,
    pub why: &'static str,
}

pub const MISSING: Refused = Refused {
    code: "payout-missing",
    why: "Payout was not found.",
};
#[cfg(any(test, feature = "native-postgres"))]
pub(crate) const NO_ACCOUNT: Refused = Refused {
    code: "account-missing",
    why: "Payout setup must include a provider account for reconciliation.",
};
pub(crate) const ANOTHER_PAYOUT: Refused = Refused {
    code: "another-payout",
    why: "This failure names another provider payout.",
};
pub const ANOTHER_COMPLETION: Refused = Refused {
    code: "another-payout",
    why: "This completion names another provider payout.",
};
pub const CONTRADICTED: Refused = Refused {
    code: "refusal-contradicted",
    why: "A provider refusal cannot close a payout that was sent or has a provider payout on record.",
};
pub(crate) const COMPLETED_ALREADY: Refused = Refused {
    code: "payout-completed",
    why: "Completed payouts can only fail when the provider returns them.",
};
pub(crate) const NOT_USD: Refused = Refused {
    code: "currency-refused",
    why: "Only USD settlement is supported.",
};
pub(crate) const UNREADABLE: Refused = Refused {
    code: "history-unreadable",
    why: "This payout's history could not be read.",
};
pub(crate) const WALLET: Refused = Refused {
    code: "wallet-refused",
    why: "The seller's wallet could not be read, or refused the credit.",
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Requested,
    InTransit,
    Completed,
    Failed,
}

/// What Stripe said, when that is why a payout failed (`PayoutFailureCause`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Cause {
    /// It will not make the transfer, so no money left the platform.
    TransferRefused,
    /// It will not pay out, so the transfer is still in the seller's account.
    PayoutRefused,
    /// The payout failed, so the money is back in the seller's account.
    PayoutFailed,
}

impl Cause {
    /// Those a later pass still needs, which are kept with the failure.
    const REFUSALS: [Self; 2] = [Self::TransferRefused, Self::PayoutRefused];

    pub fn text(self) -> &'static str {
        match self {
            Self::TransferRefused => "transfer-refused",
            Self::PayoutRefused => "payout-refused",
            Self::PayoutFailed => "payout-failed",
        }
    }
}

/// What `evolvePayout` keeps of a payout that this job decides from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Payout {
    pub id: String,
    pub account: String,
    /// What is sent, as the request has it (`netAmount`) and in cents.
    pub net: String,
    pub cents: i64,
    requested: String,
    fee: String,
    pub requested_at: String,
    pub status: Status,
    /// Stripe's transfer to the seller's account and its payout to their bank, once recorded.
    pub transfer: Option<String>,
    pub payout: Option<String>,
    /// What Stripe refused to make, when it failed for that.
    pub refusal: Option<Cause>,
    provider_status: Option<String>,
    /// None when the request kept none, which is not the same as null.
    email: Option<Value>,
}

/// What a payout's failure says.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Failure<'a> {
    /// Stripe's payout that failed. None closes a payout that was not sent.
    pub reported: Option<&'a str>,
    pub reason: Option<&'a str>,
    pub status: &'a str,
    pub code: Option<&'a str>,
    pub message: Option<&'a str>,
    pub cause: Option<Cause>,
}

/// How `closePayoutWithoutSending` closes a payout.
pub const UNSENT: Failure<'static> = Failure {
    reported: None,
    reason: Some("Payout was not sent."),
    status: "failed",
    code: None,
    message: None,
    cause: None,
};

/// How a payout closes that Stripe will not make. `message` is Stripe's own.
pub fn refusal(cause: Cause, message: &str) -> Failure<'_> {
    Failure {
        reason: Some("Payout account details need review."),
        message: Some(message.trim()).filter(|message| !message.is_empty()),
        cause: Some(cause),
        ..UNSENT
    }
}

pub fn payout_stream(id: &str) -> String {
    format!("settlement.payout-{id}")
}

impl Payout {
    /// The payout its stream tells of. None when nothing is stored there.
    pub fn read(history: &[Fact]) -> Result<Option<Self>, Refused> {
        let Some((first, rest)) = history.split_first() else {
            return Ok(None);
        };
        if first.kind != REQUESTED {
            return Err(UNREADABLE);
        }
        let mut payout = Self::request(&first.payload)?;
        for fact in rest {
            payout.apply(&fact.kind, &fact.payload)?;
        }
        Ok(Some(payout))
    }

    fn request(of: &Value) -> Result<Self, Refused> {
        let amount = required(of, "amount")?;
        let net = text(of, "netAmount")?.unwrap_or_else(|| amount.clone());
        if required(of, "currencyCode")? != USD {
            return Err(NOT_USD);
        }
        let cents = wallet::signed_cents(&net).filter(|cents| *cents > 0);
        Ok(Self {
            id: required(of, "payoutId")?,
            account: required(of, "accountId")?,
            cents: cents.ok_or(UNREADABLE)?,
            net,
            requested: text(of, "requestedAmount")?.unwrap_or(amount),
            fee: text(of, "feeAmount")?.unwrap_or_else(|| "0.00".into()),
            requested_at: required(of, "requestedAt")?,
            status: Status::Requested,
            transfer: None,
            payout: None,
            refusal: None,
            provider_status: None,
            email: of.get("notificationEmail").cloned(),
        })
    }

    fn apply(&mut self, kind: &str, of: &Value) -> Result<(), Refused> {
        match kind {
            PROVIDER_REFERENCES_RECORDED | IN_TRANSIT_RECORDED => {
                self.transfer = text(of, "providerTransferReference")?.or(self.transfer.take());
                self.payout = text(of, "providerPayoutReference")?.or(self.payout.take());
                if kind == IN_TRANSIT_RECORDED {
                    self.status = Status::InTransit;
                }
            }
            COMPLETED => self.status = Status::Completed,
            FAILED => {
                self.status = Status::Failed;
                let refused = |cause: &Cause| of["cause"] == cause.text();
                self.refusal = Cause::REFUSALS.into_iter().find(refused);
            }
            _ => return Err(UNREADABLE),
        }
        self.provider_status = text(of, "providerStatus")?.or(self.provider_status.take());
        Ok(())
    }

    /// The payout once these are recorded of it.
    pub fn after(mut self, events: &[Event]) -> Result<Self, Refused> {
        for (kind, data) in events {
            self.apply(kind, data)?;
        }
        Ok(self)
    }

    /// Whether it can still be sent or complete.
    pub fn active(&self) -> bool {
        matches!(self.status, Status::Requested | Status::InTransit)
    }

    /// A day before it was requested, in seconds of Unix time. Nothing was made for it
    /// before then, whatever Stripe's clock says (`PROVIDER_CLOCK_ALLOWANCE_MS`).
    pub fn earliest(&self) -> Result<i64, Refused> {
        match time::parse(&self.requested_at) {
            Parsed::Ms(ms) => Ok((ms - MS_PER_DAY).div_euclid(1000)),
            _ => Err(UNREADABLE),
        }
    }

    /// Whether it was requested so long before `at` that a person must look at it.
    pub fn overdue(&self, at: &str) -> bool {
        match (time::parse(at), time::parse(&self.requested_at)) {
            (Parsed::Ms(at), Parsed::Ms(requested)) => at - requested > TRYING_MS,
            _ => false,
        }
    }

    /// `RecordPayoutProviderReferences` on an active payout. None when it says nothing new.
    pub fn referenced(
        &self,
        transfer: Option<&str>,
        payout: Option<&str>,
        status: Option<&str>,
        at: &str,
    ) -> Option<Event> {
        let known =
            |new: Option<&str>, own: &Option<String>| new.is_none() || new == own.as_deref();
        let told = known(transfer, &self.transfer)
            && known(payout, &self.payout)
            && known(status, &self.provider_status);
        (!told).then(|| self.named(transfer, payout, status, at))
    }

    /// What Stripe calls it.
    fn named(
        &self,
        transfer: Option<&str>,
        payout: Option<&str>,
        status: Option<&str>,
        at: &str,
    ) -> Event {
        let data = json!({
            "payoutId": self.id,
            "providerTransferReference": transfer,
            "providerPayoutReference": payout,
            "providerStatus": status,
            "recordedAt": at,
        });
        (PROVIDER_REFERENCES_RECORDED, data)
    }

    /// `MarkPayoutInTransit` on an active payout. None when it already is.
    pub fn sent(&self, transfer: &str, payout: &str, status: &str, at: &str) -> Option<Event> {
        (self.status == Status::Requested).then(|| {
            let data = json!({
                "payoutId": self.id,
                "providerTransferReference": transfer,
                "providerPayoutReference": payout,
                "providerStatus": status,
                "requestedAmount": self.requested,
                "feeAmount": self.fee,
                "netAmount": self.net,
                "sentAt": at,
            });
            (IN_TRANSIT_RECORDED, data)
        })
    }

    /// `CompletePayout` on a payout that did not fail, by Stripe's payout `reported`. A
    /// bank return names that payout, so it is recorded first when none is.
    pub fn completed(&self, reported: &str, status: &str, at: &str) -> Result<Vec<Event>, Refused> {
        let known = self.payout.as_deref();
        if known.is_some_and(|own| own != reported) {
            return Err(ANOTHER_COMPLETION);
        }
        let mut events = Vec::new();
        if known.is_none() {
            events.push(self.named(None, Some(reported), None, at));
        }
        if self.active() {
            let mut data = json!({
                "payoutId": self.id,
                "accountId": self.account,
                "providerStatus": Some(status).filter(|status| !status.is_empty()),
                "amount": self.requested,
                "requestedAmount": self.requested,
                "feeAmount": self.fee,
                "netAmount": self.net,
                "completedAt": at,
            });
            if let Some(email) = &self.email {
                data["notificationEmail"] = email.clone();
            }
            events.push((COMPLETED, data));
        }
        Ok(events)
    }

    /// `FailPayout`. None when it failed already. A refusal says that Stripe made nothing,
    /// so it cannot close a payout that was sent. A bank can return a payout days after
    /// Stripe said it was paid.
    pub fn failed(&self, failure: &Failure<'_>, at: &str) -> Result<Option<Event>, Refused> {
        if self.status == Status::Failed {
            return Ok(None);
        }
        let both = failure.reported.zip(self.payout.as_deref());
        if both.is_some_and(|(reported, own)| reported != own) {
            return Err(ANOTHER_PAYOUT);
        }
        let refused = |cause| Cause::REFUSALS.contains(&cause);
        if failure.cause.is_some_and(refused)
            && (self.status != Status::Requested || self.payout.is_some())
        {
            return Err(CONTRADICTED);
        }
        if self.status == Status::Completed && both.is_none() {
            return Err(COMPLETED_ALREADY);
        }
        let mut data = json!({
            "payoutId": self.id,
            "failureReason": failure.reason,
            "providerStatus": Some(failure.status).filter(|status| !status.is_empty()),
            "providerFailureCode": failure.code,
            "providerFailureMessage": failure.message,
            "requestedAmount": self.requested,
            "feeAmount": self.fee,
            "netAmount": self.net,
            "failedAt": at,
        });
        if let Some(cause) = failure.cause {
            data["cause"] = cause.text().into();
        }
        Ok(Some((FAILED, data)))
    }
}

/// Which of an account's payouts one month counts (`PayoutMonthState`), which is how its
/// free payout is known.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Month {
    pub initialized: bool,
    active: Vec<String>,
}

/// The stream that counts the account's payouts of the UTC month `at` is in.
pub fn month_stream(account: &str, at: &str) -> Result<String, Refused> {
    let [first, _] = month_window(at)?;
    Ok(format!("settlement.payout-month-{account}-{}", &first[..7]))
}

/// The first instant of the UTC month `at` is in, and of the next (`payoutUtcMonthWindow`).
pub fn month_window(at: &str) -> Result<[String; 2], Refused> {
    let Parsed::Ms(ms) = time::parse(at) else {
        return Err(UNREADABLE);
    };
    let (year, month, _) = time::civil_from_days(ms.div_euclid(MS_PER_DAY));
    let first = |year, month| {
        time::iso(time::days_from_civil(year, month, 1) * MS_PER_DAY).ok_or(UNREADABLE)
    };
    let next = if month == 12 {
        first(year + 1, 1)
    } else {
        first(year, month + 1)
    };
    Ok([first(year, month)?, next?])
}

impl Month {
    pub fn read(history: &[Fact]) -> Result<Self, Refused> {
        let mut month = Self::default();
        for fact in history {
            month.apply(&fact.kind, &fact.payload)?;
        }
        Ok(month)
    }

    fn apply(&mut self, kind: &str, of: &Value) -> Result<(), Refused> {
        match kind {
            BASELINE if self.initialized => {}
            BASELINE => {
                let ids = of["activePayoutIds"].as_array().ok_or(UNREADABLE)?;
                let ids = ids.iter().map(|id| id.as_str().map(str::to_owned));
                self.active = ids.collect::<Option<_>>().ok_or(UNREADABLE)?;
                self.initialized = true;
            }
            COUNTED => self.active.push(required(of, "payoutId")?),
            RELEASED => {
                let released = required(of, "payoutId")?;
                self.active.retain(|id| *id != released);
            }
            _ => return Err(UNREADABLE),
        }
        Ok(())
    }

    /// What a month that has no facts yet begins with: `baseline`, its payouts that did not
    /// fail, in order.
    fn begin(&mut self, account: &str, mut baseline: Vec<String>, at: &str) -> Option<Event> {
        if self.initialized {
            return None;
        }
        baseline.dedup();
        let data = json!({
            "accountId": account,
            "activePayoutIds": baseline,
            "recordedAt": at,
        });
        self.active = baseline;
        self.initialized = true;
        Some((BASELINE, data))
    }

    /// `planPayoutMonthRequest`: one more payout counts. Whether it is the only one, and
    /// what is recorded. `baseline` is as `begin` takes it.
    pub fn count(
        mut self,
        account: &str,
        payout: &str,
        baseline: Vec<String>,
        at: &str,
    ) -> (bool, Vec<Event>) {
        let mut events: Vec<_> = self.begin(account, baseline, at).into_iter().collect();
        let is_first = self.active.is_empty();
        if !self.active.iter().any(|own| own == payout) {
            let data = json!({ "accountId": account, "payoutId": payout, "requestedAt": at });
            events.push((COUNTED, data));
        }
        (is_first, events)
    }

    /// `planPayoutMonthFailure`: a failed payout no longer counts. `baseline` is as `begin`
    /// takes it.
    pub fn release(mut self, payout: &Payout, baseline: Vec<String>, at: &str) -> Vec<Event> {
        let begun = self.begin(&payout.account, baseline, at);
        let mut events: Vec<_> = begun.into_iter().collect();
        if self.active.contains(&payout.id) {
            let data = json!({
                "accountId": payout.account,
                "payoutId": payout.id,
                "failedAt": at,
            });
            events.push((RELEASED, data));
        }
        events
    }
}

/// What a seller's wallet says of one payout. Its entries are matched by payout to say
/// whether it holds the money, and by their own ids to say what is still to be credited,
/// as the incumbent does.
pub struct Ledger {
    wallet: Wallet,
    /// What the wallet paid for this payout and has not back, in cents.
    held: i64,
    /// The cents of the payout's debit and of its fee, each while no credit answers it.
    net: Option<i64>,
    fee: Option<i64>,
    credited: bool,
}

/// What the entries of a wallet read so far say of one payout, for a caller that reads its events in pages.
pub struct Tally {
    payout: String,
    /// The payout's debit and credit, and those of its fee, by the ids they are posted under.
    named: [String; 4],
    /// The cents of the first entry under each.
    posted: [Option<i64>; 4],
    wallet: Wallet,
    held: i64,
}

impl Tally {
    pub fn of(payout: &str) -> Self {
        let entry = |kind| format!("led_payout{kind}_{payout}");
        Self {
            payout: payout.to_owned(),
            named: ["", "_reversal", "_fee", "_fee_reversal"].map(entry),
            posted: [None; 4],
            wallet: Wallet::default(),
            held: 0,
        }
    }

    /// The next event of the wallet's stream.
    pub fn apply(&mut self, kind: &str, payload: &Value) -> Result<(), Refused> {
        self.wallet.apply(kind, payload).map_err(|_| WALLET)?;
        if kind != wallet::POSTED {
            return Ok(());
        }
        let of = |field| payload.get(field).and_then(Value::as_str);
        let amount = of("amount").and_then(wallet::signed_cents);
        let (Some(cents), Some(id), Some(direction)) =
            (amount, of("ledgerEntryId"), of("direction"))
        else {
            return Err(WALLET);
        };
        if of("payoutId") == Some(&self.payout) {
            self.held += match direction {
                "debit" => cents,
                "credit" => -cents,
                _ => 0,
            };
        }
        if let Some(at) = self.named.iter().position(|named| named == id) {
            self.posted[at].get_or_insert(cents);
        }
        Ok(())
    }

    /// What they came to, once there are no more.
    pub fn ledger(self) -> Ledger {
        let [debit, credit, fee, fee_credit] = self.posted;
        Ledger {
            wallet: self.wallet,
            held: self.held,
            net: debit.filter(|_| credit.is_none()),
            fee: fee.filter(|_| fee_credit.is_none()),
            credited: credit.is_some(),
        }
    }
}

/// The credits that give a wallet its money back.
pub struct Refund {
    pub events: Vec<Event>,
    /// Whether the wallet still paid for the payout after them.
    pub short: bool,
}

impl Ledger {
    pub fn read(history: &[Fact], payout: &str) -> Result<Self, Refused> {
        let mut tally = Tally::of(payout);
        for fact in history {
            tally.apply(&fact.kind, &fact.payload)?;
        }
        Ok(tally.ledger())
    }

    /// Whether the wallet still pays for the payout, so that it may be sent.
    pub fn held(&self) -> bool {
        self.held > 0
    }

    /// Whether the payout's debit has no credit yet.
    pub fn awaits_credit(&self) -> bool {
        self.net.is_some()
    }

    /// Whether the wallet has the payout's money back.
    pub fn credited(&self) -> bool {
        self.credited
    }

    /// A credit for each debit of the payout that has none. Either append can also take a
    /// lost card dispute back, whose entries are not the payout's.
    pub fn refund(&self, payout: &Payout, why: &str, at: &str) -> Result<Refund, Refused> {
        let at = Value::from(at);
        let mut wallet = self.wallet.clone();
        let mut refund = Refund {
            events: Vec::new(),
            short: false,
        };
        let mut held = self.held;
        for (due, entry, kind) in [
            (self.net, "led_payout_reversal", "payout-reversal"),
            (self.fee, "led_payout_fee_reversal", "fee"),
        ] {
            let Some(cents) = due else { continue };
            let credit = Posting {
                account: payout.account.clone(),
                entry: format!("{entry}_{}", payout.id),
                kind,
                credit: true,
                cents,
                pending: false,
                order: None,
                payment: None,
                description: why.to_owned(),
                overdraw: false,
                prepaid: Prepaid::Untouched,
                at: Some(&at),
            };
            let opened = wallet.open(&payout.account, credit.at);
            let opened = opened.map_err(|_| WALLET)?;
            wallet.record(&opened).map_err(|_| WALLET)?;
            let mut posted = wallet.post(&credit).map_err(|_| WALLET)?;
            if let Some((_, data)) = posted
                .iter_mut()
                .find(|(_, data)| data["ledgerEntryId"] == credit.entry)
            {
                data["payoutId"] = payout.id.clone().into();
            }
            wallet.record(&posted).map_err(|_| WALLET)?;
            refund.events.extend(opened);
            refund.events.extend(posted);
            held -= cents;
        }
        refund.short = held > 0;
        Ok(refund)
    }
}

/// What is on record of a payout at Stripe.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Trail {
    pub transfer: Option<String>,
    /// A transfer was begun, whatever came of it.
    pub transfer_tried: bool,
    pub transfer_returned: bool,
    pub payout: Option<String>,
    /// A payout from the seller's account was begun, whatever came of it.
    pub payout_tried: bool,
}

/// What must happen before the wallet of a failed payout is credited.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Owed<'a> {
    /// The platform has the money.
    Nothing,
    /// Nobody can say where the money is, so a person must look.
    Unclear,
    /// This transfer has to come back.
    Return(&'a str),
}

impl Trail {
    /// Whether a transfer may have been made.
    pub fn sent(&self) -> bool {
        self.transfer_tried || self.transfer.is_some()
    }

    /// Whether a transfer was made that is not back.
    pub fn out(&self) -> bool {
        self.transfer.is_some() && !self.transfer_returned
    }

    /// `returnPayoutTransfer`, before it asks. `cause` is what Stripe said of the payout,
    /// now or when it failed, and `not_made` that it has no transfer for it.
    pub fn owes(&self, cause: Option<Cause>, not_made: bool) -> Owed<'_> {
        if self.transfer_returned {
            return Owed::Nothing;
        }
        let Some(transfer) = &self.transfer else {
            return match cause {
                Some(Cause::TransferRefused) => Owed::Nothing,
                _ if not_made => Owed::Nothing,
                None if !self.transfer_tried => Owed::Nothing,
                _ => Owed::Unclear,
            };
        };
        // Whether the money can only be in the seller's account.
        let there = match cause {
            Some(Cause::PayoutFailed) => true,
            Some(Cause::PayoutRefused) if self.payout.is_none() => true,
            _ => !self.payout_tried,
        };
        if there {
            Owed::Return(transfer)
        } else {
            Owed::Unclear
        }
    }
}

/// A field's text. None when it is absent or null.
fn text(of: &Value, field: &str) -> Result<Option<String>, Refused> {
    match of.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => Ok(Some(text.clone())),
        Some(_) => Err(UNREADABLE),
    }
}

fn required(of: &Value, field: &str) -> Result<String, Refused> {
    text(of, field)?.ok_or(UNREADABLE)
}
