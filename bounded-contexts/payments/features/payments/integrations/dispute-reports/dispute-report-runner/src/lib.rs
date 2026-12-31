//! What Payments reports of a dispute, as the contexts that hold an order for it keep it: Fulfillment
//! one row for each dispute, Ordering and Platform Operations one for each of its orders. Each group
//! runs under its own lease, with its replay-only recovery and the operator's blocked-stream retry.
//! No bootstrap, wake or readiness. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;

pub const DISPUTED: &str = "payments.payment-disputed";
pub const EVENT_TYPES: [&str; 1] = [DISPUTED];

/// The groups this crate serves, by whose copy each keeps.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Group {
    Fulfillment,
    Ordering,
    Support,
}

const fn replay(
    subscription: &'static str,
    projection: &'static str,
    target: &'static str,
    checkpoint: &'static str,
    lease: &'static str,
) -> Replay {
    Replay {
        subscription,
        projection,
        source: "payments",
        target,
        version: 1,
        revision: 1,
        checkpoint,
        lease,
        event_types: &EVENT_TYPES,
        checkpoint_stride: NonZeroUsize::new(100).unwrap(),
        cascades: Cascades::Disabled,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        transaction_seconds: None,
        pass_timeout: Duration::from_secs(40),
        rejected: "payment dispute mutation rejected",
        interrupted: "payment dispute transaction interrupted",
    }
}

pub const FULFILLMENT_REPLAY: Replay = replay(
    "fulfillment.payment-dispute-source-projection",
    "fulfillment-payment-dispute-source-projection",
    "fulfillment",
    "fulfillment-payment-dispute-source-projection:payments:v1",
    "projection-group:fulfillment.fulfillment-payment-dispute-source-projection",
);
pub const ORDERING_REPLAY: Replay = replay(
    "ordering.order-payment-dispute-projection",
    "ordering-order-payment-dispute-projection",
    "ordering",
    "ordering-order-payment-dispute-projection:payments:v1",
    "projection-group:ordering.ordering-order-payment-dispute-projection",
);
pub const SUPPORT_REPLAY: Replay = replay(
    "support.payment-dispute-source-projection",
    "support-payment-dispute-source-projection",
    "platform-operations",
    "support-payment-dispute-source-projection:payments:v1",
    "projection-group:platform-operations.support-payment-dispute-source-projection",
);

/// Whether the report being written counts over the known one: the newest does. Of two with the same
/// time the outcome counts, and then the dispute before its inquiry.
macro_rules! newer {
    () => {
        "(EXCLUDED.reported_at > known.reported_at
  OR (EXCLUDED.reported_at = known.reported_at AND (
    known.state = 'inquiry'
    OR EXCLUDED.state IN ('won', 'lost')
    OR (known.state = 'open' AND EXCLUDED.state = 'open')
  )))"
    };
}

pub const FULFILLMENT_SQL: &str = concat!(
    "INSERT INTO fulfillment_payment_dispute_holds AS known (
           provider_dispute_id,
           payment_id,
           order_ids,
           state,
           amount,
           disputed_at,
           reported_at,
           ended_at
         ) VALUES ($1, $2, $3::text[], $4, $5::numeric, $6::timestamptz, $7::timestamptz, $8::timestamptz)
         ON CONFLICT (provider_dispute_id) DO UPDATE
         SET state = CASE WHEN ",
    newer!(),
    " THEN EXCLUDED.state ELSE known.state END,
             amount = CASE WHEN ",
    newer!(),
    " THEN EXCLUDED.amount ELSE known.amount END,
             disputed_at = LEAST(known.disputed_at, EXCLUDED.disputed_at),
             reported_at = GREATEST(known.reported_at, EXCLUDED.reported_at),
             ended_at = CASE
               WHEN NOT ",
    newer!(),
    " OR EXCLUDED.state = known.state THEN known.ended_at
               ELSE EXCLUDED.ended_at
             END"
);

pub const ORDERING_SQL: &str = concat!(
    "INSERT INTO ordering_order_payment_disputes AS known (
           order_id,
           provider_dispute_id,
           payment_id,
           state,
           opened_at,
           reported_at,
           ended_at
         )
         SELECT order_id, $2, $3, $4, $5::timestamptz, $5::timestamptz, CASE WHEN $4 IN ('won', 'lost') THEN $5::timestamptz END
         FROM unnest($1::text[]) AS order_id
         ON CONFLICT (order_id, provider_dispute_id) DO UPDATE
         SET state = CASE WHEN ",
    newer!(),
    " THEN EXCLUDED.state ELSE known.state END,
             opened_at = LEAST(known.opened_at, EXCLUDED.opened_at),
             reported_at = GREATEST(known.reported_at, EXCLUDED.reported_at),
             ended_at = CASE
               WHEN NOT ",
    newer!(),
    " OR EXCLUDED.state = known.state THEN known.ended_at
               ELSE EXCLUDED.ended_at
             END"
);

/// The two tables that keep, for each order, when a dispute held it.
macro_rules! held {
    ($table:literal) => {
        concat!(
            "INSERT INTO ",
            $table,
            " AS known (
           order_id,
           provider_dispute_id,
           state,
           disputed_at,
           reported_at,
           ended_at
         )
         SELECT order_id, $2, $3, $4::timestamptz, $5::timestamptz, $6::timestamptz
         FROM unnest($1::text[]) AS order_id
         ON CONFLICT (order_id, provider_dispute_id) DO UPDATE
         SET state = CASE WHEN ",
            newer!(),
            " THEN EXCLUDED.state ELSE known.state END,
             disputed_at = LEAST(known.disputed_at, EXCLUDED.disputed_at),
             reported_at = GREATEST(known.reported_at, EXCLUDED.reported_at),
             ended_at = CASE
               WHEN NOT ",
            newer!(),
            " OR EXCLUDED.state = known.state THEN known.ended_at
               ELSE EXCLUDED.ended_at
             END"
        )
    };
}
pub const SUPPORT_SQL: &str = held!("support_payment_dispute_sources");
/// Marketplace's copy. Its seller metrics runner writes it, since the figures of the sellers follow
/// in the same transaction.
pub const SELLER_METRICS_SQL: &str = held!("marketplace_seller_metrics_payment_disputes");

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    Inquiry,
    Open,
    Won,
    Lost,
}

impl State {
    pub const fn name(self) -> &'static str {
        match self {
            Self::Inquiry => "inquiry",
            Self::Open => "open",
            Self::Won => "won",
            Self::Lost => "lost",
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Refusal {
    /// `event.data` is not a JSON object. The incumbent's page read refuses such a row itself.
    Data,
    /// A member of another type than the event's contract gives it. This port does not follow what
    /// the incumbent would make of it: the group stalls.
    Member(&'static str),
}

/// One bound value, as the text node-postgres sends for it; `None` is SQL NULL.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Bind {
    Text(Option<String>),
    Texts(Vec<String>),
}

#[derive(Debug, PartialEq, Eq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Bind>,
}

/// One report of a dispute.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Report {
    /// The provider's id, or one made of the payment's.
    pub dispute: String,
    pub payment: Option<String>,
    /// Each order of the payment once.
    pub orders: Vec<String>,
    pub state: State,
    /// The bank asks before it disputes. That holds no order.
    pub is_inquiry: bool,
    pub amount: Option<String>,
    pub at: Option<String>,
}

impl Report {
    pub fn read(row: &Fact) -> Result<Self, Refusal> {
        let data = row.payload.as_object().ok_or(Refusal::Data)?;
        let message = told(data, "disputeMessage")?;
        let lifecycle = told(data, "disputeLifecycleState")?;
        let is_inquiry = message.is_some_and(|message| message.starts_with("warning_"));
        let state = match lifecycle.or(message) {
            Some("won" | "warning_closed") => State::Won,
            Some("lost") => State::Lost,
            _ if is_inquiry => State::Inquiry,
            _ => State::Open,
        };
        let payment = bound(data, "paymentId")?;
        let dispute = match (told(data, "providerDisputeId")?, &payment) {
            (Some(dispute), _) => dispute.to_owned(),
            (None, Some(payment)) => format!("{payment}-dispute"),
            (None, None) => return Err(Refusal::Member("paymentId")),
        };
        let listed = data.get("orderIds").and_then(Value::as_array);
        let mut orders: Vec<String> = Vec::new();
        for order in listed.ok_or(Refusal::Member("orderIds"))? {
            let order = order.as_str().ok_or(Refusal::Member("orderIds"))?;
            if !orders.iter().any(|known| known == order) {
                orders.push(order.to_owned());
            }
        }
        Ok(Self {
            dispute,
            payment,
            orders,
            state,
            is_inquiry,
            amount: bound(data, "amount")?,
            at: bound(data, "disputedAt")?,
        })
    }

    /// When a dispute was reported. An inquiry is none, also once it is closed.
    fn disputed_at(&self) -> Option<String> {
        self.at.clone().filter(|_| !self.is_inquiry)
    }

    fn ended_at(&self) -> Option<String> {
        let has_ended = matches!(self.state, State::Won | State::Lost);
        self.at.clone().filter(|_| has_ended)
    }

    /// The values of `SUPPORT_SQL` and `SELLER_METRICS_SQL`.
    pub fn held(&self) -> Vec<Bind> {
        vec![
            Bind::Texts(self.orders.clone()),
            text(&self.dispute),
            text(self.state.name()),
            Bind::Text(self.disputed_at()),
            Bind::Text(self.at.clone()),
            Bind::Text(self.ended_at()),
        ]
    }
}

fn text(value: &str) -> Bind {
    Bind::Text(Some(value.to_owned()))
}

/// The write of a group for a fact, or `None` for one that is no report of a dispute.
pub fn plan(group: Group, row: &Fact) -> Result<Option<Statement>, Refusal> {
    if row.kind != DISPUTED {
        return Ok(None);
    }
    let report = Report::read(row)?;
    let (sql, values) = match group {
        Group::Fulfillment => (
            FULFILLMENT_SQL,
            vec![
                text(&report.dispute),
                Bind::Text(report.payment.clone()),
                Bind::Texts(report.orders.clone()),
                text(report.state.name()),
                Bind::Text(report.amount.clone()),
                Bind::Text(report.disputed_at()),
                Bind::Text(report.at.clone()),
                Bind::Text(report.ended_at()),
            ],
        ),
        Group::Ordering => (
            ORDERING_SQL,
            vec![
                Bind::Texts(report.orders.clone()),
                text(&report.dispute),
                Bind::Text(report.payment.clone()),
                text(report.state.name()),
                Bind::Text(report.at.clone()),
            ],
        ),
        Group::Support => (SUPPORT_SQL, report.held()),
    };
    Ok(Some(Statement { sql, values }))
}

/// A member that is text, null or missing.
fn told<'a>(data: &'a Map<String, Value>, key: &'static str) -> Result<Option<&'a str>, Refusal> {
    match data.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(told)) => Ok(Some(told)),
        Some(_) => Err(Refusal::Member(key)),
    }
}

/// A member as node-postgres sends it: a number or boolean as its text.
fn bound(data: &Map<String, Value>, key: &'static str) -> Result<Option<String>, Refusal> {
    match data.get(key) {
        Some(Value::Array(_) | Value::Object(_)) => Err(Refusal::Member(key)),
        Some(value @ (Value::Number(_) | Value::Bool(_))) => Ok(Some(js::stringify(value))),
        _ => Ok(told(data, key)?.map(str::to_owned)),
    }
}

// After the macros it uses.
#[cfg(test)]
mod tests;
