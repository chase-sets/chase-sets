//! What Stripe tells of money that is added to a balance: `processWebhook` of `wallet-funding/api/runtime.ts`. What it makes
//! of the money is decided where the reconciliation decides it.

use super::{DONE, FUNDED, Told, Trouble, Work, course::history_is_of};
use crate::{
    funding::books::{Halt, count_again},
    payments::MOST_EVENTS,
};
use chase_sets_event_store::{Type, column, read_stream};
use chase_sets_payments_wallet_funding_outcome_runner::{
    Funding, Refused, Seen,
    asked::Wrong,
    reported::{Dispute, Refund},
};
use chase_sets_payments_wallet_funding_runner::{FAILED, FUNDING_STREAM, QUOTED};
use chase_sets_stripe::{
    events::{Event, Happened},
    payments::Returned,
};

/// `fundingIdForProcessorReference`
const FIND: &str =
    "SELECT funding_id FROM payments_wallet_funding_pages WHERE processor_payment_reference = $1";

/// A refund of money that was added, about which Settlement may have something to do.
#[derive(Debug)]
pub(super) struct Refunded {
    pub funding: String,
    pub refund: String,
}

impl From<Wrong> for Trouble {
    fn from(wrong: Wrong) -> Self {
        match wrong {
            Wrong::Rule(rule) => Self::Refused(rule),
            Wrong::Unreadable => Self::of("the history of a wallet funding is inconsistent"),
        }
    }
}

impl From<Refused> for Trouble {
    fn from(refused: Refused) -> Self {
        Wrong::from(refused).into()
    }
}

impl From<Halt> for Trouble {
    fn from(halt: Halt) -> Self {
        match halt {
            Halt::Rule(rule) => Self::Refused(rule),
            halt => chase_sets_api_mounts::Failed::from(halt).into(),
        }
    }
}

/// An amount Stripe tells, in cents.
fn whole(cents: Option<f64>) -> Result<Option<i64>, Trouble> {
    let is_whole = |cents: &f64| cents.fract() == 0.0 && cents.abs() < 9e15;
    match cents {
        Some(cents) if is_whole(&cents) => Ok(Some(cents as i64)),
        Some(_) => Err(Trouble::of("an amount has a part of a cent")),
        None => Ok(None),
    }
}

/// What it says of the payment itself. None for any other report.
fn seen(happened: Happened) -> Option<Seen> {
    match happened {
        Happened::Authorized => Some(Seen::Authorized),
        Happened::Captured => Some(Seen::Captured),
        Happened::Failed => Some(Seen::Failed),
        Happened::Cancelled => Some(Seen::Cancelled),
        _ => None,
    }
}

/// Decides what `event`, the report `id`, makes of the funding. The refund that Settlement can now do something about.
fn decide(
    funding: &mut Funding,
    event: &Event,
    (id, at): (&str, &str),
) -> Result<Option<String>, Trouble> {
    funding.named(&event.reference)?;
    let object = event.object.as_deref();
    if let Some(refund) = &event.refund {
        let told = Refund {
            id: refund.id.as_deref(),
            reference: object,
            amount: whole(refund.amount)?,
            is_usd: refund.is_usd,
            status: &event.status,
            evidence: id,
            failure_reason: event.failure_code.as_deref(),
            failure_transaction: refund.given_back.as_deref(),
        };
        let is_owed = funding.refund_reported(&told, at)?;
        return Ok(refund.id.clone().filter(|_| is_owed));
    }
    if let Some(dispute) = &event.dispute {
        let told = Dispute {
            id: object,
            lifecycle: Some(dispute.lifecycle),
            amount: whole(dispute.amount)?.filter(|_| dispute.is_usd),
            fee: dispute.fee,
        };
        funding.disputed(&told, at)?;
    } else if event.happened == Happened::FraudWarning {
        funding.warned(object.unwrap_or(id), at)?;
    } else if let Some(seen) = seen(event.happened) {
        // Money that went back already was never added, and other money than was asked for is not this. The
        // reconciliation reports both.
        let is_back = seen == Seen::Captured && event.returned == Some(Returned::All);
        let is_other = event.money.is_some_and(|money| {
            funding.is_for_other_money(seen, money.cents, money.is_usd.then_some("usd"))
        });
        if !(is_back || is_other) || funding.captured() {
            funding.saw(seen, event.failure_code.as_deref(), at)?;
        }
    }
    Ok(None)
}

impl Work<'_> {
    /// The money added to a balance that this is about. None for anything else.
    pub(super) async fn funding(&mut self) -> Result<Option<String>, Trouble> {
        let event = &self.delivery.event;
        let named = event.payment.as_ref();
        if let Some(id) = named.filter(|id| id.starts_with(FUNDED)) {
            return Ok(Some(id.clone()));
        }
        let of = [(&event.reference as _, Type::TEXT)];
        let rows = self.db.query(FIND, &of).await?;
        Ok(rows.first().map(|row| column(row, 0)).transpose()?)
    }

    pub(super) async fn funding_told(&mut self, id: &str) -> Result<Told, Trouble> {
        let stream = format!("{FUNDING_STREAM}{id}");
        let history = read_stream(self.db, &stream, MOST_EVENTS).await?;
        if !history_is_of(&history, "fundingId", id, |event| event.kind == QUOTED) {
            return Err(Refused.into());
        }
        let facts = history.iter().map(|it| (&*it.kind, &it.payload));
        let mut funding = Funding::of(facts)?;
        let delivery = self.delivery;
        let refund = decide(&mut funding, &delivery.event, (&delivery.id, &delivery.at))?;
        let version = history.last().map_or(0, |event| event.version);
        let decided = std::mem::take(&mut funding.decided);
        // A debit that failed could still be tried again until Stripe is asked to cancel it.
        let has_failed = decided.last().is_some_and(|(kind, _)| *kind == FAILED);
        self.failed = (has_failed && funding.is_bank()).then(|| funding.clone());
        self.add(&stream, version, decided).await?;
        count_again(self.db, id, &funding).await?;
        self.refunded = refund.map(|refund| Refunded {
            funding: id.to_owned(),
            refund,
        });
        Ok(DONE)
    }
}
