//! How an operator previews, asks for, approves, rejects and takes back a wallet adjustment:
//! `wallet-adjustment-runtime.ts`, `wallet-adjustment-request-commit.ts` and `wallet-adjustment-preview.ts`, with
//! `planAdjustmentEntry` of `wallets/api/runtime.ts`.
//!
//! Every id is made from what is asked for, so a request that is sent again is the one there is. What one
//! approval does is stored together or not at all.

use crate::{
    NAME, Stop,
    adjustment::{self, Adjustment, Approval, Moved, Request},
    asking::{Asked, Money, digest},
    conflict, memberships, milliseconds, not_found,
    rules::{self, Activity, Controls, Limits, PAST_ALL_MONEY},
    signals::Signal,
    wallet,
};
use chase_sets_api_mounts::{Acting, Answer, Call, Commits, Failed, money};
use chase_sets_event_store::{
    Append, Context, DbError, Expected, NewEvent, Param, Pool, StoreError, Stored, Type,
    append_all, column, now, read_stream,
};
use chase_sets_policy_documents::is_of_a_value;
use chase_sets_projection_runner::{event_store::PAYLOAD_LIMIT, js, time};
use chase_sets_settlement_fulfillment_source_runner::wallet::{
    Event, Posting, Prepaid, Wallet, stream as wallet_stream,
};
use http::StatusCode;
use serde_json::{Value, json};

/// `MAX_CONCURRENCY_RETRIES`
const TRIES: usize = 5;
/// More events than one stream of an adjustment will ever have.
const MOST_EVENTS: usize = 10_000;
const HOUR: i64 = 60 * 60 * 1_000;

const NEVER_FIRST: &str =
    "Wallet Adjustment command could not be serialized after repeated concurrent writes.";
/// What an operator is told who has to sign in again.
pub const STEP_UP: &str =
    "Confirm it is you before posting, approving, or reversing this Wallet Adjustment.";
const TOO_LOW: &str = "Available balance is too low for this ledger entry.";

const ACCOUNT: &str =
    "SELECT target_account_id FROM settlement_wallet_adjustment_pages WHERE adjustment_id = $1";

const ISOLATION: &str = "SET TRANSACTION ISOLATION LEVEL READ COMMITTED";

/// `LOCK_SQL`
pub const LOCK: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";

/// `ACTIVITY_SQL`: what an account and an operator used of their limits since a moment. It is counted from the
/// events, as the pages follow them with a delay.
pub const ACTIVITY: &str = "
  WITH request AS (
    SELECT stream_id,
           payload->>'targetAccountId' = $1 AS on_account,
           payload->>'requestedBy' = $2 AS by_operator,
           (payload->>'amount')::numeric AS amount,
           (payload->>'requestedAt')::timestamptz >= $3::timestamptz AS in_window,
           (payload->>'selfBenefiting')::boolean AS self_benefiting
    FROM event_store_events
    WHERE event_type = 'settlement.wallet-adjustment.requested'
      AND (payload->>'targetAccountId' = $1 OR payload->>'requestedBy' = $2)
  ), counted AS (
    SELECT request.*,
           COALESCE(
             (SELECT bool_or((posted.payload->>'postedAt')::timestamptz >= $3::timestamptz)
              FROM event_store_events posted
              WHERE posted.stream_id = request.stream_id
                AND posted.event_type = 'settlement.wallet-adjustment.posted'),
             NOT self_benefiting AND NOT EXISTS (
               SELECT 1 FROM event_store_events rejected
               WHERE rejected.stream_id = request.stream_id
                 AND rejected.event_type = 'settlement.wallet-adjustment.rejected')
           ) AS uses_amount
    FROM request
  )
  SELECT COALESCE(SUM(amount) FILTER (WHERE on_account AND uses_amount), 0)::text AS account_amount,
         COUNT(*) FILTER (WHERE on_account AND in_window)::integer AS account_count,
         COALESCE(SUM(amount) FILTER (WHERE by_operator AND uses_amount), 0)::text AS operator_amount,
         COUNT(*) FILTER (WHERE by_operator AND in_window)::integer AS operator_count
  FROM counted";

/// What requests of one account, or of one operator, wait for each other at.
pub fn lock(of: &str, id: &str) -> String {
    format!("{NAME}.wallet-adjustment-limits:{of}:{id}")
}

/// `deriveWalletAdjustmentId` and `deriveLedgerEntryId`
fn derived(prefix: &str, of: &str) -> String {
    format!("{prefix}_{}", &digest(of)[..26])
}

fn stream(adjustment: &str) -> String {
    format!("{NAME}.wallet-adjustment-{adjustment}")
}

/// A database refuses a value of the caller's with its own words.
fn of_a_value(error: DbError) -> Stop {
    match error {
        DbError::Refused(code) if code == "22021" => {
            conflict("invalid byte sequence for encoding \"UTF8\": 0x00")
        }
        error => error.into(),
    }
}

fn unread(error: StoreError) -> Stop {
    if is_of_a_value(&error) {
        return conflict("Failed to read stream events from Postgres event store.");
    }
    Stop::Failed(error.into())
}

/// The wallet was read already, and what it is asked for was looked at. No value is in this.
fn undecided<E>(_: E) -> Failed {
    Failed("a wallet could not decide on an adjustment".into())
}

fn halted() -> Stop {
    Stop::Refused(Answer::error(
        StatusCode::SERVICE_UNAVAILABLE,
        "wallet_adjustments_halted",
        "Wallet Adjustments are temporarily halted by the money-operations kill switch.",
    ))
}

fn over_limits(broken: &[(&'static str, String)]) -> Stop {
    let details: Vec<Value> = broken
        .iter()
        .map(|(code, message)| json!({ "code": code, "message": message }))
        .collect();
    let error = json!({
        "code": "wallet_adjustment_limit_exceeded",
        "message": "Wallet Adjustment exceeds a configured limit.",
        "details": details,
    });
    let status = StatusCode::TOO_MANY_REQUESTS;
    Stop::Refused(Answer::new(status, json!({ "error": error })))
}

/// `ledgerDescription`
fn description(reason: &str, explanation: Option<&str>) -> String {
    match explanation {
        None | Some("") => format!("Wallet adjustment: {reason}"),
        Some(explanation) => format!("Wallet adjustment: {reason} -- {explanation}"),
    }
}

/// What a balance is after more money, which has to be money too.
fn moved(available: i64, is_credit: bool, cents: i64) -> Result<i64, Stop> {
    let next = if is_credit {
        available + cents
    } else {
        available - cents
    };
    money::within(next).ok_or_else(|| conflict(PAST_ALL_MONEY))
}

/// What a request for an adjustment says, whoever makes it.
struct New<'a> {
    key: &'a str,
    money: Moved<'a>,
    explanation: Option<&'a str>,
    evidence: &'a [String],
    revision: Option<&'a str>,
    reverses: Option<&'a str>,
}

/// Events for one stream, decided on the version it had.
struct Decided {
    stream: String,
    version: i64,
    events: Vec<NewEvent>,
}

/// The entry an adjustment gives a wallet, before it is stored.
struct Plan {
    /// Without an event where the wallet has the entry.
    decided: Decided,
    /// What can be spent with the entry in it.
    available: i64,
    /// Whether the entry leaves the account owing money.
    overdraws: bool,
}

/// What became of a request that went for its limits.
enum Committed {
    Stored,
    /// Another writer was first.
    Overtaken,
    /// It would break these limits.
    Over(Vec<(&'static str, String)>),
}

/// An operator who adjusts wallets.
pub struct Adjuster {
    db: Pool,
    /// Knows which accounts are theirs.
    identity: Pool,
    /// The account they are signed in to.
    own: String,
    /// Who they are, and the account whose money it is.
    context: Context,
    commits: Commits,
}

impl Adjuster {
    pub fn of(call: &Call, db: Pool, identity: Pool) -> Result<Self, Failed> {
        let caller = call.signed_in()?;
        let context = Context {
            tenant_id: caller.tenant_id.clone(),
            performed_by_user_id: caller.user_id.clone(),
            for_account_id: caller.account_id.clone(),
            trace: call.trace.clone(),
        };
        Ok(Self {
            db,
            identity,
            own: caller.account_id.clone(),
            context,
            commits: call.commits.clone(),
        })
    }

    pub fn user(&self) -> &str {
        &self.context.performed_by_user_id
    }

    fn is_own(&self, account: &str) -> bool {
        self.own == account
    }

    /// Whether the account is their own, which it is without a look where they are signed in to it.
    async fn belongs_to(&self, account: &str) -> Result<bool, Stop> {
        Ok(self.is_own(account) || self.is_member(account).await?)
    }

    /// `isOwnAccount`: whether they belong to the account, whichever one they are signed in to.
    async fn is_member(&self, account: &str) -> Result<bool, Stop> {
        let accounts = memberships::of(&self.identity, self.user(), None).await;
        let accounts = accounts.ok_or_else(|| {
            Stop::Refused(Answer::error(
                StatusCode::SERVICE_UNAVAILABLE,
                memberships::UNREAD_CODE,
                memberships::UNREAD,
            ))
        })?;
        Ok(accounts.iter().any(|own| own == account))
    }

    /// `requireRecentAuthentication`
    pub async fn step_up(&self, acting: Option<&Acting>) -> Result<(), Stop> {
        let controls = Controls::in_force(&self.db).await??;
        let now = milliseconds(&now())?;
        if acting.is_some_and(|acting| acting.signed_in_within(controls.minutes, now)) {
            return Ok(());
        }
        Err(Stop::Refused(Answer::error(
            StatusCode::UNAUTHORIZED,
            "step_up_required",
            STEP_UP,
        )))
    }

    /// `contextForTargetAccount`: what is stored is of the account whose money it is.
    pub fn for_account(mut self, account: String) -> Self {
        self.context.for_account_id = account;
        self
    }

    /// The account of an adjustment that has a page.
    pub async fn account_of(&self, id: &str) -> Result<String, Stop> {
        let mut session = self.db.session().await?;
        let rows = session.query(ACCOUNT, &[(&id, Type::TEXT)]).await;
        let rows = rows.map_err(of_a_value)?;
        let row = rows
            .first()
            .ok_or_else(|| not_found(wallet::NO_ADJUSTMENT))?;
        Ok(column(row, 0)?)
    }

    async fn wallet(&self, account: &str) -> Result<(Wallet, i64), Stop> {
        let mut session = self.db.session().await?;
        wallet::folded(&mut session, account).await.map_err(unread)
    }

    async fn adjustment(&self, id: &str) -> Result<(Adjustment, i64), Stop> {
        let mut session = self.db.session().await?;
        let read = read_stream(&mut session, &stream(id), MOST_EVENTS).await;
        let events = read.map_err(unread)?;
        let mut held = Adjustment::default();
        for event in &events {
            held.apply(&event.kind, &event.payload)?;
        }
        Ok((held, events.len() as i64))
    }

    fn appends<'a>(&'a self, decided: &'a [Decided]) -> Result<Vec<Append<'a>>, Stop> {
        for event in decided.iter().flat_map(|decided| &decided.events) {
            let bytes = js::stringify(&event.payload).len();
            if bytes > PAYLOAD_LIMIT {
                return Err(conflict(&format!(
                    "Event payload is {bytes} bytes, which exceeds the {PAYLOAD_LIMIT} byte limit."
                )));
            }
        }
        let appends = decided.iter().map(|decided| Append {
            stream: &decided.stream,
            expected: Expected::Version(decided.version),
            context: &self.context,
            events: &decided.events,
        });
        Ok(appends.collect())
    }

    /// Whether it was stored: it was not where another writer was first. `failed` is said of a value that no
    /// database takes.
    fn is_stored(
        &self,
        what: &str,
        answer: Result<Vec<Vec<Stored>>, StoreError>,
        failed: &str,
    ) -> Result<bool, Stop> {
        match answer {
            Ok(stored) => {
                for stored in &stored {
                    self.commits.record(NAME, stored);
                }
                Ok(true)
            }
            Err(StoreError::Conflict) => {
                Signal::Conflict.record(None, Some(what));
                Ok(false)
            }
            Err(error) if is_of_a_value(&error) => Err(conflict(failed)),
            Err(error) => Err(Stop::Failed(error.into())),
        }
    }

    /// Stores all of it together, or nothing where another writer was first.
    async fn store(&self, what: &str, decided: &[Decided]) -> Result<bool, Stop> {
        let appends = self.appends(decided)?;
        let mut session = self.db.session().await?;
        let answer = append_all(&mut session, &appends).await;
        let failed = "Failed to append events to Postgres event store.";
        self.is_stored(what, answer, failed)
    }

    /// `runCommand`: decides on an adjustment as it is now, and again when another writer was first.
    async fn decide(
        &self,
        id: &str,
        what: &str,
        decide: impl Fn(&Adjustment) -> Result<Option<NewEvent>, Stop> + Send,
    ) -> Result<Adjustment, Stop> {
        for _ in 0..TRIES {
            let (mut held, version) = self.adjustment(id).await?;
            let Some(event) = decide(&held)? else {
                return Ok(held);
            };
            held.apply(event.kind, &event.payload)?;
            let decided = Decided {
                stream: stream(id),
                version,
                events: vec![event],
            };
            if self.store(what, &[decided]).await? {
                return Ok(held);
            }
        }
        Err(conflict(NEVER_FIRST))
    }

    async fn limits(&self) -> Result<Limits, Stop> {
        let limits = Limits::in_force(&self.db).await?;
        limits.map_err(rules::while_deciding)
    }

    async fn controls(&self) -> Result<Controls, Stop> {
        let controls = Controls::in_force(&self.db).await?;
        controls.map_err(rules::while_deciding)
    }

    /// `POST /wallet-adjustments/preview`
    pub async fn preview(&self, asked: &Money<'_>) -> Result<Value, Stop> {
        let (wallet, _) = self.wallet(asked.account).await?;
        let controls = self.controls().await?;
        let before = wallet.available();
        let after = moved(before, asked.is_credit, asked.cents)?;
        let overdraws = !asked.is_credit && after < 0;
        let is_high = controls.is_high(asked.is_credit, asked.cents);
        let reasons = adjustment::elevation(is_high, overdraws, false);
        let is_own = self.is_own(asked.account);
        Ok(json!({
            "target_account_id": wallet.account().unwrap_or_default(),
            "direction": adjustment::direction(asked.is_credit),
            "amount": money::amount(asked.cents),
            "currency_code": "usd",
            "reason_code": asked.reason,
            "balance_revision": wallet.revision(),
            "available_balance_before": money::amount(before),
            "available_balance_after": money::amount(after),
            "pending_balance_amount": money::amount(wallet.pending()),
            "cash_equivalent": true,
            "spendable": asked.is_credit,
            "payoutable": asked.is_credit,
            "negative_balance_status": wallet.status().name(),
            "creates_or_increases_negative_balance": overdraws,
            "high_value": is_high,
            "self_benefiting": is_own,
            "blocked_reason": is_own.then_some("self-benefiting"),
            "requires_second_approval": !reasons.is_empty(),
            "elevation_reasons": reasons,
            "controls": {
                "high_value_credit_threshold_amount": money::amount(controls.credit),
                "high_value_debit_threshold_amount": money::amount(controls.debit),
                "recent_auth_max_age_minutes": controls.minutes(),
            },
        }))
    }

    /// `POST /wallet-adjustments`
    pub async fn create(&self, asked: &Asked<'_>) -> Result<Value, Stop> {
        let Money {
            account,
            is_credit,
            cents,
            reason,
        } = asked.money;
        let new = New {
            key: &asked.key,
            money: Moved {
                account,
                is_credit,
                cents,
                reason,
            },
            explanation: asked.explanation,
            evidence: &asked.evidence,
            revision: asked.revision,
            reverses: None,
        };
        self.request(&new).await?.told()
    }

    /// `requireNotHalted`
    async fn not_halted(&self, action: &str, account: &str) -> Result<Limits, Stop> {
        let limits = self.limits().await?;
        if limits.is_halted {
            Signal::Halted.record(Some(account), Some(action));
            return Err(halted());
        }
        Ok(limits)
    }

    /// `createWalletAdjustmentRequestCommit`: counts what was used of the limits and stores the request, if it
    /// breaks none, while no other request of the same account or operator is counted.
    async fn commit(
        &self,
        limits: &Limits,
        money: Moved<'_>,
        decided: Decided,
    ) -> Result<Committed, Stop> {
        let since = milliseconds(&now())? - limits.hours * HOUR;
        let since = time::iso(since).ok_or(DbError::Column)?;
        let (account, user) = (money.account, self.user());
        let mut session = self.db.session().await?;
        session.begin().await?;
        // The count must see what a request that held the locks before this one stored.
        session.batch(ISOLATION).await?;
        // Always the account first, so that no two requests wait for each other.
        for lock in [lock("account", account), lock("operator", user)] {
            let locked = session.query(LOCK, &[(&lock, Type::TEXT)]).await;
            locked.map_err(of_a_value)?;
        }
        let params: [Param<'_>; 3] = [
            (&account, Type::TEXT),
            (&user, Type::TEXT),
            (&since, Type::TEXT),
        ];
        let rows = session.query(ACTIVITY, &params).await;
        let rows = rows.map_err(of_a_value)?;
        let row = rows.first().ok_or(DbError::Column)?;
        let used = |at: usize| -> Result<Activity, Failed> {
            let (cents, times): (&str, i32) = (column(row, at)?, column(row, at + 1)?);
            Ok(Activity {
                cents: money::stored(cents)?,
                times: times.into(),
            })
        };
        let broken = limits.broken(money.cents, used(0)?, used(2)?)?;
        if !broken.is_empty() {
            session.rollback().await?;
            return Ok(Committed::Over(broken));
        }
        let decided = [decided];
        let answer = match append_all(&mut session, &self.appends(&decided)?).await {
            Ok(stored) => match session.commit().await {
                Ok(()) => Ok(stored),
                Err(error) => Err(error.into()),
            },
            Err(error) => Err(error),
        };
        let failed = "Failed to append events in a caller-owned Postgres transaction.";
        let is_stored = self.is_stored("RequestWalletAdjustment", answer, failed)?;
        Ok(if is_stored {
            Committed::Stored
        } else {
            Committed::Overtaken
        })
    }

    /// `request`: what was asked for already is told again, whatever has happened to the limits and the balance.
    async fn request(&self, new: &New<'_>) -> Result<Adjustment, Stop> {
        let money = new.money;
        let account = Some(money.account);
        let id = derived("wad", &format!("{}:{}", money.account, new.key));
        let request = Request {
            id: &id,
            account: money.account,
            is_credit: money.is_credit,
            cents: money.cents,
            reason: money.reason,
            explanation: new.explanation,
            evidence: new.evidence,
            by: self.user(),
            reverses: new.reverses,
        };
        for _ in 0..TRIES {
            let (mut held, version) = self.adjustment(&id).await?;
            if held.status().is_some() {
                Signal::Repeated.record(account, Some(money.reason));
                return Ok(held);
            }
            let limits = self.not_halted("request", money.account).await?;
            if self.belongs_to(money.account).await? {
                return Err(adjustment::coded(
                    "self_benefiting_blocked",
                    "You can't request a Wallet Adjustment on your own account.",
                ));
            }
            if let Some(previewed) = new.revision {
                let (wallet, _) = self.wallet(money.account).await?;
                if wallet.revision() != previewed {
                    return Err(adjustment::coded(
                        "stale_balance_revision",
                        "Wallet balance changed since preview; re-preview before confirming this adjustment.",
                    ));
                }
            }
            let event = request.event(&now())?;
            held.apply(event.kind, &event.payload)?;
            let decided = Decided {
                stream: stream(&id),
                version,
                events: vec![event],
            };
            match self.commit(&limits, money, decided).await? {
                Committed::Stored => {
                    Signal::Requested.record(account, Some(money.reason));
                    return Ok(held);
                }
                Committed::Overtaken => {}
                // The same request sent twice at once: the first one was stored, and used up the limit.
                Committed::Over(broken) => {
                    if self.adjustment(&id).await?.0.status().is_none() {
                        let first = broken.first().map(|(code, _)| *code);
                        Signal::OverLimit.record(account, first);
                        return Err(over_limits(&broken));
                    }
                }
            }
        }
        Err(conflict(NEVER_FIRST))
    }

    /// `POST /wallet-adjustments/:adjustmentId/approve`: the approval of whoever is signed in. The last one that
    /// is needed is stored with the entry it gives the wallet, with the posting, and with the end of the
    /// adjustment it reverses.
    pub async fn approve(&self, id: &str) -> Result<Value, Stop> {
        for _ in 0..TRIES {
            if let Some(held) = self.try_to_approve(id).await? {
                return held.told();
            }
        }
        Err(conflict(NEVER_FIRST))
    }

    /// None where another writer was first.
    async fn try_to_approve(&self, id: &str) -> Result<Option<Adjustment>, Stop> {
        const WHAT: &str = "ApproveWalletAdjustment";
        let (held, version) = self.adjustment(id).await?;
        let Some(status) = held.status() else {
            return Err(conflict(adjustment::MISSING));
        };
        let money = held.moved()?;
        let account = Some(money.account);
        if matches!(status, "posted" | "reversed") {
            Signal::Repeated.record(account, None);
            return Ok(Some(held.clone()));
        }
        // One that was approved and not posted may be finished at any time, by whoever may approve it.
        let is_new = status != "approved";
        if is_new {
            self.not_halted("approve", money.account).await?;
        }
        let is_own = self.belongs_to(money.account).await?;
        if !is_new {
            held.may_approve(self.user(), is_own)?;
        }

        let (entry, at) = (derived("led", &format!("{id}:ledger")), now());
        let written = Value::from(at.as_str());
        let posting = Posting {
            account: money.account.to_owned(),
            entry: entry.clone(),
            kind: "adjustment",
            credit: money.is_credit,
            cents: money.cents,
            pending: false,
            order: None,
            payment: None,
            description: description(money.reason, held.text("explanation")),
            overdraw: is_new || held.overdraws(),
            prepaid: Prepaid::Untouched,
            at: Some(&written),
        };
        // The approval is decided on the version of the wallet that the entry is stored on.
        let plan = self.plan(&posting).await?;
        let mut approved = held.clone();
        let mut decided = Decided {
            stream: stream(id),
            version,
            events: Vec::new(),
        };
        if is_new {
            let approval = Approval {
                by: self.user(),
                is_own,
                controls: &self.controls().await?,
                overdraws: plan.overdraws,
            };
            let Some(event) = held.approve(&approval, &at)? else {
                Signal::Repeated.record(account, None);
                return Ok(Some(approved));
            };
            approved.apply(event.kind, &event.payload)?;
            decided.events.push(event);
            // One more person has to approve it, so nothing but this is stored.
            if approved.status() != Some("approved") {
                if !self.store(WHAT, &[decided]).await? {
                    return Ok(None);
                }
                Signal::FirstApproved.record(account, None);
                return Ok(Some(approved));
            }
        }

        let before = moved(plan.available, !money.is_credit, money.cents)?;
        if let Some(event) = approved.post(&entry, [before, plan.available], &at)? {
            approved.apply(event.kind, &event.payload)?;
            decided.events.push(event);
        }
        // The one it reverses comes last: its notice reads this posting from the page.
        let mut appends = vec![plan.decided, decided];
        let reversed = self.end_of_the_reversed(&approved, &at).await?;
        let is_reversal = reversed.is_some();
        appends.extend(reversed);
        if !self.store(WHAT, &appends).await? {
            return Ok(None);
        }
        if is_new {
            Signal::Approved.record(account, None);
            if approved.overdraws() {
                Signal::Overdrawn.record(account, None);
            }
        }
        Signal::Posted.record(account, None);
        if is_reversal {
            Signal::Reversed.record(account, None);
        }
        Ok(Some(approved))
    }

    /// `planAdjustmentEntry`: what the wallet is given, on the version it was read at. One that nobody opened is
    /// opened with it.
    async fn plan(&self, posting: &Posting<'_>) -> Result<Plan, Stop> {
        let (mut wallet, version) = self.wallet(&posting.account).await?;
        let mut decided = Decided {
            stream: wallet_stream(&posting.account),
            version,
            events: Vec::new(),
        };
        let mut overdraws = false;
        if !wallet.has(&posting.entry) {
            let opening = wallet.open(&posting.account, posting.at);
            let opening = opening.map_err(undecided)?;
            wallet.record(&opening).map_err(undecided)?;
            let available = wallet.available();
            overdraws = !posting.credit && available < posting.cents;
            if overdraws && !posting.overdraw {
                return Err(conflict(TOO_LOW));
            }
            moved(available, posting.credit, posting.cents)?;
            let posted = wallet.post(posting).map_err(undecided)?;
            wallet.record(&posted).map_err(undecided)?;
            decided.events = events(&opening);
            decided.events.extend(events(&posted));
        }
        Ok(Plan {
            decided,
            available: wallet.available(),
            overdraws,
        })
    }

    /// `planReversedOriginal`: what is stored of the adjustment that this one reverses, if it reverses one that
    /// does not say so yet.
    async fn end_of_the_reversed(
        &self,
        reversal: &Adjustment,
        at: &str,
    ) -> Result<Option<Decided>, Stop> {
        let Some(original) = reversal.text("reversal_of_adjustment_id") else {
            return Ok(None);
        };
        let (held, version) = self.adjustment(original).await?;
        let by = held.text("reversed_by_adjustment_id");
        if by.is_some() && by != reversal.text("adjustment_id") {
            return Err(conflict(
                "This Wallet Adjustment has already been reversed.",
            ));
        }
        let event = held.reverse(reversal, at)?;
        Ok(event.map(|event| Decided {
            stream: stream(original),
            version,
            events: vec![event],
        }))
    }

    /// `POST /wallet-adjustments/:adjustmentId/reject`, which nothing halts.
    pub async fn reject(&self, id: &str, reason: Option<&str>) -> Result<Value, Stop> {
        let (held, _) = self.adjustment(id).await?;
        // Whoever asked for it has an answer of their own.
        let is_open = held.status() == Some("requested");
        if is_open && held.text("requested_by") != Some(self.user()) {
            let account = held.text("target_account_id").unwrap_or_default();
            if self.is_member(account).await? {
                return Err(adjustment::coded(
                    "approver_account_blocked",
                    "You can't reject a Wallet Adjustment on your own account.",
                ));
            }
        }
        let at = now();
        let decide = |held: &Adjustment| held.reject(self.user(), reason, &at);
        let held = self.decide(id, "RejectWalletAdjustment", decide).await?;
        Signal::Rejected.record(held.text("target_account_id"), None);
        held.told()
    }

    /// `POST /wallet-adjustments/:adjustmentId/reverse`: asks for the opposite of a posted adjustment, which
    /// others approve like any. Asked for again it is the one that waits for them.
    pub async fn reverse(&self, id: &str, explanation: Option<&str>) -> Result<Value, Stop> {
        let (original, _) = self.adjustment(id).await?;
        match original.status() {
            Some("posted") => {}
            Some("reversed") => {
                let reversal = original.text("reversed_by_adjustment_id");
                let (reversal, _) = self.adjustment(reversal.unwrap_or_default()).await?;
                Signal::Repeated.record(original.text("target_account_id"), None);
                return both(original, reversal);
            }
            _ => return Err(conflict(adjustment::NOT_POSTED)),
        }
        let money = original.moved()?;
        if self.belongs_to(money.account).await? {
            return Err(adjustment::coded(
                "self_benefiting_blocked",
                "You can't ask to reverse a Wallet Adjustment on your own account.",
            ));
        }
        // One that was rejected stays so, and asking again after it makes the next.
        let mut key = format!("{id}:reversal");
        for ask in 2_u64.. {
            let reversal = derived("wad", &format!("{}:{key}", money.account));
            let (existing, _) = self.adjustment(&reversal).await?;
            match existing.status() {
                Some("rejected") => key = format!("{id}:reversal:{ask}"),
                // It was posted, and the one it reverses does not say so yet.
                Some("posted") => {
                    let at = now();
                    let decide = |held: &Adjustment| held.reverse(&existing, &at);
                    let reversed = self.decide(id, "ReverseWalletAdjustment", decide).await?;
                    Signal::Reversed.record(Some(money.account), None);
                    return both(reversed, existing);
                }
                _ => break,
            }
        }
        let usual = format!("Reversal of {id}");
        let new = New {
            key: &key,
            money: Moved {
                is_credit: !money.is_credit,
                ..money
            },
            explanation: Some(explanation.unwrap_or(&usual)),
            evidence: &[],
            revision: None,
            reverses: Some(id),
        };
        let reversal = self.request(&new).await?;
        both(original, reversal)
    }
}

/// An adjustment and the one that reverses it.
fn both(original: Adjustment, reversal: Adjustment) -> Result<Value, Stop> {
    Ok(json!({ "original": original.told()?, "reversal": reversal.told()? }))
}

fn events(decided: &[Event]) -> Vec<NewEvent> {
    let events = decided.iter().map(|(kind, payload)| NewEvent {
        kind,
        payload: payload.clone(),
        metadata: Value::Null,
    });
    events.collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The ids are Node's of the same texts.
    #[test]
    fn an_id_is_made_from_what_is_asked_for() {
        assert_eq!(
            derived("wad", "acc_1:usr_1:request:1"),
            "wad_a3a94f1ff1a846768041e89b7d"
        );
        assert_eq!(
            derived("led", "wad_1:ledger"),
            "led_f40a97237e51f6ca3a095d0031"
        );
        assert_eq!(stream("wad_1"), "settlement.wallet-adjustment-wad_1");
    }

    #[test]
    fn an_entry_says_why_it_was_made() {
        assert_eq!(
            description("fee-correction", None),
            "Wallet adjustment: fee-correction"
        );
        assert_eq!(
            description("fee-correction", Some("Twice.")),
            "Wallet adjustment: fee-correction -- Twice."
        );
    }

    #[test]
    fn a_balance_stays_money() {
        assert_eq!(moved(5, true, 7).ok(), Some(12));
        assert_eq!(moved(5, false, 7).ok(), Some(-2));
        let most = 999_999_999_999;
        for (available, is_credit) in [(most, true), (-most, false)] {
            let Err(Stop::Refused(refused)) = moved(available, is_credit, 1) else {
                panic!("money past all there is");
            };
            assert_eq!(refused.body["error"]["message"], PAST_ALL_MONEY);
        }
    }

    #[test]
    fn every_broken_limit_is_told() {
        let Stop::Refused(refused) = over_limits(&[("a", "A.".into()), ("b", "B.".into())]) else {
            panic!("it was not refused");
        };
        assert_eq!(refused.status, StatusCode::TOO_MANY_REQUESTS);
        let details = &refused.body["error"]["details"];
        assert_eq!(details[1], json!({ "code": "b", "message": "B." }));
        let Stop::Refused(refused) = halted() else {
            panic!("it was not refused");
        };
        assert_eq!(refused.status, StatusCode::SERVICE_UNAVAILABLE);
    }
}
