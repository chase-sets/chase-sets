//! Decides an event for one effect without letting a read model that is behind hold the
//! events of other refunds (`deliverRefundEffectEvent`), and takes up what had to wait
//! (`takeUpWaitingRefundEffects`), which is the job `payments.refund-decisions`.
use super::{
    Done, Endpoint, Error, Group, Halt, cancellation, first, lock, run, stopped, submission,
    support, with,
};
use crate::{Data, Statement, Stop, optional, payment::DISPUTE_OPEN, text};
use chase_sets_projection_runner::{
    Fact, js,
    postgres::{
        Audit, Handler,
        append::{Context, now},
        job::Schedule,
        steps::{Completion, Fault, Steps, Tally, run_steps_fenced},
    },
};
use serde_json::{Map, Value, json};
use std::{
    num::NonZeroU32,
    sync::Mutex,
    time::{Duration, Instant},
};

const PAYMENTS: &str = "payments";
const QUEUED_BEHIND: &str =
    "An earlier event of this refund is still waiting, and events are decided in order.";
/// `REFUND_EFFECT_AWAITS_DISPUTE`: what a kept event waits for when no read model is behind.
const DISPUTE_OUTCOME: &str = "dispute-outcome";
/// `DELIVERY_RETRY_DELAYS_MS` and `DELIVERY_RETRY_REST_MS`.
const RETRY_DELAYS: [Duration; 4] = [
    Duration::from_millis(100),
    Duration::from_millis(200),
    Duration::from_millis(400),
    Duration::from_millis(800),
];
const RETRY_REST: Duration = Duration::from_secs(15);
/// When a delivery of either group last waited in vain. The two groups share it, as they
/// share the incumbent's refund services.
static IN_VAIN: Mutex<Option<Instant>> = Mutex::new(None);

const BEGIN: &str = "SAVEPOINT refund_effect_decision";
const UNDO: &str = "ROLLBACK TO SAVEPOINT refund_effect_decision";
const END: &str = "RELEASE SAVEPOINT refund_effect_decision";
const TRY_LOCK: &str = "SELECT pg_try_advisory_xact_lock(hashtextextended($1::text, 0)) AS taken";

/// The statements on one group's effects.
struct Effects {
    turn: &'static str,
    waiting: &'static str,
    none_left: &'static str,
    gone: &'static str,
    keep: &'static str,
    list: &'static str,
    failed: &'static str,
}

const CANCELLATIONS: Effects = Effects {
    turn: "payments:order-refund-effect:",
    waiting: "SELECT waiting_events
     FROM payments_order_cancellation_refund_effects
     WHERE order_id = $1",
    none_left: "UPDATE payments_order_cancellation_refund_effects
     SET waiting_events = NULL
     WHERE order_id = $1
       AND waiting_events IS NOT NULL",
    gone: "DELETE FROM payments_order_cancellation_refund_effects
     WHERE order_id = $1
       AND status = 'awaiting-source'
       AND waiting_events IS NULL",
    keep: "UPDATE payments_order_cancellation_refund_effects
     SET waiting_events = $2::jsonb,
         failure_message = CASE WHEN status = 'awaiting-source' THEN $3 ELSE failure_message END,
         updated_at = $4
     WHERE order_id = $1",
    list: "SELECT order_id AS key
     FROM payments_order_cancellation_refund_effects
     WHERE waiting_events IS NOT NULL
     ORDER BY updated_at ASC, order_id ASC
     LIMIT $1",
    failed: "UPDATE payments_order_cancellation_refund_effects
     SET waiting_events = jsonb_set(waiting_events #- '{0,awaits}', '{0,reason}', to_jsonb($2::text)),
         updated_at = $3
     WHERE order_id = $1
       AND waiting_events IS NOT NULL",
};
const SUPPORTS: Effects = Effects {
    turn: "payments:support-refund-effect:",
    waiting: "SELECT waiting_events
     FROM payments_support_refund_effects
     WHERE support_request_id = $1",
    none_left: "UPDATE payments_support_refund_effects
     SET waiting_events = NULL
     WHERE support_request_id = $1
       AND waiting_events IS NOT NULL",
    gone: "DELETE FROM payments_support_refund_effects
     WHERE support_request_id = $1
       AND status = 'awaiting-source'
       AND waiting_events IS NULL",
    keep: "UPDATE payments_support_refund_effects
     SET waiting_events = $2::jsonb,
         failure_message = CASE WHEN status = 'awaiting-source' THEN $3 ELSE failure_message END,
         updated_at = $4
     WHERE support_request_id = $1",
    list: "SELECT support_request_id AS key
     FROM payments_support_refund_effects
     WHERE waiting_events IS NOT NULL
     ORDER BY updated_at ASC, support_request_id ASC
     LIMIT $1",
    failed: "UPDATE payments_support_refund_effects
     SET waiting_events = jsonb_set(waiting_events #- '{0,awaits}', '{0,reason}', to_jsonb($2::text)),
         updated_at = $3
     WHERE support_request_id = $1
       AND waiting_events IS NOT NULL",
};
/// A row that only holds what waits, until a decision replaces it.
const HOLD_CANCELLATION: &str = "INSERT INTO payments_order_cancellation_refund_effects (
       order_id, payment_id, refund_id, requested_amount, status, failure_message, waiting_events, created_at, updated_at
     ) VALUES ($1, NULL, NULL, NULL, 'awaiting-source', $3, $2::jsonb, $4, $4)
     ON CONFLICT (order_id) DO UPDATE
     SET waiting_events = EXCLUDED.waiting_events,
         updated_at = EXCLUDED.updated_at";
const HOLD_SUPPORT: &str = "INSERT INTO payments_support_refund_effects (
       support_request_id, refund_effect_id, order_id, payment_id, resolution_type, requested_amount, status,
       failure_message, waiting_events, created_at, updated_at
     ) VALUES ($1, $5, $6, NULL, $7, NULL, 'awaiting-source', $3, $2::jsonb, $4, $4)
     ON CONFLICT (support_request_id) DO UPDATE
     SET waiting_events = EXCLUDED.waiting_events,
         updated_at = EXCLUDED.updated_at";

impl Group {
    fn effects(self) -> &'static Effects {
        match self {
            Self::Cancellation => &CANCELLATIONS,
            Self::Support => &SUPPORTS,
        }
    }

    fn turn(self, key: &str) -> String {
        format!("{}{key}", self.effects().turn)
    }
}

/// Lets one decision at a time be made for an effect, until the transaction ends.
pub async fn in_turn(handler: &Handler<'_>, group: Group, key: &str) -> Result<(), Error> {
    lock(handler, &group.turn(key)).await
}

/// What the row of a support effect that has none yet would hold.
#[derive(Clone, Copy)]
pub struct Placeholder<'a> {
    pub order: &'a str,
    pub resolution: &'a str,
}

/// The effect an event decides on.
#[derive(Clone, Copy)]
pub struct Target<'a> {
    pub group: Group,
    pub key: &'a str,
    pub placeholder: Option<Placeholder<'a>>,
}

/// Why a decision is not made yet.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Wait {
    reason: String,
    /// It waits for the outcome of a dispute, and not for a read model that is behind.
    disputed: bool,
}

impl Wait {
    fn behind(reason: impl Into<String>) -> Self {
        Self {
            reason: reason.into(),
            disputed: false,
        }
    }

    fn dispute() -> Self {
        Self {
            reason: DISPUTE_OPEN.into(),
            disputed: true,
        }
    }

    /// Says on a kept event why it waits now.
    fn on(self, entry: &mut Map<String, Value>) {
        entry.insert("reason".into(), self.reason.into());
        match self.disputed {
            true => entry.insert("awaits".into(), DISPUTE_OUTCOME.into()),
            false => entry.remove("awaits"),
        };
    }
}

/// The event a decision is made on, as it is delivered and as it is kept while it waits.
#[derive(Debug, Clone, PartialEq)]
pub struct Told {
    pub id: String,
    pub kind: String,
    pub data: Value,
    pub context: Context,
    occurred_at: Option<String>,
    recorded_at: Option<String>,
}

impl Told {
    async fn of(handler: &Handler<'_>, fact: &Fact) -> Result<Self, Error> {
        Ok(Self {
            id: fact.id.clone(),
            kind: fact.kind.clone(),
            data: fact.payload.clone(),
            context: handler.source_context().await?,
            occurred_at: Some(fact.occurred_at.clone()),
            recorded_at: Some(fact.recorded_at.clone()),
        })
    }

    /// `eventOfWaiting`.
    fn waiting(entry: &Value) -> Result<Self, Stop> {
        let entry = entry.as_object().ok_or(Stop::Data)?;
        let audit = entry.get("audit").and_then(Value::as_object);
        let audit = audit.ok_or(Stop::Data)?;
        let nothing = Map::new();
        let trace = match entry.get("trace") {
            None | Some(Value::Null) => &nothing,
            Some(trace) => trace.as_object().ok_or(Stop::Data)?,
        };
        let own = |of: &Data, field| text(of, field).map(str::to_owned);
        let some = |of: &Data, field| Ok(optional(of, field)?.map(str::to_owned));
        Ok(Self {
            id: own(entry, "id")?,
            kind: own(entry, "type")?,
            data: entry.get("data").cloned().ok_or(Stop::Data)?,
            context: Context {
                audit: Audit {
                    tenant_id: own(entry, "tenantId")?,
                    performed_by_user_id: own(audit, "performedByUserId")?,
                    for_account_id: own(audit, "forAccountId")?,
                },
                trace_id: some(trace, "traceId")?,
                span_id: some(trace, "spanId")?,
                parent_span_id: some(trace, "parentSpanId")?,
                trace_state: some(trace, "traceState")?,
            },
            occurred_at: some(entry, "occurredAt")?,
            recorded_at: some(entry, "recordedAt")?,
        })
    }

    /// `waitingEventOf`: a `WaitingRefundEffectEvent`.
    fn kept(&self, wait: Wait, since: &str) -> Value {
        let Context {
            audit,
            trace_id,
            span_id,
            parent_span_id,
            trace_state,
        } = &self.context;
        let trace: Map<String, Value> = [
            ("traceId", trace_id),
            ("spanId", span_id),
            ("parentSpanId", parent_span_id),
            ("traceState", trace_state),
        ]
        .into_iter()
        .filter_map(|(field, value)| Some((field.to_owned(), value.clone()?.into())))
        .collect();
        let mut kept = json!({
            "id": self.id,
            "type": self.kind,
            "data": self.data,
            "tenantId": audit.tenant_id,
            "audit": {
                "performedByUserId": audit.performed_by_user_id,
                "forAccountId": audit.for_account_id,
            },
            "trace": trace,
            "occurredAt": self.occurred_at,
            "recordedAt": self.recorded_at,
            "since": since,
        });
        if let Some(entry) = kept.as_object_mut() {
            wait.on(entry);
        }
        kept
    }
}

/// Decides a delivered event for one effect.
///
/// One that has to wait for a read model is tried a few more times a moment apart. When it
/// still waits, or waits for the outcome of a dispute, the
/// effect keeps it and the delivery ends normally. After a delivery waited in vain, those
/// that follow shortly keep their event at once. While an effect has events waiting, later
/// ones are kept behind them and decided in the same order.
///
/// Only an effect that has no row and cannot be given one asks for its event again, which
/// is a transient failure.
pub async fn deliver(
    handler: &mut Handler<'_>,
    target: Target<'_>,
    fact: &Fact,
) -> Result<(), Error> {
    let Target { group, key, .. } = target;
    let told = Told::of(handler, fact).await?;
    in_turn(handler, group, key).await?;
    let (exists, mut queue) = waiting(handler, group, key).await?;
    if !queue.is_empty() {
        let is_it = |entry: &Value| entry.get("id").and_then(Value::as_str) == Some(&*told.id);
        if !queue.iter().any(is_it) {
            queue.push(told.kept(Wait::behind(QUEUED_BEHIND), &now()?));
        }
        return decide_waiting(handler, target, queue).await.map(drop);
    }
    let Some(mut wait) = delivered(handler, target, &told).await? else {
        return Ok(());
    };
    // An effect with no row keeps an event only when the event says what the row would hold.
    if !exists && group == Group::Support && target.placeholder.is_none() {
        return Err(Error::Source);
    }
    if !wait.disputed && !resting() {
        // Each try reads what has been committed since the one before it.
        for delay in RETRY_DELAYS {
            tokio::time::sleep(delay).await;
            match delivered(handler, target, &told).await? {
                None => return Ok(()),
                Some(again) => wait = again,
            }
        }
        rest();
    }
    keep(handler, target, exists, &[told.kept(wait, &now()?)]).await
}

fn resting() -> bool {
    let at = *IN_VAIN.lock().unwrap_or_else(|held| held.into_inner());
    at.is_some_and(|at| at.elapsed() < RETRY_REST)
}

fn rest() {
    *IN_VAIN.lock().unwrap_or_else(|held| held.into_inner()) = Some(Instant::now());
}

/// `attemptDecision` on delivery, where a refund that cannot be reserved fails the event.
/// None: it was made. Otherwise why it waits.
async fn delivered(
    handler: &mut Handler<'_>,
    target: Target<'_>,
    told: &Told,
) -> Result<Option<Wait>, Error> {
    match attempt(handler, target, told).await {
        Ok(()) => Ok(None),
        Err(Halt::Waits(reason)) => Ok(Some(Wait::behind(reason))),
        Err(Halt::Disputed) => Ok(Some(Wait::dispute())),
        Err(Halt::Refused(_)) => Err(Error::Handler),
        Err(Halt::Ends(error)) => Err(error),
    }
}

/// One decision, that either completes or leaves nothing behind.
async fn attempt(handler: &mut Handler<'_>, target: Target<'_>, told: &Told) -> Result<(), Halt> {
    handler.run(BEGIN, &[]).await?;
    let decided = match target.group {
        Group::Cancellation => cancellation::decide(handler, target.key, told).await,
        Group::Support => support::decide(handler, told).await,
    };
    // Any other error ends the transaction, and the savepoint with it.
    if matches!(
        decided,
        Err(Halt::Waits(_) | Halt::Disputed | Halt::Refused(_))
    ) {
        handler.run(UNDO, &[]).await?;
    }
    if !matches!(decided, Err(Halt::Ends(_))) {
        handler.run(END, &[]).await?;
    }
    decided
}

/// Decides the waiting events of an effect in order, and keeps the first that still waits
/// with those behind it. Whether none is left.
async fn decide_waiting(
    handler: &mut Handler<'_>,
    target: Target<'_>,
    mut queue: Vec<Value>,
) -> Result<bool, Error> {
    let mut decided = 0;
    for entry in &mut queue {
        let told = Told::waiting(entry).map_err(stopped)?;
        let wait = match attempt(handler, target, &told).await {
            Ok(()) => {
                decided += 1;
                continue;
            }
            Err(Halt::Waits(reason)) => Wait::behind(reason),
            Err(Halt::Disputed) => Wait::dispute(),
            Err(Halt::Refused(words)) => {
                Wait::behind(format!("The refund could not be reserved: {words}"))
            }
            Err(Halt::Ends(error)) => return Err(error),
        };
        wait.on(entry.as_object_mut().ok_or(Error::State)?);
        break;
    }
    let left = &queue[decided..];
    keep(handler, target, true, left).await?;
    Ok(left.is_empty())
}

/// Whether the effect has a row, and what waits on it.
async fn waiting(
    handler: &Handler<'_>,
    group: Group,
    key: &str,
) -> Result<(bool, Vec<Value>), Error> {
    let row = first(handler, &with(group.effects().waiting, [key])).await?;
    let exists = row.is_some();
    let events = row.and_then(|mut row| row.remove("waiting_events"));
    Ok(match events {
        Some(Value::Array(events)) => (exists, events),
        _ => (exists, Vec::new()),
    })
}

/// `storeWaitingEvents`. With nothing left waiting, a row that only held them is removed.
async fn keep(
    handler: &Handler<'_>,
    target: Target<'_>,
    exists: bool,
    events: &[Value],
) -> Result<(), Error> {
    let Target { group, key, .. } = target;
    let effects = group.effects();
    let Some(oldest) = events.first() else {
        run(handler, &with(effects.none_left, [key])).await?;
        return run(handler, &with(effects.gone, [key])).await.map(drop);
    };
    let reason = oldest.get("reason").and_then(Value::as_str);
    let reason = reason.ok_or(Error::State)?;
    let events = js::stringify(&events.to_vec().into());
    let now = now()?;
    let kept = [key, &*events, reason, &*now];
    let statement = match (exists, group, target.placeholder) {
        (true, ..) => with(effects.keep, kept),
        (false, Group::Cancellation, _) => with(HOLD_CANCELLATION, kept),
        (false, Group::Support, Some(Placeholder { order, resolution })) => {
            let effect = crate::support_effect(key);
            let [key, events, reason, now] = kept;
            let values = [key, events, reason, now, &effect, order, resolution];
            with(HOLD_SUPPORT, values)
        }
        (false, Group::Support, None) => return Err(Error::State),
    };
    run(handler, &statement).await.map(drop)
}

/// The most of each group that one pass takes up.
const LIMIT: i64 = 50;
/// A pass starts on nothing more after this long, so that what it began ends in time.
const STARTING: Duration = Duration::from_secs(25);

/// Public so the host's registry reads its schedule.
pub struct RefundDecisions;

impl RefundDecisions {
    pub const SCHEDULE: Schedule = Schedule {
        name: "payments.refund-decisions",
        target: PAYMENTS,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(40),
    };
}

/// One leased pass of `payments.refund-decisions`. Of the pass it returns, `due` counts the
/// effects it found waiting, `ran` those it looked at and `acted` those with nothing left
/// waiting. `failed` names each effect whose decision failed.
pub async fn run_refund_decisions(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let schedule = &RefundDecisions::SCHEDULE;
    let pass = run_steps_fenced(schedule, interval_ms, target, control, owner, take_up);
    submission::soon_after(pass, control).await
}

async fn take_up(steps: &mut Steps<'_>) -> Result<Done, Error> {
    let mut due = Vec::new();
    for group in [Group::Cancellation, Group::Support] {
        let list = group.effects().list;
        let listed = async |handler: &mut Handler<'_>| handler.rows(list, &[&LIMIT]).await;
        for row in steps.on(PAYMENTS, listed).await? {
            due.push((
                group,
                row.try_get::<_, String>(0).map_err(|_| Error::State)?,
            ));
        }
    }
    let mut tally = Tally::of(due.len());
    for (group, key) in &due {
        if steps.elapsed() >= STARTING {
            steps.complete_as(Completion::Skip);
            break;
        }
        let target = Target {
            group: *group,
            key,
            placeholder: None,
        };
        let taken = async |handler: &mut Handler<'_>| take(handler, target).await;
        let taken = steps.on(PAYMENTS, taken).await.map_err(Fault::from);
        if let Err(Fault::Failed(code)) = &taken {
            tell(steps, target, code).await?;
        }
        tally.count(key, taken)?;
    }
    Ok(tally.into())
}

/// Decides what waits on one effect. One another worker is deciding is left to it. Whether
/// this left nothing waiting.
async fn take(handler: &mut Handler<'_>, target: Target<'_>) -> Result<bool, Error> {
    let turn = with(TRY_LOCK, [&target.group.turn(target.key)]);
    let taken = first(handler, &turn).await?;
    if taken.and_then(|row| row.get("taken")?.as_bool()) != Some(true) {
        return Ok(false);
    }
    let (_, queue) = waiting(handler, target.group, target.key).await?;
    match queue.is_empty() {
        true => Ok(false),
        false => decide_waiting(handler, target, queue).await,
    }
}

/// Says on the effect that deciding it failed, for the list an operator sees. When not even
/// that can be recorded, it is only tried again.
async fn tell(steps: &mut Steps<'_>, target: Target<'_>, code: &str) -> Result<(), Error> {
    let reason = format!(
        "Deciding the refund failed unexpectedly ({code}). It is tried again on every run."
    );
    let failed: Statement = with(
        target.group.effects().failed,
        [target.key, &reason, &now()?],
    );
    let told = async |handler: &mut Handler<'_>| run(handler, &failed).await.map(drop);
    match steps.on(PAYMENTS, told).await {
        Err(error @ (Error::Lease | Error::Drain)) => Err(error),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn told() -> Told {
        Told {
            id: "evt_1".into(),
            kind: crate::CANCELLED.into(),
            data: json!({"orderId": "ord_1", "cancelledAt": "2026-01-01T00:00:00.000Z"}),
            context: Context {
                audit: Audit {
                    tenant_id: "tnt_1".into(),
                    performed_by_user_id: "usr_1".into(),
                    for_account_id: "acc_1".into(),
                },
                trace_id: Some("trace".into()),
                span_id: None,
                parent_span_id: None,
                trace_state: None,
            },
            occurred_at: Some("2026-01-01T00:00:00.000Z".into()),
            recorded_at: Some("2026-01-01T00:00:01.000Z".into()),
        }
    }

    #[test]
    fn the_statements_are_the_incumbent_s_for_each_group() {
        let source = include_str!("../../../refund-effect-waits.ts");
        for (effects, table, key) in [
            (
                &CANCELLATIONS,
                "payments_order_cancellation_refund_effects",
                "order_id",
            ),
            (
                &SUPPORTS,
                "payments_support_refund_effects",
                "support_request_id",
            ),
        ] {
            let source = crate::tests::flat(source)
                .replace("${REFUND_EFFECT_AWAITING_SOURCE}", "awaiting-source")
                .replace("${table}", table)
                .replace("${key}", key);
            for sql in [
                effects.waiting,
                effects.none_left,
                effects.gone,
                effects.keep,
                effects.list,
                effects.failed,
                HOLD_CANCELLATION,
                HOLD_SUPPORT,
            ] {
                assert!(source.contains(&crate::tests::flat(sql)), "{sql}");
            }
            assert!(source.contains(&format!("lock: \"{}\"", effects.turn)));
        }
    }

    #[test]
    fn a_kept_event_is_read_back_as_it_was_told() {
        let mut kept = told().kept(Wait::behind("Behind."), "2026-01-02T00:00:00.000Z");
        assert_eq!(
            kept,
            json!({
                "id": "evt_1",
                "type": "ordering.order.cancelled",
                "data": {"orderId": "ord_1", "cancelledAt": "2026-01-01T00:00:00.000Z"},
                "tenantId": "tnt_1",
                "audit": {"performedByUserId": "usr_1", "forAccountId": "acc_1"},
                "trace": {"traceId": "trace"},
                "occurredAt": "2026-01-01T00:00:00.000Z",
                "recordedAt": "2026-01-01T00:00:01.000Z",
                "reason": "Behind.",
                "since": "2026-01-02T00:00:00.000Z",
            })
        );
        assert_eq!(Told::waiting(&kept), Ok(told()));
        // While a dispute is open it says so, and no longer than that.
        Wait::dispute().on(kept.as_object_mut().unwrap());
        assert_eq!(kept["reason"], DISPUTE_OPEN);
        assert_eq!(kept["awaits"], "dispute-outcome");
        assert_eq!(Told::waiting(&kept), Ok(told()));
        Wait::behind("Behind.").on(kept.as_object_mut().unwrap());
        assert_eq!(kept.get("awaits"), None);
    }

    #[test]
    fn an_event_kept_without_a_trace_or_times_is_read_and_a_damaged_one_is_not() {
        let mut kept = told().kept(Wait::behind("Behind."), "2026-01-02T00:00:00.000Z");
        for field in ["trace", "occurredAt", "recordedAt"] {
            kept[field] = Value::Null;
        }
        let read = Told::waiting(&kept).unwrap();
        assert_eq!((read.context.trace_id, read.occurred_at), (None, None));
        for field in ["id", "type", "tenantId", "audit"] {
            let mut damaged = kept.clone();
            damaged[field] = 7.into();
            assert_eq!(Told::waiting(&damaged), Err(Stop::Data), "{field}");
        }
    }

    #[test]
    fn the_job_is_leased_as_the_incumbent_job() {
        assert!(RefundDecisions::SCHEDULE.valid());
        assert_eq!(
            RefundDecisions::SCHEDULE.lease(),
            "job:payments.refund-decisions"
        );
        assert!(STARTING < RefundDecisions::SCHEDULE.pass_timeout);
    }
}
