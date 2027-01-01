//! What Stripe reports of a seller's payout: that it reached their bank, or that it failed. `handleMoneyMovementEvent`
//! of `payout-provider-events.ts`, and `completePayoutFromProvider` and `failPayoutAndReverseWallet` of
//! `payout-primitives.ts` behind it.
//!
//! Stripe sends a report again until it is answered, so each step looks at what is on record before it adds to it.
//! A payout that is not sent when a seller asks for it (`request.rs`) fails in the same way.

use crate::{NAME, signals::Signal, snapshot::Snapshot};
use chase_sets_api_mounts::Commits;
use chase_sets_event_store::{
    Append, Context, DbError, Expected, NewEvent, Param, Pool, Session, StoreError, Stored, Type,
    append_all, column, fold_stream, now,
};
use chase_sets_projection_runner::{Fact, js};
use chase_sets_settlement_fulfillment_source_runner::wallet;
use chase_sets_settlement_payout_check_runner::{
    ANOTHER_COMPLETION, CONTRADICTED, Cause, Event, Failure, Ledger, MISSING, Month, Owed, Payout,
    Refused, Status, Tally, USD, month_stream, month_window, payout_stream,
    records::{
        ANOTHER_PAID, BY_COMPLETION, BY_FAILURE, Kind, MISMATCH, NOT_RETURNED, Named, ON_RECORD,
        OTHER_REQUEST, OTHER_TRANSFER, Operation, Order, PAID_AFTER_FAILURE, PAYOUT, PROVIDER,
        REFUSED_AFTER_SENDING, STILL_OUT, TRANSFER, TRANSFER_UNCLEAR, TWO_ACCOUNTS, UNCREDITED,
        trail,
    },
    sql,
};
use chase_sets_settlement_payout_runner::display_reference;
use chase_sets_stripe::{
    Stripe,
    payouts::{Sending, Stuck},
};

/// How often a change is made anew because somebody else wrote first.
pub const TRIES: usize = 5;
/// The largest payload the event store takes.
pub const PAYLOAD_LIMIT: usize = 65_536;

/// Why a report could not be taken in. Stripe is told only that it was not, and sends it again.
#[derive(Debug, PartialEq, Eq)]
pub enum Trouble {
    /// Somebody else wrote first.
    Overtaken,
    /// The connection went before the answer came, so nobody knows what was stored.
    Lost,
    /// The payout or its wallet does not take it.
    Refused(Refused),
    /// A few words that are safe to log.
    Other(String),
}

impl Trouble {
    pub fn of(why: &str) -> Self {
        Self::Other(why.to_owned())
    }
}

impl Trouble {
    pub fn reason(&self) -> &str {
        match self {
            Self::Overtaken => "somebody else wrote first",
            Self::Lost => "the database connection failed",
            Self::Refused(refused) => refused.code,
            Self::Other(why) => why,
        }
    }

    /// Says in the log why Stripe has to send a report again.
    pub fn log(&self) {
        let reason = self.reason();
        tracing::warn!(reason, "A report from Stripe was not taken in.");
    }

    /// Says in the log why something Stripe made is not on record yet.
    pub fn log_unrecorded(&self) {
        let reason = self.reason();
        tracing::warn!(
            reason,
            "What Stripe made for a payout is not on record yet."
        );
    }
}

impl From<DbError> for Trouble {
    fn from(error: DbError) -> Self {
        match error {
            DbError::Lost => Self::Lost,
            error => Self::Other(error.to_string()),
        }
    }
}

impl From<StoreError> for Trouble {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Conflict => Self::Overtaken,
            StoreError::Db(error) => error.into(),
            error => Self::Other(error.to_string()),
        }
    }
}

impl From<Refused> for Trouble {
    fn from(refused: Refused) -> Self {
        Self::Refused(refused)
    }
}

/// A payout as Stripe reports it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Report {
    /// Stripe's name for it.
    pub reference: String,
    /// The payout it was created for, where it says so.
    pub payout: Option<String>,
    pub status: String,
    pub cents: Option<i64>,
    pub currency: Option<String>,
    pub failure_code: Option<String>,
    /// Stripe's own words. For the record only, never for a log.
    pub failure_message: Option<String>,
    pub at: String,
}

/// The payout a report is taken to be of, as its page has it, or its own stream where there is no page.
#[derive(Debug)]
struct Found {
    id: String,
    account: String,
    has_failed: bool,
    has_reference: bool,
    cents: Option<i64>,
    currency: String,
}

macro_rules! page {
    ($filter:literal) => {
        concat!(
            "SELECT payout_id, account_id, status, provider_payout_reference IS NOT NULL, net_amount::text, \
                currency_code FROM settlement_payout_pages WHERE ",
            $filter
        )
    };
}

/// `getPayoutByProviderPayoutReference`
const BY_REFERENCE: &str = page!("provider_payout_reference = $1");
/// `getPayoutByProviderOperationReference`
const BY_OPERATION: &str = page!(
    "payout_id = (SELECT payout_id FROM settlement_provider_operations \
        WHERE provider_object_reference = $1 AND payout_id IS NOT NULL \
        ORDER BY completed_at DESC NULLS LAST, updated_at DESC, operation_key DESC LIMIT 1)"
);
/// `readCompleteStream`, a page at a time.
const HISTORY: &str = "SELECT stream_version, event_type, payload FROM event_store_events \
    WHERE stream_id = $1 AND stream_version > $2 ORDER BY stream_version LIMIT 500";

/// An event of a stream, with only what a decision reads of one.
fn fact(version: i64, kind: String, payload: serde_json::Value) -> Fact {
    Fact {
        id: String::new(),
        stream: String::new(),
        version,
        position: 0,
        kind,
        payload,
        recorded_at: String::new(),
        occurred_at: String::new(),
        trace_id: None,
    }
}

/// Every event of a stream.
pub async fn history(db: &mut Session, stream: &str) -> Result<Vec<Fact>, DbError> {
    let mut history: Vec<Fact> = Vec::new();
    loop {
        let after = history.last().map_or(0, |fact| fact.version);
        let params: [Param<'_>; 2] = [(&stream, Type::TEXT), (&after, Type::INT8)];
        let rows = db.query(HISTORY, &params).await?;
        for row in &rows {
            history.push(fact(column(row, 0)?, column(row, 1)?, column(row, 2)?));
        }
        if rows.is_empty() {
            return Ok(history);
        }
    }
}

/// What the wallet of a payout says of it, and the length of the wallet's history.
async fn ledger(db: &mut Session, payout: &Payout) -> Result<(Ledger, i64), Trouble> {
    let stream = wallet::stream(&payout.account);
    let mut tally = Tally::of(&payout.id);
    let length = fold_stream(db, &stream, |kind, payload| tally.apply(kind, payload));
    let length = length.await??;
    Ok((tally.ledger(), length))
}
/// Events for the end of one stream.
pub struct Write {
    pub stream: String,
    pub version: i64,
    pub events: Vec<Event>,
}

/// A payout as its own history has it, for a decision and for whoever asks.
pub struct Own {
    pub payout: Payout,
    pub shown: Snapshot,
}

pub async fn own(db: &mut Session, id: &str) -> Result<Option<Own>, Trouble> {
    Own::of(&history(db, &payout_stream(id)).await?)
}

impl Own {
    fn of(history: &[Fact]) -> Result<Option<Self>, Trouble> {
        Ok(Payout::read(history)?.map(|payout| Self {
            payout,
            shown: Snapshot::of(history),
        }))
    }

    /// One that begins with this.
    pub fn new((kind, payload): Event) -> Result<Self, Trouble> {
        let own = Self::of(&[fact(1, kind.into(), payload)])?;
        own.ok_or_else(|| MISSING.into())
    }

    fn write(&self, events: Vec<Event>) -> Write {
        Write {
            stream: payout_stream(&self.payout.id),
            version: self.shown.version,
            events,
        }
    }
}

/// How a payout fails, and what its wallet is told of it.
#[derive(Clone, Copy)]
pub struct Fall<'a> {
    pub failure: Failure<'a>,
    /// Why, for the credits of the wallet. Without it they name the payout.
    pub words: Option<&'a str>,
    pub at: &'a str,
    /// The hold that whoever reports it has on the payout, if any.
    pub attempt: Option<&'a str>,
}

/// A payout that failed, now or before.
pub struct Fallen {
    payout: Payout,
    pub shown: Snapshot,
    is_new: bool,
}

/// `listSettlementProviderOperationsForPayout`
async fn operations(db: &mut Session, payout: &str) -> Result<Vec<Operation>, DbError> {
    let rows = db.query(sql::OPERATIONS, &[(&payout, Type::TEXT)]).await?;
    let made = rows.iter().map(|row| {
        Ok(Operation {
            name: column(row, 0)?,
            kind: column(row, 1)?,
            key: column(row, 2)?,
            request: column(row, 3)?,
            status: column(row, 4)?,
            object: column(row, 5)?,
            recent: column(row, 6)?,
        })
    });
    made.collect()
}

/// Whether it is the transfer or the payout itself (`PAYOUT_SENDING_OPERATIONS`).
fn sends(operation: &Operation) -> bool {
    matches!(&*operation.kind, TRANSFER | PAYOUT)
}

/// `payoutRecordsDiffer`: why what was asked of Stripe for a payout does not fit it.
fn differ(made: &[Operation], found: &Found) -> Option<Refused> {
    if Named::by(made).differ() {
        return Some(TWO_ACCOUNTS);
    }
    let net = found.cents.and_then(|cents| wallet::amount(cents).ok());
    let own = [
        ("payoutId", Some(&*found.id)),
        ("accountId", Some(&*found.account)),
        ("amount", net.as_deref()),
        ("currencyCode", Some(&*found.currency)),
    ];
    let sent = |operation: &&Operation| sends(operation);
    let is_other = made.iter().filter(sent).any(|operation| {
        own.iter().any(|(field, own)| {
            let asked = operation.request[field].as_str();
            asked.is_some_and(|asked| Some(asked) != *own)
        })
    });
    is_other.then_some(OTHER_REQUEST)
}

impl Report {
    /// `reportsThisPayout`: whether it is all of this payout, and `reference` is how that is called.
    fn is_of(&self, found: &Found, reference: &str) -> bool {
        self.reference == reference
            && self
                .payout
                .as_ref()
                .is_none_or(|payout| *payout == found.id)
            && self.cents.is_some()
            && self.cents == found.cents
            && self.currency.as_ref() == Some(&found.currency)
    }

    fn failure(&self) -> Failure<'_> {
        Failure {
            reported: Some(&self.reference),
            reason: said(self.failure_message.as_deref()),
            status: js::trim(&self.status),
            code: said(self.failure_code.as_deref()),
            message: said(self.failure_message.as_deref()),
            cause: Some(Cause::PayoutFailed),
        }
    }

    fn fall(&self) -> Fall<'_> {
        Fall {
            failure: self.failure(),
            words: self.failure_message.as_deref(),
            at: &self.at,
            attempt: None,
        }
    }
}

/// `normalizeOptionalText`
fn said(text: Option<&str>) -> Option<&str> {
    text.map(js::trim).filter(|text| !text.is_empty())
}

/// Takes in what Stripe reports.
#[derive(Clone, Copy)]
pub struct Books<'a> {
    pub db: &'a Pool,
    pub stripe: &'a Stripe,
    /// Whose name it is stored in.
    pub context: &'a Context,
    pub commits: &'a Commits,
}

impl Books<'_> {
    /// Adds to streams in the transaction the session has open, and ends it.
    pub async fn commit(&self, db: &mut Session, writes: Vec<Write>) -> Result<(), Trouble> {
        let stored = self.append(db, writes).await?;
        db.commit().await.map_err(StoreError::from)?;
        self.tell(&stored);
        Ok(())
    }

    /// Lets later reads wait for what was stored, once it is.
    pub fn tell(&self, stored: &[Vec<Stored>]) {
        for stored in stored {
            self.commits.record(NAME, stored);
        }
    }

    /// Adds to streams in the transaction the session has open.
    pub async fn append(
        &self,
        db: &mut Session,
        writes: Vec<Write>,
    ) -> Result<Vec<Vec<Stored>>, Trouble> {
        let writes: Vec<_> = writes
            .into_iter()
            .map(|write| {
                let events = write.events.into_iter().map(|(kind, payload)| NewEvent {
                    kind,
                    payload,
                    metadata: serde_json::Value::Null,
                });
                (write.stream, write.version, events.collect::<Vec<_>>())
            })
            .collect();
        let mut events = writes.iter().flat_map(|(_, _, events)| events);
        if events.any(|event| js::stringify(&event.payload).len() > PAYLOAD_LIMIT) {
            return Err(Trouble::of("an event is too large"));
        }
        let appends: Vec<_> = writes
            .iter()
            .map(|(stream, version, events)| Append {
                stream,
                expected: Expected::Version(*version),
                context: self.context,
                events,
            })
            .collect();
        Ok(append_all(db, &appends).await?)
    }

    /// `getPayoutByProviderPayoutReference`, or by what it was asked for with, or by its own name.
    async fn find(&self, report: &Report) -> Result<Found, Trouble> {
        let mut db = self.db.session().await?;
        for page in [BY_REFERENCE, BY_OPERATION] {
            let rows = db.query(page, &[(&report.reference, Type::TEXT)]).await?;
            if let Some(row) = rows.first() {
                let status: String = column(row, 2)?;
                let net: String = column(row, 4)?;
                return Ok(Found {
                    id: column(row, 0)?,
                    account: column(row, 1)?,
                    has_failed: status == "failed",
                    has_reference: column(row, 3)?,
                    cents: wallet::signed_cents(&net),
                    currency: column(row, 5)?,
                });
            }
        }
        if let Some(id) = &report.payout
            && let Some(Own { payout, .. }) = own(&mut db, id).await?
        {
            return Ok(Found {
                has_failed: payout.status == Status::Failed,
                has_reference: payout.payout.is_some(),
                cents: Some(payout.cents),
                currency: USD.into(),
                id: payout.id,
                account: payout.account,
            });
        }
        Signal::MoneyWebhookIgnored.record(None, None);
        Err(Trouble::of("no payout has this reference"))
    }

    /// `recordOperation` of a payout a person has to look at. It is told and logged once for each reason, until
    /// what happened to the payout answers it.
    async fn review(
        &self,
        db: &mut Session,
        id: &str,
        account: &str,
        why: Refused,
    ) -> Result<(), Trouble> {
        let at = now();
        let params: [Param<'_>; 5] = [
            (&PROVIDER, Type::TEXT),
            (&account, Type::TEXT),
            (&id, Type::TEXT),
            (&why.why, Type::TEXT),
            (&at, Type::TEXT),
        ];
        if db.execute(sql::REVIEW, &params).await? > 0 {
            Signal::PayoutToReview.record(Some(account), Some(why.code));
        }
        Ok(())
    }

    async fn asks_about(&self, found: &Found, why: Refused) -> Result<(), Trouble> {
        let mut db = self.db.session().await?;
        self.review(&mut db, &found.id, &found.account, why).await
    }

    /// What is on record for a payout: the reference its own stream has, the one it was asked for with, and why its
    /// requests disagree when they do.
    async fn records(
        &self,
        found: &Found,
    ) -> Result<(Option<String>, Option<String>, Option<Refused>), Trouble> {
        let mut db = self.db.session().await?;
        let committed = own(&mut db, &found.id).await?;
        let committed = committed.and_then(|own| own.payout.payout);
        let made = operations(&mut db, &found.id).await?;
        let asked = made.iter().find(|operation| operation.kind == PAYOUT);
        let asked = asked.and_then(|operation| operation.object.clone());
        Ok((committed, asked, differ(&made, found)))
    }

    /// `payout-completed`. Whether it changed anything.
    pub async fn paid(&self, report: &Report) -> Result<bool, Trouble> {
        let found = self.find(report).await?;
        if found.has_failed {
            self.asks_about(&found, PAID_AFTER_FAILURE).await?;
            return Ok(false);
        }
        let (committed, asked, differs) = self.records(&found).await?;
        // Another payout than the one on record is told apart where the payout is completed.
        let reference = asked.filter(|_| committed.is_none());
        let reference = reference.as_deref().unwrap_or(&report.reference);
        if !report.is_of(&found, reference) {
            self.asks_about(&found, MISMATCH).await?;
            return Ok(false);
        }
        if let Some(why) = differs {
            self.asks_about(&found, why).await?;
        }
        for _ in 1..TRIES {
            match self.complete(&found, report).await {
                Err(Trouble::Overtaken) => {}
                told => return told,
            }
        }
        self.complete(&found, report).await
    }

    /// `completePayoutFromProvider`
    async fn complete(&self, found: &Found, report: &Report) -> Result<bool, Trouble> {
        let mut db = self.db.session().await?;
        db.begin().await?;
        let own = own(&mut db, &found.id).await?.ok_or(MISSING)?;
        let payout = &own.payout;
        let status = said(Some(&report.status)).unwrap_or_default();
        let refused = match payout.completed(&report.reference, status, &report.at) {
            Err(ANOTHER_COMPLETION) => Some(ANOTHER_PAID),
            _ if payout.status == Status::Failed => Some(PAID_AFTER_FAILURE),
            Err(refused) => return Err(refused.into()),
            Ok(events) => {
                let is_changed = !events.is_empty();
                let is_completed = payout.active();
                self.answered(&mut db, payout, false, Some(&report.reference))
                    .await?;
                self.commit(&mut db, vec![own.write(events)]).await?;
                if is_completed {
                    Signal::PayoutCompleted.record(Some(&found.account), None);
                }
                return Ok(is_changed);
            }
        };
        if let Some(why) = refused {
            self.review(&mut db, &found.id, &found.account, why).await?;
            db.commit().await?;
        }
        Ok(false)
    }

    /// `closeAnsweredReviews`: what became of a payout answers what was asked about it.
    async fn answered(
        &self,
        db: &mut Session,
        payout: &Payout,
        has_failed: bool,
        reference: Option<&str>,
    ) -> Result<(), Trouble> {
        let at = now();
        let mut reasons: Vec<_> = BY_COMPLETION.iter().map(|asked| asked.why).collect();
        if has_failed {
            // The scheduled check asks the last of these, and the TypeScript API never does.
            reasons.extend(
                BY_FAILURE
                    .iter()
                    .chain([&UNCREDITED])
                    .map(|asked| asked.why),
            );
        }
        let unclear = has_failed.then_some(TRANSFER_UNCLEAR.why);
        let params: [Param<'_>; 5] = [
            (&payout.id, Type::TEXT),
            (&reference, Type::TEXT),
            (&at, Type::TEXT),
            (&reasons, Type::TEXT_ARRAY),
            (&unclear, Type::TEXT),
        ];
        db.execute(sql::ANSWERED, &params).await?;
        Ok(())
    }

    /// `payout-failed`. Whether it changed anything.
    pub async fn failed(&self, report: &Report) -> Result<bool, Trouble> {
        let found = self.find(report).await?;
        let (committed, asked, differs) = self.records(&found).await?;
        let reference = committed.or(asked);
        let reference = reference.as_deref().unwrap_or(&report.reference);
        let why = if report.is_of(&found, reference) {
            differs
        } else {
            Some(MISMATCH)
        };
        if let Some(why) = why {
            // Nothing is credited: the money may be somewhere these records do not say.
            self.asks_about(&found, why).await?;
            return Ok(false);
        }
        if !found.has_reference && !found.has_failed {
            self.name(&found, report).await?;
        }
        let fall = report.fall();
        let fallen = self.fail(&found.id, &fall).await?;
        let is_changed = self.give_back(&fallen.payout, &fall).await? || fallen.is_new;
        if is_changed {
            Signal::PayoutFailed.record(Some(&found.account), None);
        }
        Ok(is_changed)
    }

    /// `recordPayoutProviderReferences`: a later failure names the payout at Stripe that a page does not have yet.
    async fn name(&self, found: &Found, report: &Report) -> Result<(), Trouble> {
        let (reference, status) = (Some(&*report.reference), said(Some(&report.status)));
        let named = |payout: &Payout| payout.referenced(None, reference, status, &report.at);
        self.change(&found.id, named).await?;
        Ok(())
    }

    /// Stores what is new of a payout that is not settled, unless somebody else wrote first. How it is then.
    pub async fn change(
        &self,
        id: &str,
        news: impl FnOnce(&Payout) -> Option<Event>,
    ) -> Result<Snapshot, Trouble> {
        let mut db = self.db.session().await?;
        db.begin().await?;
        let own = own(&mut db, id).await?.ok_or(MISSING)?;
        if !own.payout.active() {
            return Err(Trouble::of("the payout is settled"));
        }
        let news: Vec<_> = news(&own.payout).into_iter().collect();
        let after = own.shown.after(&news);
        self.commit(&mut db, vec![own.write(news)]).await?;
        Ok(after)
    }

    /// `failPayoutAndReverseWallet`: the payout as it is then.
    pub async fn close(&self, payout: &Payout, fall: &Fall<'_>) -> Result<Snapshot, Trouble> {
        let of_a_refusal = matches!(
            fall.failure.cause,
            Some(Cause::TransferRefused | Cause::PayoutRefused)
        );
        if of_a_refusal
            && let Some(attempt) = fall.attempt
            && !self.holds(sql::RENEW, &payout.id, attempt).await?
        {
            // Somebody else may have asked for the same since then, and settles it.
            return Ok(self.own(&payout.id).await?.shown);
        }
        let fallen = match self.fail(&payout.id, fall).await {
            Err(Trouble::Refused(CONTRADICTED)) => {
                let mut db = self.db.session().await?;
                self.review(&mut db, &payout.id, &payout.account, REFUSED_AFTER_SENDING)
                    .await?;
                drop(db);
                return Ok(self.own(&payout.id).await?.shown);
            }
            told => told?,
        };
        self.give_back(&fallen.payout, fall).await?;
        Ok(fallen.shown)
    }

    /// A payout as its own history has it.
    pub async fn own(&self, id: &str) -> Result<Own, Trouble> {
        let own = own(&mut self.db.session().await?, id).await?;
        own.ok_or_else(|| MISSING.into())
    }

    /// Whether somebody put on record that Stripe is asked to send a payout, whatever became of it.
    pub async fn has_asked(&self, payout: &str) -> Result<bool, DbError> {
        let made = operations(&mut self.db.session().await?, payout).await?;
        Ok(made.iter().any(sends))
    }

    /// Takes, keeps or ends the hold `attempt` on what is asked of Stripe for a payout. Whether it was there to be.
    pub async fn holds(
        &self,
        statement: &str,
        payout: &str,
        attempt: &str,
    ) -> Result<bool, DbError> {
        let params: [Param<'_>; 2] = [(&payout, Type::TEXT), (&attempt, Type::TEXT)];
        let mut db = self.db.session().await?;
        Ok(db.execute(statement, &params).await? > 0)
    }

    /// `commitPayoutFailure`
    pub async fn fail(&self, id: &str, fall: &Fall<'_>) -> Result<Fallen, Trouble> {
        for _ in 1..TRIES {
            match self.fail_once(id, fall).await {
                Err(Trouble::Overtaken) => {}
                told => return told,
            }
        }
        self.fail_once(id, fall).await
    }

    async fn fail_once(&self, id: &str, fall: &Fall<'_>) -> Result<Fallen, Trouble> {
        let mut db = self.db.session().await?;
        db.begin().await?;
        let own = own(&mut db, id).await?.ok_or(MISSING)?;
        let payout = &own.payout;
        let failed = payout.failed(&fall.failure, fall.at)?;
        let failed: Vec<_> = failed.into_iter().collect();
        let fallen = Fallen {
            payout: payout.clone().after(&failed)?,
            shown: own.shown.after(&failed),
            is_new: !failed.is_empty(),
        };
        let counted = Counted::read(&mut db, &payout.account, &payout.requested_at).await?;
        let released = Write {
            stream: counted.stream,
            version: counted.version,
            events: counted.month.release(payout, counted.baseline, fall.at),
        };
        if fallen.is_new || !released.events.is_empty() {
            let writes = vec![released, own.write(failed)];
            self.commit(&mut db, writes).await?;
        }
        Ok(fallen)
    }

    /// The rest of `failPayoutAndReverseWallet`: the wallet of a failed payout gets its money once the platform has
    /// it. Whether it got any.
    async fn give_back(&self, payout: &Payout, fall: &Fall<'_>) -> Result<bool, Trouble> {
        let mut db = self.db.session().await?;
        let held = db
            .query(
                sql::HELD,
                &[(&payout.id, Type::TEXT), (&fall.attempt, Type::TEXT)],
            )
            .await?;
        if !held.is_empty() {
            // Somebody may be sending it right now. A later check returns the money.
            return Ok(false);
        }
        let made = operations(&mut db, &payout.id).await?;
        let trail = trail(payout, &made);
        let (ledger, _) = ledger(&mut db, payout).await?;
        let words = fall.words.map(str::to_owned);
        let words = words
            .unwrap_or_else(|| format!("Reversed failed payout {}", display_reference(&payout.id)));
        // Before a transfer comes back for a credit the wallet would refuse.
        ledger.refund(payout, &words, fall.at)?;
        let is_open = if ledger.awaits_credit() {
            // A refusal is kept with the failure, for whoever is not told of it.
            match trail.owes(fall.failure.cause.or(payout.refusal), false) {
                Owed::Nothing => false,
                Owed::Unclear => {
                    self.review(&mut db, &payout.id, &payout.account, ON_RECORD)
                        .await?;
                    return Ok(false);
                }
                Owed::Return(transfer) => {
                    drop(db);
                    if !self.bring_back(payout, transfer).await? {
                        return Ok(false);
                    }
                    db = self.db.session().await?;
                    false
                }
            }
        } else if trail.out() {
            self.review(&mut db, &payout.id, &payout.account, STILL_OUT)
                .await?;
            true
        } else {
            false
        };
        if !is_open && (ledger.awaits_credit() || ledger.credited() || trail.transfer_returned) {
            // Before the credit: a try that ends in between leaves money to give back, which the next one finishes.
            let transfer = trail.transfer.as_deref();
            self.answered(&mut db, payout, true, transfer).await?;
        }
        drop(db);
        for _ in 1..TRIES {
            match self.credit(payout, &words, fall.at).await {
                Err(Trouble::Overtaken) => {}
                told => return told,
            }
        }
        self.credit(payout, &words, fall.at).await
    }

    /// `returnPayoutTransfer`, once it is known which transfer. Whether it is back. What is asked is on record before
    /// Stripe hears of it, and no connection waits for the answer.
    async fn bring_back(&self, payout: &Payout, transfer: &str) -> Result<bool, Trouble> {
        let order = Order::new(Kind::Return(transfer.to_owned()), payout, "", &[])?;
        self.begin(&order).await?;
        let sending = Sending {
            payout_id: &payout.id,
            account_id: &payout.account,
            connected: "",
            amount: payout.cents,
            currency: USD,
        };
        let returned = self.stripe.bring_back(transfer, &sending, &order.key).await;
        let mut db = self.db.session().await?;
        db.begin().await?;
        let is_back = match &returned {
            Ok(reference) => {
                succeeded(&mut db, &order, reference).await?;
                true
            }
            Err(stuck) => {
                let why = match stuck {
                    Stuck::OtherAmount => OTHER_TRANSFER.why.to_owned(),
                    Stuck::Fault(fault) => fault.to_string(),
                };
                undone(&mut db, &order, &why).await?;
                self.review(&mut db, &payout.id, &payout.account, NOT_RETURNED)
                    .await?;
                false
            }
        };
        db.commit().await?;
        Ok(is_back)
    }

    /// `recordSettlementProviderOperationPending`: what Stripe is about to be asked for.
    pub async fn begin(&self, order: &Order) -> Result<(), DbError> {
        let ((kind, _), payout) = (order.kind.names(), &order.payout);
        let (request, at) = (js::stringify(&order.request()), now());
        let params: [Param<'_>; 8] = [
            (&order.operation, Type::TEXT),
            (&PROVIDER, Type::TEXT),
            (&kind, Type::TEXT),
            (&payout.account, Type::TEXT),
            (&payout.id, Type::TEXT),
            (&order.key, Type::TEXT),
            (&request, Type::TEXT),
            (&at, Type::TEXT),
        ];
        let mut db = self.db.session().await?;
        db.execute(sql::PENDING, &params).await?;
        Ok(())
    }

    /// Credits what the wallet paid for a payout and has not back, each once.
    async fn credit(&self, payout: &Payout, words: &str, at: &str) -> Result<bool, Trouble> {
        let mut db = self.db.session().await?;
        db.begin().await?;
        let (ledger, version) = ledger(&mut db, payout).await?;
        let refund = ledger.refund(payout, words, at)?;
        let credits = refund.events.iter();
        let credits = credits.filter(|(kind, data)| {
            *kind == wallet::POSTED && data["payoutId"].as_str() == Some(&payout.id)
        });
        let credits = credits.count();
        if credits == 0 {
            db.rollback().await?;
            return Ok(false);
        }
        let write = Write {
            stream: wallet::stream(&payout.account),
            version,
            events: refund.events,
        };
        self.commit(&mut db, vec![write]).await?;
        for _ in 0..credits {
            Signal::PayoutReversed.record(Some(&payout.account), None);
        }
        Ok(true)
    }
}

/// `recordSettlementProviderOperationSucceeded` and `recordSettlementProviderIdempotencyKey`: what Stripe calls what
/// it made.
pub async fn succeeded(db: &mut Session, order: &Order, reference: &str) -> Result<(), DbError> {
    let ((kind, _), payout, at) = (order.kind.names(), &order.payout, now());
    let params: [Param<'_>; 3] = [
        (&order.operation, Type::TEXT),
        (&reference, Type::TEXT),
        (&at, Type::TEXT),
    ];
    db.execute(sql::SUCCEEDED, &params).await?;
    let params: [Param<'_>; 8] = [
        (&order.operation, Type::TEXT),
        (&PROVIDER, Type::TEXT),
        (&kind, Type::TEXT),
        (&payout.account, Type::TEXT),
        (&payout.id, Type::TEXT),
        (&reference, Type::TEXT),
        (&order.key, Type::TEXT),
        (&at, Type::TEXT),
    ];
    db.execute(sql::KEY, &params).await?;
    Ok(())
}

/// `recordSettlementProviderOperationFailed`, unless Stripe is known to have made it.
pub async fn undone(db: &mut Session, order: &Order, why: &str) -> Result<(), DbError> {
    let at = now();
    let params: [Param<'_>; 3] = [
        (&order.operation, Type::TEXT),
        (&why, Type::TEXT),
        (&at, Type::TEXT),
    ];
    db.execute(sql::FAILED, &params).await?;
    Ok(())
}

/// The month that counts a payout, as its stream has it.
pub struct Counted {
    pub stream: String,
    pub version: i64,
    pub month: Month,
    /// Its payouts that did not fail, where the stream does not say them yet.
    pub baseline: Vec<String>,
}

impl Counted {
    pub async fn read(db: &mut Session, account: &str, at: &str) -> Result<Self, Trouble> {
        let stream = month_stream(account, at)?;
        let counted = history(db, &stream).await?;
        let month = Month::read(&counted)?;
        let mut baseline = Vec::new();
        if !month.initialized {
            let [first, next] = month_window(at)?;
            let params: [Param<'_>; 3] = [
                (&account, Type::TEXT),
                (&first, Type::TEXT),
                (&next, Type::TEXT),
            ];
            for row in &db.query(sql::BASELINE, &params).await? {
                baseline.push(column(row, 0)?);
            }
        }
        Ok(Self {
            stream,
            version: counted.len() as i64,
            month,
            baseline,
        })
    }
}
