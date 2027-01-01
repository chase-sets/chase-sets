//! The leased pass.
use crate::{
    MINUTES, OLDEST, REFUNDED, TRACKING, Told,
    event::{
        CLAIM, Ending, KEEP, Matched, QUARANTINE, RECEIVE, RECEIVED, RECORD, RETURN, SETTLE,
        SUBJECT, Subject,
    },
    sealed,
};
use chase_sets_fulfillment_order_source_runner::{postgres::one_tenant, shipment::stream};
use chase_sets_fulfillment_postage_operation_runner::shipment::{
    Event, Shipment, carrier::Unrecorded,
};
use chase_sets_fulfillment_return_label_runner::{
    Return,
    scan::{Milestone, Scan},
};
use chase_sets_projection_runner::postgres::{
    Audit, Handler,
    append::{Context, Decided, now},
    steps::{Steps, run_steps_fenced},
};
pub use chase_sets_projection_runner::postgres::{
    Endpoint, Error,
    job::{JobPass, Schedule},
    sweeps::{Done, Failed},
};
use serde_json::Value;
use std::{num::NonZeroU32, time::Duration};
use tokio_postgres::{Row, types::ToSql};

pub mod label_voids;

const FULFILLMENT: &str = "fulfillment";
const LIMIT: i64 = 100;
/// No event is begun later than this. The rest are first at the next pass.
const TURN: Duration = Duration::from_secs(20);
/// How often what an event does is tried after the database refused it, and until when. A
/// try that begins later, on a slow database, could outlast the pass.
const TRIES: usize = 3;
const AGAIN: Duration = Duration::from_secs(35);

/// `listDueCarrierEvents`
pub(crate) const DUE: &str =
    "SELECT provider_event_id, payload_hash, GREATEST(claim_generation, 1) AS tries
     FROM fulfillment_postage_provider_events
     WHERE received_at > $1::text::timestamptz - $4::int * interval '1 minute'
       AND handoff_state IN ('reserved', 'unmatched')
       AND event_kind IN ('tracking-status', 'refund-status')
       AND event_json IS NOT NULL
       AND payload_hash IS NOT NULL
       AND (claim_token IS NULL OR claim_expires_at <= $1::text::timestamptz)
       AND received_at + ($2::integer[])[GREATEST(claim_generation, 1)] * interval '1 minute' <= $1::text::timestamptz
     ORDER BY occurred_at ASC, provider_event_id ASC
     LIMIT $3";
/// Public so the host's registry reads its schedule.
pub struct CarrierEventRetry;

impl CarrierEventRetry {
    pub const SCHEDULE: Schedule = Schedule {
        name: "fulfillment.carrier-event-retry",
        target: FULFILLMENT,
        statement_seconds: NonZeroU32::new(10).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
}

/// One leased pass.
///
/// Of the pass it returns, `due` counts the events it looked at, `ran` those that are
/// settled or wait for another try, and `acted` those that are settled. `failed` names
/// each event that failed, and one that still found nothing on its last try. The pass is
/// complete all the same.
pub async fn run_carrier_event_retry(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let schedule = &CarrierEventRetry::SCHEDULE;
    run_steps_fenced(schedule, interval_ms, target, control, owner, retry).await
}

/// An event that is due.
struct Due {
    id: String,
    /// Of what the carrier sent. A row that has another is another event.
    hash: String,
    tries: i32,
}

/// What became of an event.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Came {
    Settled,
    /// It found no shipment and no return.
    Nowhere,
    /// Another worker has it.
    Taken,
}

/// `retryUnmatchedCarrierEvents`
async fn retry(steps: &mut Steps<'_>) -> Result<Done, Error> {
    let at = now()?;
    let listing = async |handler: &mut Handler<'_>| list(handler, &at).await;
    let events = steps.on(FULFILLMENT, listing).await?;
    let (mut due, mut ran, mut acted) = (0, 0, 0);
    let mut failed = Vec::new();
    for event in events {
        if steps.elapsed() >= TURN {
            break;
        }
        due += 1;
        let is_last = event.tries as usize >= MINUTES.len();
        let code = match settle(steps, &event).await? {
            Ok(Came::Nowhere) if is_last => Some("no-subject-found"),
            Ok(came) => {
                acted += u64::from(came == Came::Settled);
                None
            }
            Err(code) => Some(code),
        };
        match code {
            None => ran += 1,
            Some(code) => failed.push(Failed {
                item: event.id,
                code: Some(match is_last {
                    true => format!("given-up-{code}"),
                    false => code.into(),
                }),
            }),
        }
    }
    Ok(Done {
        pass: JobPass::Ran { due, ran, acted },
        failed,
        amounts: Vec::new(),
    })
}

async fn list(handler: &Handler<'_>, at: &str) -> Result<Vec<Due>, Error> {
    let minutes = &MINUTES[..];
    let found = rows(handler, DUE, &[&at, &minutes, &LIMIT, &OLDEST]).await?;
    let due = found.iter().map(|row| {
        Ok(Due {
            id: column(row, 0)?,
            hash: column(row, 1)?,
            tries: column(row, 2)?,
        })
    });
    due.collect()
}

/// `settleReservedCarrierEvent`, or why the event stays for its next try.
async fn settle(steps: &mut Steps<'_>, due: &Due) -> Result<Result<Came, &'static str>, Error> {
    let at = now()?;
    // Kept whatever comes after it, so an event that fails every time does not come back
    // before its time.
    let claiming = async |handler: &mut Handler<'_>| {
        let taken = rows(handler, CLAIM, &[&due.id, &due.hash, &at]).await?;
        let taken = taken
            .first()
            .map(|row| Ok((column(row, 0)?, column(row, 1)?)));
        taken.transpose()
    };
    let (token, event): (String, Value) = match steps.on(FULFILLMENT, claiming).await {
        Ok(Some(claimed)) => claimed,
        Ok(None) => return Ok(Ok(Came::Taken)),
        Err(error) => return ends(error).map(Err),
    };
    let Some(told) = Told::read(&event) else {
        return Ok(Err("event-unreadable"));
    };
    let claim = Claim {
        due,
        token: &token,
        at: &at,
        event: &event,
        told: &told,
    };
    for tries in 0..TRIES {
        if !may_try(tries, steps.elapsed()) {
            break;
        }
        let mut refused = None;
        let applying = async |handler: &mut Handler<'_>| claim.apply(handler, &mut refused).await;
        let result = steps.on(FULFILLMENT, applying).await;
        match (result, refused) {
            // `refuse` ends its transaction with this error. Any other says that the
            // transaction ended in another way.
            (Err(Error::State), Some(TAKEN)) => return Ok(Ok(Came::Taken)),
            (Err(Error::State), Some(code)) => return Ok(Err(code)),
            // A stream or a void that moved is read again.
            (Err(Error::Database), _) => {}
            (Err(error), _) => return ends(error).map(Err),
            (Ok(came), _) => return Ok(Ok(came)),
        }
    }
    Ok(Err("not-stored"))
}

/// The first try always goes on: its event was begun in time.
pub(crate) fn may_try(tries: usize, elapsed: Duration) -> bool {
    tries == 0 || elapsed < AGAIN
}

/// Stands for a claim that another worker has taken over.
const TAKEN: &str = "taken";

/// Why an event failed, unless the pass must end.
fn ends(error: Error) -> Result<&'static str, Error> {
    match error {
        Error::Lease | Error::Drain | Error::Overrun => Err(error),
        Error::Handler => Ok("history-unreadable"),
        Error::State => Ok("record-unreadable"),
        _ => Ok("not-stored"),
    }
}

/// An event this pass has.
struct Claim<'a> {
    due: &'a Due,
    token: &'a str,
    at: &'a str,
    event: &'a Value,
    told: &'a Told<'a>,
}

/// Rolls back with a reason: what this transaction wrote must not stay.
fn refuse<T>(refused: &mut Option<&'static str>, code: &'static str) -> Result<T, Error> {
    *refused = Some(code);
    Err(Error::State)
}

impl Claim<'_> {
    /// Everything an event does, and that it is done, in one transaction.
    async fn apply(
        &self,
        handler: &mut Handler<'_>,
        refused: &mut Option<&'static str>,
    ) -> Result<Came, Error> {
        let (tracking, parcel) = self.told.names();
        let found = if tracking.is_none() && parcel.is_none() {
            Vec::new()
        } else {
            let is_refund = self.told.kind == REFUNDED;
            let values: [&(dyn ToSql + Sync); 5] = [
                &tracking,
                &parcel,
                &is_refund,
                &self.told.provider,
                &self.told.mode,
            ];
            rows(handler, SUBJECT, &values).await?
        };
        let found: Vec<Subject> = found.iter().map(subject).collect::<Result<_, _>>()?;
        let back;
        let ending = match found.as_slice() {
            [] if self.told.kind == TRACKING => {
                back = self.returned(handler, refused).await?;
                match &back {
                    Back::Nowhere => Ending::unmatched(),
                    Back::Came { id, result } => {
                        let subject = id.as_deref().map(|id| ("return-shipment", id));
                        Ending::completed(format!("return:{result}"), subject)
                    }
                }
            }
            [] => Ending::unmatched(),
            [subject] if subject.kind == "shipment" => self.ship(handler, subject, refused).await?,
            [subject] => Ending::completed("recorded", Some((&subject.kind, &subject.id))),
            _ => Ending::quarantined("multiple-authority-matches"),
        };
        self.record(handler, &ending, refused).await?;
        Ok(match ending.state {
            "unmatched" => Came::Nowhere,
            _ => Came::Settled,
        })
    }

    /// Last, so that a claim that lapsed meanwhile undoes the rest.
    async fn record(
        &self,
        handler: &Handler<'_>,
        ending: &Ending<'_>,
        refused: &mut Option<&'static str>,
    ) -> Result<(), Error> {
        let (kind, id) = ending.subject.unzip();
        let values: [&(dyn ToSql + Sync); 7] = [
            &self.due.id,
            &self.due.hash,
            &self.token,
            &ending.state,
            &ending.result,
            &kind,
            &id,
        ];
        let statement = handler.prepare(RECORD).await?;
        match handler.execute(&statement, &values).await? {
            1 => Ok(()),
            _ => refuse(refused, TAKEN),
        }
    }

    /// What the event does to its shipment, whose own history says what it holds.
    async fn ship<'s>(
        &self,
        handler: &mut Handler<'_>,
        subject: &'s Subject,
        refused: &mut Option<&'static str>,
    ) -> Result<Ending<'s>, Error> {
        let stream = stream(&subject.id);
        let context = context(&subject.tenant, "usr_fulfillment_system", &subject.seller);
        let history = handler.target_stream(&stream).await?;
        let owned = match one_tenant(handler, &context, &stream, &history).await {
            Err(Error::Handler) => false,
            other => other.map(|()| !history.is_empty())?,
        };
        let recorded = match owned {
            false => Err(Unrecorded::Poisoned),
            true => subject.recorded(self.told, Shipment::fold(&history)),
        };
        let recorded = match recorded {
            Ok(Some(recorded)) => recorded,
            // The label is not on the shipment yet, or it left it.
            Ok(None) => return Ok(Ending::unmatched()),
            Err(Unrecorded::Conflict) => {
                return Ok(Ending::quarantined("terminal-refund-status-conflict"));
            }
            Err(Unrecorded::Poisoned) => {
                let statement = handler.prepare(QUARANTINE).await?;
                let binding: [&(dyn ToSql + Sync); 2] = [&subject.id, &subject.tenant];
                handler.execute(&statement, &binding).await?;
                return Ok(Ending::quarantined("authority-mismatch"));
            }
            Err(Unrecorded::Refused) => return refuse(refused, "shipment-refuses-event"),
            Err(Unrecorded::Held) => return refuse(refused, "shipment-held-by-its-order-group"),
        };
        let loaded = history.last().map_or(0, |event| event.version);
        append(handler, &context, &stream, loaded, recorded.events).await?;
        // After the append, as the jobs that work on voids do it, so two of them on one
        // shipment do not wait for each other.
        if let (Some(refund), Some(void)) = (recorded.settles, &subject.void) {
            self.end_void(handler, subject, void, refund).await?;
        }
        let named = (subject.kind.as_str(), subject.id.as_str());
        Ok(Ending::completed(recorded.result, Some(named)))
    }

    async fn end_void(
        &self,
        handler: &Handler<'_>,
        subject: &Subject,
        void: &Matched,
        refund: &str,
    ) -> Result<(), Error> {
        let news = self.told.news();
        let at = news.at.as_str().ok_or(Error::State)?;
        let values: [&(dyn ToSql + Sync); 9] = [
            &void.id,
            &subject.tenant,
            &subject.id,
            &void.status,
            &void.generation,
            &void.updated_at,
            &refund,
            &news.reference,
            &at,
        ];
        let statement = handler.prepare(SETTLE).await?;
        match handler.execute(&statement, &values).await? {
            1 => Ok(()),
            // It moved since it was read, so all of it is read again.
            _ => Err(Error::Database),
        }
    }

    /// `processReturnShipmentTrackingEvent`
    async fn returned(
        &self,
        handler: &mut Handler<'_>,
        refused: &mut Option<&'static str>,
    ) -> Result<Back, Error> {
        let Some(sealed) = sealed(self.event) else {
            return refuse(refused, "event-unreadable");
        };
        let receive = handler.prepare(RECEIVE).await?;
        handler.execute(&receive, &[&self.due.id, &sealed]).await?;
        let receipt = rows(handler, RECEIVED, &[&self.due.id, &sealed, &self.at]).await?;
        let receipt = receipt.first().ok_or(Error::State)?;
        let is = |at| column::<bool>(receipt, at);
        let without = |result| Back::Came { id: None, result };
        if !is(0)? {
            return Ok(without("payload-hash-mismatch"));
        }
        if is(1)? {
            return Ok(without("duplicate"));
        }
        // Whoever has it may still end it. Its next try sees.
        if is(2)? {
            return Ok(Back::Nowhere);
        }
        let news = self.told.news();
        let milestone = Milestone::of(news.status, news.detail);
        let (tracking, parcel) = self.told.names();
        let found = match (tracking, parcel) {
            (None, None) => Vec::new(),
            _ => rows(handler, RETURN, &[&tracking, &parcel]).await?,
        };
        let Some(found) = found.first() else {
            self.keep(handler, None, milestone, "unmatched").await?;
            return Ok(Back::Nowhere);
        };
        let id: String = column(found, 0)?;
        let (remedy, policy): (String, String) = (column(found, 1)?, column(found, 2)?);
        let stream = format!("fulfillment.return-shipment-{id}");
        // Of a scan that says nothing, the return is not asked.
        let history = match milestone {
            Milestone::Ignored => Vec::new(),
            _ => handler.target_stream(&stream).await?,
        };
        let scan = Scan {
            event: self.told.id,
            remedy: &remedy,
            policy: &policy,
            detail: self.told.detail(),
            at: news.at,
        };
        let told = match milestone {
            Milestone::Ignored => Ok(None),
            _ => Return::read(&history).and_then(|state| state.scan(milestone, &scan)),
        };
        let Ok(told) = told else {
            return refuse(refused, "return-refuses-event");
        };
        self.keep(handler, Some(&id), milestone, milestone.name())
            .await?;
        // `SYSTEM_CONTEXT` of the worker's jobs.
        let context = context("tnt_identity", "usr_identity_system", "acc_identity_system");
        if told.is_some() {
            let loaded = history.last().map_or(0, |event| event.version);
            append(handler, &context, &stream, loaded, Vec::from_iter(told)).await?;
        }
        Ok(Back::Came {
            id: Some(id),
            result: milestone.name(),
        })
    }

    async fn keep(
        &self,
        handler: &Handler<'_>,
        id: Option<&str>,
        milestone: Milestone,
        result: &str,
    ) -> Result<(), Error> {
        let statement = handler.prepare(KEEP).await?;
        let values: [&(dyn ToSql + Sync); 4] = [&self.due.id, &id, &milestone.name(), &result];
        handler.execute(&statement, &values).await?;
        Ok(())
    }
}

/// What a return's own receipt says of an event.
enum Back {
    Nowhere,
    Came {
        id: Option<String>,
        result: &'static str,
    },
}

fn subject(row: &Row) -> Result<Subject, Error> {
    let void: Option<String> = column(row, 5)?;
    let void = void.map(|kind| {
        Ok::<_, Error>(Matched {
            kind,
            refund: column(row, 6)?,
            id: column(row, 7)?,
            status: column(row, 8)?,
            generation: column(row, 9)?,
            updated_at: column(row, 10)?,
        })
    });
    Ok(Subject {
        kind: column(row, 0)?,
        id: column(row, 1)?,
        tenant: column(row, 2)?,
        seller: column(row, 3)?,
        label: column(row, 4)?,
        void: void.transpose()?,
    })
}

fn context(tenant: &str, user: &str, account: &str) -> Context {
    Context {
        audit: Audit {
            tenant_id: tenant.into(),
            performed_by_user_id: user.into(),
            for_account_id: account.into(),
        },
        trace_id: None,
        span_id: None,
        parent_span_id: None,
        trace_state: None,
    }
}

async fn append(
    handler: &mut Handler<'_>,
    context: &Context,
    stream: &str,
    loaded: i64,
    events: Vec<Event>,
) -> Result<(), Error> {
    let decided = events.into_iter();
    let decided: Vec<_> = decided
        .map(|(kind, payload)| Decided { kind, payload })
        .collect();
    handler.append(context, stream, loaded, &decided).await
}

async fn rows(
    handler: &Handler<'_>,
    sql: &'static str,
    values: &[&(dyn ToSql + Sync)],
) -> Result<Vec<Row>, Error> {
    let statement = handler.prepare(sql).await?;
    handler.query(&statement, values).await
}

fn column<'a, T: tokio_postgres::types::FromSql<'a>>(row: &'a Row, at: usize) -> Result<T, Error> {
    row.try_get(at).map_err(|_| Error::State)
}
