//! The two groups and the job on PostgreSQL, and what their decisions read of Payments.
use crate::{
    CANCELLATION_LEASE, CANCELLED_ORDER, CANCELLED_REPLAY, CAPTURED_ORDER, CAPTURED_REPLAY,
    LABELS_ORDER, LABELS_REPLAY, REQUESTS_ORDER, REQUESTS_REPLAY, Refusal, SUPPORT_LEASE,
    Statement, Stop,
    amounts::{self, ByOrder},
    payment, text, texts,
};
pub use chase_sets_projection_runner::postgres::{
    BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Error, GroupApplied, GroupRecovered,
    GroupRecovery, MemberPass, Request, Retried, STREAM_ID_LIMIT, StillBlocked, job::JobPass,
    sweeps::Done,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection, row::node_row},
    recovery::Reset,
};
use chase_sets_settlement_fulfillment_source_runner::postgres::{first, run, stopped};

mod cancellation;
mod delivery;
mod labels;
mod reserve;
mod submission;
mod support;
pub use delivery::{RefundDecisions, run_refund_decisions};

/// Which of the two groups a call is about.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Group {
    Cancellation,
    Support,
}

impl Group {
    pub fn lease(self) -> &'static str {
        match self {
            Self::Cancellation => CANCELLATION_LEASE,
            Self::Support => SUPPORT_LEASE,
        }
    }
}

/// One pass of a group: its first source, then its second, each from its own endpoint.
/// Those are Ordering and Payments, or Platform Operations and Fulfillment. None means
/// contention.
pub async fn run_group_fenced(
    group: Group,
    sources: [Endpoint<'_>; 2],
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Option<GroupApplied>, Error> {
    let pass = async {
        match group {
            Group::Cancellation => {
                let members = (Cancellations, Captures);
                postgres::run_group_fenced(members, &sources, target, control, owner).await
            }
            Group::Support => {
                let members = (Requests, Labels);
                postgres::run_group_fenced(members, &sources, target, control, owner).await
            }
        }
    };
    submission::soon_after(pass, control).await
}

/// One leased step of a group's replay-only recovery over both subscriptions.
pub async fn recover_group_fenced(
    group: Group,
    sources: [Endpoint<'_>; 2],
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<GroupRecovered>, Error> {
    match group {
        Group::Cancellation => {
            let members = (Cancellations, Captures);
            postgres::recover_group_fenced(members, &sources, target, control, owner, request).await
        }
        Group::Support => {
            let members = (Requests, Labels);
            postgres::recover_group_fenced(members, &sources, target, control, owner, request).await
        }
    }
}

/// An operator's retry of one blocked stream of the member whose checkpoint is
/// `checkpoint`.
pub async fn retry_group_fenced(
    group: Group,
    sources: [Endpoint<'_>; 2],
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    checkpoint: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    let retry = async {
        match group {
            Group::Cancellation => {
                let members = (Cancellations, Captures);
                postgres::retry_group_fenced(
                    members, &sources, target, control, owner, checkpoint, stream,
                )
                .await
            }
            Group::Support => {
                let members = (Requests, Labels);
                postgres::retry_group_fenced(
                    members, &sources, target, control, owner, checkpoint, stream,
                )
                .await
            }
        }
    };
    submission::soon_after(retry, control).await
}

/// Ordering's cancellations. Public, as the other three are, so the host's registry reads
/// what each member may do.
pub struct Cancellations;
impl Projection for Cancellations {
    const REPLAY: Replay = CANCELLED_REPLAY;
    const ORDER: u32 = CANCELLED_ORDER;
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const SIGNALS: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        cancellation::cancelled(handler, row).await
    }
}

/// Payments' captures.
pub struct Captures;
impl Projection for Captures {
    const REPLAY: Replay = CAPTURED_REPLAY;
    const ORDER: u32 = CAPTURED_ORDER;
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const SIGNALS: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        cancellation::captured(handler, row).await
    }
}

/// Support's facts.
pub struct Requests;
impl Projection for Requests {
    const REPLAY: Replay = REQUESTS_REPLAY;
    const ORDER: u32 = REQUESTS_ORDER;
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const SIGNALS: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        support::apply(handler, row).await
    }
}

/// Fulfillment's return labels, which decide nothing and so append nothing.
pub struct Labels;
impl Projection for Labels {
    const REPLAY: Replay = LABELS_REPLAY;
    const ORDER: u32 = LABELS_ORDER;
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        labels::apply(handler, row).await
    }
}

/// Why a decision was not made.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Halt {
    /// `RefundEffectSourceWait`: a read model it decides from is behind.
    Waits(String),
    /// It waits for the bank to decide a dispute of the payment, which can take months.
    Disputed,
    /// `PaymentsDomainError`: the refund cannot be reserved as things stand.
    Refused(String),
    /// The transaction ends.
    Ends(Error),
}

impl From<Error> for Halt {
    fn from(error: Error) -> Self {
        Self::Ends(error)
    }
}

impl From<Stop> for Halt {
    fn from(stop: Stop) -> Self {
        Self::Ends(stopped(stop))
    }
}

impl From<Refusal> for Halt {
    fn from(refusal: Refusal) -> Self {
        match refusal {
            Refusal::Rule(words) => Self::Refused(words),
            Refusal::DisputeOpen => Self::Disputed,
            Refusal::DisputeLost => Self::Refused(payment::DISPUTE_LOST.to_owned()),
            Refusal::Stop(stop) => stop.into(),
        }
    }
}

const LOCK: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))";

/// Keeps everybody else from what `key` names until the transaction ends.
async fn lock(handler: &Handler<'_>, key: &str) -> Result<(), Error> {
    handler.rows(LOCK, &[&key]).await.map(drop)
}

/// A statement whose every value is there.
fn with<const N: usize>(sql: &'static str, values: [&str; N]) -> Statement {
    Statement {
        sql,
        values: values.map(|value| Some(value.to_owned())).into(),
    }
}

/// `listOrderPaymentInputs`.
const INPUTS: &str =
    "SELECT order_id, total_amount::text AS total_amount, buyer_account_id, status,
       cancelled_at::text AS cancelled_at
     FROM payments_order_inputs
     WHERE order_id = ANY($1::text[])";

/// What Payments has read of an order.
struct Input {
    order: String,
    /// In cents.
    total: i64,
    buyer: String,
    /// `orderCancellationIsRead`.
    cancelled: bool,
}

async fn inputs(handler: &Handler<'_>, orders: &[String]) -> Result<Vec<Input>, Error> {
    if orders.is_empty() {
        return Ok(Vec::new());
    }
    let mut inputs = Vec::new();
    for row in handler.rows(INPUTS, &[&orders]).await? {
        let row = node_row(&row)?;
        let member = |field| text(&row, field).map_err(stopped);
        inputs.push(Input {
            order: member("order_id")?.to_owned(),
            total: crate::cents(member("total_amount")?).ok_or(Error::State)?,
            buyer: member("buyer_account_id")?.to_owned(),
            cancelled: member("status")? == "cancelled"
                || crate::optional(&row, "cancelled_at")
                    .map_err(stopped)?
                    .is_some(),
        });
    }
    Ok(inputs)
}

async fn input(handler: &Handler<'_>, order: &str) -> Result<Option<Input>, Error> {
    Ok(inputs(handler, &[order.to_owned()]).await?.pop())
}

/// `awaitOrderInputForRefundEffect`.
fn order_behind(order: &str, awaiting: &str) -> Halt {
    Halt::Waits(format!(
        "payments-order-input-projection has not applied {awaiting} of order {order} yet."
    ))
}

/// A captured payment, as a decision asks of it.
struct Captured {
    payment: String,
    orders: Vec<String>,
    /// Its checkout fee, as it is written.
    fee: String,
    caps: ByOrder,
    refunded: ByOrder,
}

/// `getCapturedPaymentByOrderId`, as far as a decision reads it. A disputed payment was
/// captured, and says itself whether it can be refunded.
const CAPTURED_PAGE: &str =
    "SELECT payment_id, order_ids, order_refund_caps, order_refunded_amounts,
       marketplace_checkout_fee_amount::text AS marketplace_checkout_fee_amount
     FROM payments_payment_pages
     WHERE status IN ('captured', 'partially-refunded', 'disputed')
       AND payment_id IN (SELECT payment_id FROM payments_payment_orders WHERE order_id = $1)
     ORDER BY captured_at DESC NULLS LAST, payment_id DESC
     LIMIT 1";
/// `listPaymentsOfOrderNotCapturedOnPaymentPage`. A buyer nobody knows narrows nothing.
const NOT_ON_PAGE: &str = "SELECT reservation.payment_id
     FROM payments_payment_creation_reservations AS reservation
     WHERE reservation.status = 'active'
       AND ($2::text IS NULL OR reservation.buyer_account_id = $2::text)
       AND reservation.order_ids ? $1
       AND NOT EXISTS (
         SELECT 1
         FROM payments_payment_pages AS page
         WHERE page.payment_id = reservation.payment_id
           AND page.captured_at IS NOT NULL
       )
     ORDER BY reservation.payment_id";

/// `readCapturedPaymentForRefundEffect`: None only when no capture is recorded for the
/// order either.
async fn captured_payment(
    handler: &Handler<'_>,
    order: &str,
    buyer: Option<&str>,
) -> Result<Option<Captured>, Halt> {
    if let Some(captured) = on_page(handler, order).await? {
        return Ok(Some(captured));
    }
    let unread = Statement {
        sql: NOT_ON_PAGE,
        values: vec![Some(order.to_owned()), buyer.map(str::to_owned)],
    };
    for row in run(handler, &unread).await? {
        let id: String = row.try_get(0).map_err(|_| Error::State)?;
        let history = handler.target_stream(&payment::stream(&id)).await?;
        if payment::fold(&history)?.is_some_and(|payment| payment.captured) {
            return Err(Halt::Waits(format!(
                "payments-payment-projection has not applied the capture of payment {id} yet."
            )));
        }
    }
    // The page may have caught up between the reads above.
    Ok(on_page(handler, order).await?)
}

async fn on_page(handler: &Handler<'_>, order: &str) -> Result<Option<Captured>, Error> {
    let Some(row) = first(handler, &with(CAPTURED_PAGE, [order])).await? else {
        return Ok(None);
    };
    let member = |field| text(&row, field).map(str::to_owned).map_err(stopped);
    Ok(Some(Captured {
        payment: member("payment_id")?,
        orders: texts(row.get("order_ids")).map_err(stopped)?,
        fee: member("marketplace_checkout_fee_amount")?,
        caps: amounts::of_page(row.get("order_refund_caps")),
        refunded: amounts::of_page(row.get("order_refunded_amounts")),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_label_member_appends_nothing_and_none_is_a_reaction() {
        const {
            assert!(Cancellations::SIGNALS && Captures::SIGNALS && Requests::SIGNALS);
            assert!(!Labels::SIGNALS);
            assert!(!Cancellations::REACTION && !Captures::REACTION);
            assert!(!Requests::REACTION && !Labels::REACTION);
        }
    }

    #[test]
    fn a_domain_rule_refuses_and_a_history_nobody_writes_stalls() {
        let rule = Refusal::Rule("No.".into());
        assert_eq!(Halt::from(rule), Halt::Refused("No.".into()));
        for (stop, error) in [
            (Stop::Poison, Error::Handler),
            (Stop::Data, Error::State),
            (Stop::Time, Error::State),
        ] {
            assert_eq!(Halt::from(Refusal::Stop(stop)), Halt::Ends(error));
        }
    }
}
