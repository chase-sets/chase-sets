use crate::{LIMIT, clearance, expire, mature};
pub use chase_sets_projection_runner::postgres::{
    Endpoint, Error,
    job::{JobPass, Schedule},
    sweeps::Done,
};
use chase_sets_projection_runner::{
    Fact,
    postgres::{
        Handler,
        append::now,
        job::Write,
        steps::{Completion, Fault, Steps, Tally, run_steps_fenced},
        sweeps::Failed,
    },
    time::{self, Parsed},
};
use chase_sets_settlement_clearance_window::POLICY_KEY;
use chase_sets_settlement_fulfillment_source_runner::{
    Stop,
    postgres::stopped,
    wallet::{self, Event},
};
use serde_json::Value;
use std::num::NonZeroU32;
use std::sync::atomic::AtomicU32;
use std::time::Duration;

pub(crate) mod holds;
pub use holds::FURTHER;
pub(crate) mod linkage;
pub use linkage::{AccountLinkage, run_account_linkage};

/// `listExpiredActiveSpendHolds`.
pub(crate) const EXPIRED: &str = "SELECT
       hold_id,
       account_id,
       payment_id,
       amount::text AS amount,
       currency_code,
       placed_at,
       expires_at
     FROM settlement_wallet_spend_holds hold
     WHERE hold.status = 'active'
       AND hold.expires_at IS NOT NULL
       AND hold.expires_at <= $1::text::timestamptz
       AND (
         hold.expires_at <= $3::text::timestamptz
         OR NOT EXISTS (
           SELECT 1
           FROM settlement_payment_sources payment
           WHERE payment.payment_id = hold.payment_id
             AND payment.status = 'pending-confirmation'
         )
       )
     ORDER BY hold.expires_at ASC, hold.hold_id ASC
     LIMIT $2";

/// `WAITING_PAYMENT_HOLD_EXTENSION_MS`: how long past its time limit a hold is
/// kept while its payment waits for confirmation.
pub(crate) const WAITING_PAYMENT_MS: i64 = 14 * 24 * 60 * 60 * 1000;

/// `listPendingCreditEntriesMaturedBy` without a claim owner.
pub(crate) const MATURED: &str = "SELECT
       ledger_entry_id,
       account_id,
       kind,
       direction,
       amount::text AS amount,
       currency_code,
       funds_status,
       order_id,
       payment_id,
       payout_id,
       description,
       posted_at,
       available_at,
       updated_at
     FROM settlement_ledger_entry_pages
     WHERE ledger_entry_id IN (
       SELECT ledger_entry_id
       FROM settlement_ledger_entry_pages
       WHERE direction = 'credit'
       AND funds_status = 'pending'
       AND kind IN ('sale', 'rebate')
       AND posted_at <= ($1::text::timestamptz - ($2::text || ' days')::interval)
       AND EXISTS (
         SELECT 1
         FROM settlement_order_fulfillment_sources fulfillment
         WHERE fulfillment.order_id = settlement_ledger_entry_pages.order_id
           AND fulfillment.seller_account_id = settlement_ledger_entry_pages.account_id
           AND fulfillment.status = 'delivered'
           AND fulfillment.delivered_at IS NOT NULL
           AND fulfillment.delivered_at <= (
             $1::text::timestamptz - CASE
               WHEN COALESCE((
                 SELECT risk.payout_review_hold OR COALESCE((
                   SELECT current_version FROM event_store_streams
                   WHERE stream_id = 'settlement.payout-review-hold-' || settlement_ledger_entry_pages.account_id
                 ), 0) > risk.payout_review_hold_stream_version
                 FROM settlement_account_risk_sources risk
                 WHERE risk.account_id = settlement_ledger_entry_pages.account_id
               ), FALSE)
                 OR NOT COALESCE((
                   SELECT risk.trusted_seller
                   FROM settlement_account_risk_sources risk
                   WHERE risk.account_id = settlement_ledger_entry_pages.account_id
                 ), FALSE)
                 OR COALESCE((
                   SELECT risk.review_count
                   FROM settlement_account_risk_sources risk
                   WHERE risk.account_id = settlement_ledger_entry_pages.account_id
                 ), 0) = 0
                 OR COALESCE((
                   SELECT risk.shared_instrument_cluster_count
                   FROM settlement_account_risk_sources risk
                   WHERE risk.account_id = settlement_ledger_entry_pages.account_id
                 ), 0) > 0
                 OR COALESCE((
                   SELECT risk.shared_address_cluster_count
                   FROM settlement_account_risk_sources risk
                   WHERE risk.account_id = settlement_ledger_entry_pages.account_id
                 ), 0) > 0
                 OR NOT EXISTS (
                   SELECT 1
                   FROM settlement_order_trust_signal_sources trust_source
                   WHERE trust_source.order_id = settlement_ledger_entry_pages.order_id
                     AND trust_source.seller_account_id = settlement_ledger_entry_pages.account_id
                     AND trust_source.trust_signal_eligible = TRUE
                 )
                 OR EXISTS (
                   SELECT 1
                   FROM settlement_ledger_entry_pages order_sale
                   WHERE order_sale.order_id = settlement_ledger_entry_pages.order_id
                     AND order_sale.account_id = settlement_ledger_entry_pages.account_id
                     AND order_sale.direction = 'credit'
                     AND order_sale.kind = 'sale'
                     AND order_sale.amount >= $4::text::numeric
                 )
               THEN ($3::text || ' days')::interval
               ELSE ($2::text || ' days')::interval
             END
           )
       )
       AND NOT EXISTS (
         SELECT 1
         FROM settlement_support_holds support_hold
         WHERE support_hold.order_id = settlement_ledger_entry_pages.order_id
           AND support_hold.seller_account_id = settlement_ledger_entry_pages.account_id
           AND support_hold.active = TRUE
           AND NOT EXISTS (
             SELECT 1
             FROM settlement_support_hold_releases hold_release
             WHERE hold_release.support_request_id = support_hold.support_request_id
           )
           AND NOT EXISTS (
             SELECT 1
             FROM settlement_support_hold_operator_releases operator_release
             WHERE operator_release.support_request_id = support_hold.support_request_id
               AND operator_release.hold_stream_version = support_hold.last_stream_version
           )
       )
       UNION
       SELECT ledger_entry_id
       FROM settlement_ledger_entry_pages
       WHERE direction = 'credit'
       AND funds_status = 'pending'
       AND kind IN ('sale', 'rebate')
       AND (account_id, order_id, payment_id, currency_code) IN (
         SELECT entry.account_id, entry.order_id, entry.payment_id, entry.currency_code
         FROM settlement_ledger_entry_pages entry
         WHERE entry.order_id IN (
           SELECT refund.order_id
           FROM settlement_ledger_entry_pages refund
           WHERE refund.direction = 'debit' AND refund.kind = 'refund'
         )
         GROUP BY entry.account_id, entry.order_id, entry.payment_id, entry.currency_code
         HAVING SUM(entry.amount) FILTER (WHERE entry.direction = 'debit' AND entry.kind = 'refund')
           >= SUM(entry.amount) FILTER (WHERE entry.direction = 'credit' AND entry.kind IN ('sale', 'rebate'))
       )
     )
     ORDER BY posted_at ASC, ledger_entry_id ASC
     LIMIT $5";

/// The first of `listActivePolicyDocuments`' candidates whose window covers the
/// sweep's time, each bound cut to the whole milliseconds a JavaScript date
/// holds. An infinite bound is no date, so no window with one covers anything.
pub(crate) const POLICY: &str = "SELECT value FROM platform_policy_documents
     WHERE policy_key = $1
       AND status = 'active'
       AND isfinite(effective_from)
       AND date_trunc('milliseconds', effective_from) <= $2::text::timestamptz
       AND (effective_until IS NULL
         OR isfinite(effective_until) AND $2::text::timestamptz < date_trunc('milliseconds', effective_until))
     ORDER BY effective_from DESC, updated_at DESC, document_id DESC
     LIMIT 1";

const SETTLEMENT: &str = "settlement";
const PASS: Duration = Duration::from_secs(60);

const fn schedule(name: &'static str) -> Schedule {
    Schedule {
        name,
        target: SETTLEMENT,
        statement_seconds: NonZeroU32::new(15).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: PASS,
    }
}

/// One leased pass of `settlement.spend-hold-sweep`. A hold it could not release is named in
/// `failed`, is still due, and does not keep the others from theirs.
pub async fn run_spend_holds(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let work = async |steps: &mut Steps<'_>| {
        let due = steps.on(SETTLEMENT, expired).await?;
        each(steps, &due, expire).await
    };
    let schedule = &SpendHolds::SCHEDULE;
    run_steps_fenced(schedule, interval_ms, target, control, owner, work).await
}

/// The passes in a row, of this process, that `holds::reasons` kept from releasing.
static HELD: AtomicU32 = AtomicU32::new(0);

/// One leased pass of `settlement.seller-funds-release`. The host must have
/// named the contexts in `FURTHER`.
///
/// One that has to wait for the support hold projection releases nothing. Its
/// `due` counts the reasons, and from the third such pass in a row it names them
/// as failed items. An entry it could not release is named there from the first, as
/// `run_spend_holds` does.
pub async fn run_seller_funds(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let work = async |steps: &mut Steps<'_>| {
        let reasons = async |handler: &mut Handler<'_>| holds::reasons(handler).await;
        let reasons = steps.on(SETTLEMENT, reasons).await?;
        let failed = holds::named(&HELD, &reasons);
        if !reasons.is_empty() {
            let due = reasons.len() as u64;
            let (ran, acted) = (0, 0);
            return Ok(Done {
                failed,
                ..JobPass::Ran { due, ran, acted }.into()
            });
        }
        let due = steps.on(SETTLEMENT, matured).await?;
        each(steps, &due, mature).await
    };
    let schedule = &SellerFunds::SCHEDULE;
    run_steps_fenced(schedule, interval_ms, target, control, owner, work).await
}

/// A hold or a ledger entry that is due, and the wallet it is in.
pub struct Due {
    id: String,
    account: String,
    /// The one time the sweep runs at.
    now: Value,
}

impl Due {
    fn of(id: Option<String>, account: Option<String>, now: &str) -> Result<Self, Error> {
        Ok(Self {
            id: id.ok_or(Error::State)?,
            account: account.ok_or(Error::State)?,
            now: now.into(),
        })
    }
}

/// Public so the host's registry reads its schedule.
pub struct SpendHolds;
impl SpendHolds {
    pub const SCHEDULE: Schedule = schedule("settlement.spend-hold-sweep");
}

/// Public so the host's registry reads its schedule.
pub struct SellerFunds;
impl SellerFunds {
    pub const SCHEDULE: Schedule = schedule("settlement.seller-funds-release");
}

async fn expired(handler: &mut Handler<'_>) -> Result<Vec<Due>, Error> {
    let now = now()?;
    let Parsed::Ms(ms) = time::parse(&now) else {
        return Err(Error::State);
    };
    let waited = time::iso(ms - WAITING_PAYMENT_MS).ok_or(Error::State)?;
    let statement = handler.prepare(EXPIRED).await?;
    let rows = handler.query(&statement, &[&now, &LIMIT, &waited]).await?;
    let due = rows.iter();
    due.map(|row| Due::of(row.try_get(0).ok(), row.try_get(1).ok(), &now))
        .collect()
}

async fn matured(handler: &mut Handler<'_>) -> Result<Vec<Due>, Error> {
    let now = now()?;
    let statement = handler.prepare(POLICY).await?;
    let documents = handler.query(&statement, &[&POLICY_KEY, &now]).await?;
    let document = documents.first().map(|row| row.try_get::<_, Value>(0));
    let document = document.transpose().map_err(|_| Error::State)?;
    let policy = clearance(document).map_err(stopped)?;
    let base = policy.base_clearance_days.to_string();
    let extended = policy.extended_clearance_days.to_string();
    let threshold = policy.high_value_threshold_amount;
    let statement = handler.prepare(MATURED).await?;
    let rows = handler
        .query(&statement, &[&now, &base, &extended, &threshold, &LIMIT])
        .await?;
    let due = rows.iter();
    due.map(|row| Due::of(row.try_get(0).ok(), row.try_get(1).ok(), &now))
        .collect()
}

/// Settles each in a transaction of its own until half the pass's time is used. One that fails
/// leaves nothing of itself behind and the pass goes on; it is then not recorded as completed, as
/// the incumbent's is not.
async fn each(steps: &mut Steps<'_>, due: &[Due], decide: Decide) -> Result<Done, Error> {
    let mut tally = Tally::of(due.len());
    for due in due {
        if steps.elapsed() >= PASS / 2 {
            break;
        }
        let changed = async |handler: &mut Handler<'_>| change(handler, due, decide).await;
        let changed = steps.on(SETTLEMENT, changed).await.map_err(Fault::from);
        if changed.is_err() {
            steps.complete_as(Completion::Skip);
        }
        tally.count(&due.id, changed)?;
    }
    Ok(tally.into())
}

/// A wallet command over its whole stream, of a hold or an entry, at a time.
type Decide = fn(&[Fact], &str, &Value) -> Result<Vec<Event>, Stop>;

/// Decides one command over the wallet's stream and appends what it decides.
async fn change(handler: &mut Handler<'_>, due: &Due, decide: Decide) -> Result<bool, Error> {
    let stream = wallet::stream(&due.account);
    let history = handler.target_stream(&stream).await?;
    let events = decide(&history, &due.id, &due.now).map_err(stopped)?;
    let length = history.len();
    let write = Write {
        stream,
        length,
        events,
    };
    handler.append_as_system(vec![write]).await
}
