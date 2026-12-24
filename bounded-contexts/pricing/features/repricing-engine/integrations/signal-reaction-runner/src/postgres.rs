use crate::policy::{self, Candidate, Outcome};
use crate::{
    ASK_ORDER, ASKS, About, FREEZE_PREDICATE, JOB_CHANNEL, JOB_KIND, PRICE_ORDER, PRICES, Product,
    Signal, Stop, Trigger, context, notification, queued, signal, snapshot,
};
pub use chase_sets_projection_runner::postgres::job::JobPass;
pub use chase_sets_projection_runner::postgres::{
    BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Error, GroupApplied, GroupRecovered,
    GroupRecovery, MemberPass, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay, js,
    postgres::{self, Handler, Projection, Terminals, row::iso_millis},
    recovery::Reset,
};
use chrono::{DateTime, Datelike, Utc};
use serde_json::Value;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio_postgres::{Row, types::FromSql};

pub(crate) mod drift_sweep;
pub use drift_sweep::{DriftSweep, run_drift_sweep};

/// `getRepricingProductForListing`.
pub(crate) const PRODUCT: &str = "SELECT catalog_catalog_item_id, product_id
     FROM pricing_market_listing_inputs
     WHERE listing_id = $1";
/// The members of `readProductRoundState` a reservation reads.
const ROUND: &str = "SELECT next_eligible_at, frozen_until, updated_at
     FROM pricing_repricing_product_round_cooldowns
     WHERE catalog_catalog_item_id = $1 AND product_id = $2";
/// `ensureProductRoundState`'s insert.
pub(crate) const FIRST_ROUND: &str = "INSERT INTO pricing_repricing_product_round_cooldowns (
       catalog_catalog_item_id, product_id, next_eligible_at, last_trigger_event_id, updated_at
     ) VALUES ($1, $2, $3, '', $3)
     ON CONFLICT (catalog_catalog_item_id, product_id) DO NOTHING";
/// `reserveProductRoundCooldown`'s update.
pub(crate) const RESERVE: &str = "UPDATE pricing_repricing_product_round_cooldowns
       SET next_eligible_at = $3::timestamptz + ($4 * interval '1 minute'),
           last_trigger_event_id = $5,
           updated_at = GREATEST(clock_timestamp(), updated_at + interval '1 microsecond')
       WHERE catalog_catalog_item_id = $1 AND product_id = $2 AND updated_at = $6::timestamptz";
/// The durable job store's enqueue. A job of this fact that is stored already
/// is kept: the incumbent's insert fails on it and the handler goes on.
const JOB: &str = "INSERT INTO pricing_repricing_evaluation_jobs (
           job_id,
           job_kind,
           status,
           payload,
           progress,
           event_context,
           created_at,
           updated_at
         ) VALUES ($1, $2, 'queued', $3::text::jsonb, $4::text::jsonb, $5::text::jsonb, now(), now())
         ON CONFLICT (job_id) DO NOTHING
         RETURNING created_at, updated_at";
/// The job store's `appendEvent`.
const JOB_EVENT: &str = "INSERT INTO pricing_repricing_evaluation_job_events (
         job_id,
         sequence,
         event_name,
         snapshot,
         created_at
       )
       SELECT
         $1,
         coalesce(max(sequence), 0) + 1,
         'status',
         $2::text::jsonb,
         now()
       FROM pricing_repricing_evaluation_job_events
       WHERE job_id = $1
       RETURNING sequence";
const NOTIFY: &str = "SELECT pg_notify($1, $2)";

/// Marketplace, then Pricing under the group lease, each from its own source
/// endpoint. None means contention. The result is returned only once the drain
/// and the lease release are confirmed.
pub async fn run_group_fenced(
    marketplace: Endpoint<'_>,
    pricing: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Option<GroupApplied>, Error> {
    let sources = [marketplace, pricing];
    postgres::run_group_fenced(
        (CompetingAsks, MarketPrices),
        &sources,
        target,
        control,
        owner,
    )
    .await
}

/// One leased step of the group's replay-only reset and replay over both
/// subscriptions (see the shared runner's `recover_group_fenced`).
pub async fn recover_group_fenced(
    marketplace: Endpoint<'_>,
    pricing: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<GroupRecovered>, Error> {
    postgres::recover_group_fenced(
        (CompetingAsks, MarketPrices),
        &[marketplace, pricing],
        target,
        control,
        owner,
        request,
    )
    .await
}

/// An operator's retry of one blocked stream of the member whose checkpoint is
/// `checkpoint` (see the shared runner's `retry_group_fenced`).
pub async fn retry_group_fenced(
    marketplace: Endpoint<'_>,
    pricing: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    checkpoint: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_group_fenced(
        (CompetingAsks, MarketPrices),
        &[marketplace, pricing],
        target,
        control,
        owner,
        checkpoint,
        stream,
    )
    .await
}

/// Public so the host's registry reads that this group is a reaction.
pub struct CompetingAsks;
impl Projection for CompetingAsks {
    const REPLAY: Replay = ASKS;
    const ORDER: u32 = ASK_ORDER;
    // context.json: the group resets by replay alone. A replay dispatches each
    // signal again.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const REACTION: bool = true;
    // Pricing's `pricingPredicateConsumerPool` is Marketplace's, this member's
    // source.
    const TERMINALS: Terminals = Terminals::Source;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        apply(handler, row).await
    }
}

/// Public so the host's registry reads that this group is a reaction.
pub struct MarketPrices;
impl Projection for MarketPrices {
    const REPLAY: Replay = PRICES;
    const ORDER: u32 = PRICE_ORDER;
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const REACTION: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        apply(handler, row).await
    }
}

fn stopped(stop: Stop) -> Error {
    match stop {
        // The incumbent stalls on the first itself, and this port does not
        // decide the other.
        Stop::Data | Stop::Shape => Error::State,
        Stop::Poison => Error::Handler,
    }
}

async fn apply(handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
    let Some(Signal { about, trigger }) = signal(row).map_err(stopped)? else {
        return Ok(());
    };
    let product = match about {
        // `enqueueMarketPriceSignal`: only a freeze holds a moved price back.
        About::Product(product) => {
            let round = round(handler, &product).await?;
            if round.is_some_and(|round| round.frozen(now_ms())) {
                return Ok(());
            }
            product
        }
        // `enqueueCompetingAskSignal`: one evaluation of a product to a cooldown.
        About::Listing(listing) => {
            let lookup = handler.prepare(PRODUCT).await?;
            let rows = handler.query(&lookup, &[&listing]).await?;
            let Some(row) = rows.first() else {
                return Ok(());
            };
            let product = Product {
                item: get(row, 0)?,
                product: get(row, 1)?,
            };
            let minutes = cooldown_minutes(handler).await?;
            if !reserve(handler, &product, &trigger.event_id, minutes).await? {
                return Ok(());
            }
            product
        }
    };
    let audit = handler.source_audit().await?;
    let context = context(
        &audit.tenant_id,
        &audit.performed_by_user_id,
        &audit.for_account_id,
    );
    enqueue(handler, &product, &trigger, &context).await?;
    Ok(())
}

fn get<'a, T: FromSql<'a>>(row: &'a Row, at: usize) -> Result<T, Error> {
    row.try_get(at).map_err(|_| Error::State)
}

/// `Date.now()`: whole milliseconds since the epoch.
fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|since| i64::try_from(since.as_millis()).ok())
        .unwrap_or_default()
}

/// What a reservation reads of a product's round.
struct Round {
    next_eligible: DateTime<Utc>,
    frozen_until: Option<DateTime<Utc>>,
    updated: DateTime<Utc>,
}

impl Round {
    /// `activeProductFreeze`: `Date.parse` keeps whole milliseconds.
    fn frozen(&self, now: i64) -> bool {
        self.frozen_until
            .is_some_and(|until| until.timestamp_millis() > now)
    }

    fn waits(&self, now: i64) -> bool {
        self.frozen(now) || self.next_eligible.timestamp_millis() > now
    }
}

async fn round(handler: &Handler<'_>, of: &Product) -> Result<Option<Round>, Error> {
    let read = handler.prepare(ROUND).await?;
    let rows = handler.query(&read, &[&of.item, &of.product]).await?;
    rows.first()
        .map(|row| {
            Ok(Round {
                next_eligible: get(row, 0)?,
                frozen_until: get(row, 1)?,
                updated: get(row, 2)?,
            })
        })
        .transpose()
}

/// `reserveProductRoundCooldown`: whether this signal takes the product's
/// round. A round another worker moves between the read and the update is read
/// again.
async fn reserve(
    handler: &mut Handler<'_>,
    of: &Product,
    event: &str,
    minutes: f64,
) -> Result<bool, Error> {
    let now = now_ms();
    let at = DateTime::<Utc>::from_timestamp_millis(now).ok_or(Error::State)?;
    let Product { item, product } = of;
    if round(handler, of).await?.is_none() {
        let first = handler.prepare(FIRST_ROUND).await?;
        handler
            .predicate_write(
                FREEZE_PREDICATE,
                &[item, product],
                &first,
                &[item, product, &at],
            )
            .await?;
    }
    loop {
        let round = round(handler, of).await?.ok_or(Error::Handler)?;
        if round.waits(now) {
            return Ok(false);
        }
        let reserve = handler.prepare(RESERVE).await?;
        let moved = handler
            .execute(
                &reserve,
                &[item, product, &at, &minutes, &event, &round.updated],
            )
            .await?;
        if moved == 1 {
            return Ok(true);
        }
    }
}

/// The cooldown of the repricing policy in force now.
async fn cooldown_minutes(handler: &Handler<'_>) -> Result<f64, Error> {
    let active = handler.prepare(policy::ACTIVE_SQL).await?;
    let candidates = handler
        .query(&active, &[&policy::POLICY_KEY])
        .await?
        .iter()
        .map(candidate)
        .collect::<Result<Vec<_>, _>>()?;
    match policy::resolve(&candidates, now_ms()) {
        Outcome::Minutes(minutes) => Ok(minutes),
        Outcome::Throw => Err(Error::Handler),
        Outcome::Unknown => Err(Error::State),
    }
}

/// One active document: its value and `Date.parse` of each window bound as
/// node-postgres parses them, `None` outside the years read plainly.
fn candidate(row: &Row) -> Result<Candidate, Error> {
    let millis = |at: DateTime<Utc>| {
        (100..=9999)
            .contains(&at.year())
            .then(|| at.timestamp_millis())
    };
    let until: Option<DateTime<Utc>> = get(row, 2)?;
    Ok(Candidate {
        value: get(row, 0)?,
        from_ms: millis(get(row, 1)?),
        until_ms: match until {
            None => Some(None),
            Some(until) => millis(until).map(Some),
        },
    })
}

/// The durable job store's `enqueue`: the job, its first event and the
/// notification its readers wait for, all in the caller's transaction. Whether
/// it was not stored already.
async fn enqueue(
    handler: &mut Handler<'_>,
    product: &Product,
    trigger: &Trigger,
    context: &Value,
) -> Result<bool, Error> {
    let job = trigger.job();
    let text = |value: &Value| js::stringify(value);
    let payload = text(&trigger.payload(product));
    let insert = handler.prepare(JOB).await?;
    let stored = handler
        .query(
            &insert,
            &[&job, &JOB_KIND, &payload, &text(&queued()), &text(context)],
        )
        .await?;
    let Some(stored) = stored.first() else {
        return Ok(false);
    };
    let time = |at: usize| iso_millis(get(stored, at)?).ok_or(Error::State);
    let snapshot = text(&snapshot(&job, &time(0)?, &time(1)?));
    let event = handler.prepare(JOB_EVENT).await?;
    let appended = handler.query(&event, &[&job, &snapshot]).await?;
    let sequence = get(appended.first().ok_or(Error::State)?, 0)?;
    let emitted = DateTime::<Utc>::from_timestamp_millis(now_ms())
        .and_then(iso_millis)
        .ok_or(Error::State)?;
    let notify = handler.prepare(NOTIFY).await?;
    let envelope = text(&notification(&job, sequence, &emitted));
    handler.query(&notify, &[&JOB_CHANNEL, &envelope]).await?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_handler_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        for stall in [Stop::Data, Stop::Shape] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }

    #[test]
    fn a_round_waits_for_its_freeze_and_its_cooldown_in_whole_milliseconds() {
        let at = |micros: i64| DateTime::<Utc>::from_timestamp_micros(micros).unwrap();
        let round = |next: i64, frozen: Option<i64>| Round {
            next_eligible: at(next),
            frozen_until: frozen.map(at),
            updated: at(0),
        };
        for (next, frozen, freeze, waits) in [
            (5_000, None, false, false),
            (5_999, None, false, false),
            (6_000, None, false, true),
            (0, Some(5_999), false, false),
            (0, Some(6_000), true, true),
        ] {
            let round = round(next, frozen);
            assert_eq!((round.frozen(5), round.waits(5)), (freeze, waits));
        }
    }
}
