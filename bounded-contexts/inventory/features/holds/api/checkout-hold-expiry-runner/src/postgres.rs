//! The leased pass.
use crate::{EXPIRED, Lapsed, lapsed};
pub use chase_sets_projection_runner::postgres::{
    Endpoint, Error, contexts,
    job::{JobPass, Schedule},
    sweeps::{Done, Failed},
};
use chase_sets_projection_runner::{
    postgres::{
        Audit, Handler,
        append::{Context, Decided, now},
        steps::{Steps, run_steps_fenced},
    },
    time::{self, Parsed},
};
use std::{num::NonZeroU32, time::Duration};
use tokio_postgres::types::ToSql;

const INVENTORY: &str = "inventory";
/// Where a repricing request that reserved an item's stock says how it ended.
const REQUESTS: &str = "marketplace";
pub const FURTHER: &[&str] = &[REQUESTS];

/// `pageSize`.
const PAGE: usize = 500;
/// `CHECKOUT_HOLD_SWEEP_BUDGET_MS`: no hold and no page is begun later than this.
const TURN: Duration = Duration::from_secs(20);

/// `listDueInventoryCheckoutHolds` for every seller. The read model can be behind, so a
/// hold's own stream decides.
pub(crate) const DUE: &str = "SELECT hold_id, expires_at::text AS expires_at
     FROM inventory_holds
     WHERE status = 'active'
       AND purpose = 'checkout'
       AND expires_at <= $1::text::timestamptz
       AND ($3::text IS NULL OR (expires_at, hold_id) > ($3::text::timestamptz, $4::text))
     ORDER BY inventory_holds.expires_at ASC, hold_id ASC
     LIMIT $2";
const TENANT: &str =
    "SELECT tenant_id FROM event_store_events WHERE stream_id = $1 AND stream_version = 1";

/// Public so the host's registry reads its schedule.
pub struct CheckoutHoldExpiry;

impl CheckoutHoldExpiry {
    pub const SCHEDULE: Schedule = Schedule {
        name: "inventory.checkout-hold-expiry",
        target: INVENTORY,
        statement_seconds: NonZeroU32::new(10).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
}

/// One leased pass.
///
/// Of the pass it returns, `due` counts the holds it looked at, `ran` those it ended or
/// found not to be lapsed, and `acted` those it ended. `failed` names each hold it could
/// not end. The pass is complete all the same, as the incumbent's is.
pub async fn run_checkout_hold_expiry(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let schedule = &CheckoutHoldExpiry::SCHEDULE;
    run_steps_fenced(schedule, interval_ms, target, control, owner, sweep).await
}

/// The moment every hold of a pass is compared with, and ended at.
struct Moment {
    text: String,
    ms: i64,
}

/// `sweepDueCheckoutHolds`.
async fn sweep(steps: &mut Steps<'_>) -> Result<Done, Error> {
    let text = now()?;
    let Parsed::Ms(ms) = time::parse(&text) else {
        return Err(Error::State);
    };
    let moment = Moment { text, ms };
    let (mut due, mut ran, mut acted) = (0, 0, 0);
    let mut failed = Vec::new();
    // Goes on past a full page: holds that can never end come first every time.
    let mut after = None;
    loop {
        let listing = async |handler: &mut Handler<'_>| list(handler, &moment, &after).await;
        let page = steps.on(INVENTORY, listing).await?;
        let is_full = page.len() == PAGE;
        after = page.last().cloned();
        for (id, _) in page {
            if steps.elapsed() >= TURN {
                break;
            }
            due += 1;
            match settle(steps, &id, &moment).await? {
                Ok(has_ended) => {
                    ran += 1;
                    acted += u64::from(has_ended);
                }
                Err(code) => failed.push(Failed {
                    item: id,
                    code: Some(code.into()),
                }),
            }
        }
        if !is_full || steps.elapsed() >= TURN {
            break;
        }
    }
    Ok(Done {
        pass: JobPass::Ran { due, ran, acted },
        failed,
        amounts: Vec::new(),
    })
}

type Due = (String, String);

async fn list(
    handler: &Handler<'_>,
    moment: &Moment,
    after: &Option<Due>,
) -> Result<Vec<Due>, Error> {
    let after = after.as_ref();
    let (id, until) = (after.map(|due| &due.0), after.map(|due| &due.1));
    let limit = PAGE as i64;
    let values: [&(dyn ToSql + Sync); 4] = [&moment.text, &limit, &until, &id];
    let statement = handler.prepare(DUE).await?;
    let found = handler.query(&statement, &values).await?;
    let due = found.iter().map(|row| {
        let text = |at| row.try_get(at).map_err(|_| Error::State);
        Ok((text(0)?, text(1)?))
    });
    due.collect()
}

/// `endLapsedCheckoutHold`: whether it ended the hold, or why it could not. A buyer, this
/// job and another checkout can reach a hold at once, and the one that comes second has
/// nothing to do.
async fn settle(
    steps: &mut Steps<'_>,
    id: &str,
    moment: &Moment,
) -> Result<Result<bool, &'static str>, Error> {
    let ending = async |handler: &mut Handler<'_>| end(handler, id, moment).await;
    let error = match steps.on_settling(INVENTORY, REQUESTS, ending).await {
        Ok(ended) => return Ok(ended),
        Err(error @ (Error::Lease | Error::Drain | Error::Overrun)) => return Err(error),
        Err(error) => error,
    };
    let looking = async |handler: &mut Handler<'_>| look(handler, id, moment).await;
    if let Ok(None) = steps.on(INVENTORY, looking).await? {
        return Ok(Ok(false));
    }
    Ok(Err(match error {
        Error::Unsettled => "stock-change-pending",
        Error::Handler => "stock-owner-unknown",
        _ => "not-stored",
    }))
}

async fn end(
    handler: &mut Handler<'_>,
    id: &str,
    moment: &Moment,
) -> Result<Result<bool, &'static str>, Error> {
    let (hold, loaded) = match look(handler, id, moment).await? {
        Ok(Some(found)) => found,
        Ok(None) => return Ok(Ok(false)),
        Err(code) => return Ok(Err(code)),
    };
    let stream = stream(id);
    let statement = handler.prepare(TENANT).await?;
    let first = handler.query(&statement, &[&stream]).await?;
    let tenant = first.first().ok_or(Error::State)?;
    let context = Context {
        audit: Audit {
            tenant_id: tenant.try_get(0).map_err(|_| Error::State)?,
            performed_by_user_id: "usr_identity_system".into(),
            for_account_id: hold.account.clone(),
        },
        trace_id: None,
        span_id: None,
        parent_span_id: None,
        trace_state: None,
    };
    let expired = Decided {
        kind: EXPIRED,
        payload: hold.expired(&moment.text),
    };
    handler
        .append(&context, &stream, loaded, &[expired])
        .await?;
    Ok(Ok(true))
}

/// The hold when it is lapsed, with its stream's version, or why its history does not say.
async fn look(
    handler: &Handler<'_>,
    id: &str,
    moment: &Moment,
) -> Result<Result<Option<(Lapsed, i64)>, &'static str>, Error> {
    let history = match handler.target_stream(&stream(id)).await {
        Err(Error::Handler) => return Ok(Err("history-unreadable")),
        history => history?,
    };
    let loaded = history.last().map_or(0, |event| event.version);
    let found = lapsed(&history, moment.ms);
    Ok(found.map(|hold| hold.map(|hold| (hold, loaded))))
}

fn stream(id: &str) -> String {
    format!("inventory.hold-{id}")
}
