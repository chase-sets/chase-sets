//! A payment as its facts leave it, as far as a refund asks (`evolvePayment`), and the two
//! commands a refund gives it (`RequestPaymentRefund`, `RecordPaymentRefund`).
//!
//! Payments alone writes these facts. One in a shape it never writes is `Stop::Data`, so the
//! group stalls rather than refund from a history it cannot read.
use crate::{Data, Event, Refusal, Stop, cents, data, money, optional, rule, text, texts};
use chase_sets_projection_runner::{
    Fact, js,
    time::{self, Parsed},
};
use serde_json::{Value, json};

pub const RECORDED: &str = "payments.payment.creation-recorded.v1";
pub const CREATED: &str = "payments.payment-created";
pub const ATTACHED: &str = "payments.payment.provider-session-attached.v1";
pub const REJECTED: &str = "payments.payment.provider-rejected.v1";
pub const FAILED: &str = "payments.payment-failed";
pub const CANCELLED: &str = "payments.payment-cancelled";
pub const REFUND_REQUESTED: &str = "payments.payment-refund-requested";
pub const REFUNDED: &str = "payments.payment-refunded";
pub const DISPUTED: &str = "payments.payment-disputed";
/// Those that change nothing a refund asks of a payment.
pub const ASIDE: [&str; 8] = [
    "payments.payment-authorized",
    "payments.payment-dispute-evidence-submitted",
    "payments.payment-dispute-evidence-unavailable",
    "payments.payment-fraud-warning-received",
    "payments.payment-fraud-review-opened",
    "payments.payment-fraud-review-closed",
    "payments.payment-liability-shift-recorded",
    "payments.csat-outcome-fact.v1",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    ProviderPending,
    PendingConfirmation,
    Captured,
    Failed,
    Cancelled,
    PartiallyRefunded,
    Refunded,
    Disputed,
}

/// An open refund request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Request {
    pub refund: String,
    orders: Vec<String>,
    pub cents: i64,
    /// The part of it that goes back to the buyer's wallet balance.
    pub credit: i64,
}

impl Request {
    pub fn orders(&self) -> &[String] {
        &self.orders
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Issued {
    refund: Option<String>,
    reference: Option<String>,
    orders: Vec<String>,
    cents: i64,
    /// The part of it that went back to the buyer's wallet balance.
    credit: i64,
}

/// A refund that the processor holds of a payment.
#[derive(Debug, Clone, Copy)]
pub struct Held<'a> {
    pub reference: &'a str,
    /// The one it was asked for as, if it says so.
    pub refund: Option<&'a str>,
    pub cents: i64,
}

/// How a dispute ended. One in any other state is still open.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Verdict {
    Won,
    Lost,
}

/// A dispute as it was last reported.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Dispute {
    id: String,
    verdict: Option<Verdict>,
    /// What the bank would take or took back. Read only of one that is lost.
    cents: Option<i64>,
    /// In milliseconds, when it can be read as a time.
    at: Option<i64>,
    /// The bank only asks about the payment, and has taken nothing.
    is_inquiry: bool,
    /// The bank asked under this name at some time, whatever became of it.
    began_as_inquiry: bool,
}

/// `isDisputeInquiry`: a dispute told of in these words is a question of the bank's so far.
pub fn is_inquiry(message: &str) -> bool {
    message.starts_with("warning_")
}

pub const DISPUTE_OPEN: &str =
    "This payment is disputed, so it can only be refunded once the bank has decided the dispute.";
pub const DISPUTE_LOST: &str = "The bank returned this payment to the buyer when the dispute was lost, so it is not refunded again.";

#[derive(Debug, Clone, PartialEq)]
pub struct Payment {
    /// The fact it began with.
    root: Data,
    /// It was recorded before its session was made at Stripe.
    recorded: bool,
    attached: bool,
    pub status: Status,
    orders: Vec<String>,
    caps: Vec<(String, i64)>,
    amount: i64,
    credit: i64,
    /// What the processor charged.
    charged: i64,
    reference: Option<String>,
    pub captured: bool,
    refunded: i64,
    credit_refunded: i64,
    refunded_orders: Vec<(String, i64)>,
    requests: Vec<Request>,
    issued: Vec<Issued>,
    disputes: Vec<Dispute>,
}

/// What the bank gave back of a payment that was lost in a dispute.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Coverage {
    /// All of it, or all that refunds had left.
    Whole,
    Part,
    /// Nothing: no dispute of it was lost, one is still open, or it is not the order's.
    NotLost,
}

/// What a refund that was made is recorded with.
#[derive(Debug, Clone, Copy)]
pub struct Completed<'a> {
    /// None for one that nobody asked for here.
    pub refund: Option<&'a str>,
    pub orders: &'a [String],
    pub cents: i64,
    pub credit: i64,
    pub reference: &'a str,
    pub status: &'a str,
    pub at: &'a str,
}

pub fn stream(payment: &str) -> String {
    format!("payments.payment-{payment}")
}

fn amount(data: &Data, field: &str) -> Result<i64, Stop> {
    cents(text(data, field)?).ok_or(Stop::Data)
}

/// `amount` of a member that may be missing, which is then nothing.
fn amount_or_none(data: &Data, field: &str) -> Result<i64, Stop> {
    optional(data, field)?.map_or(Ok(0), |text| cents(text).ok_or(Stop::Data))
}

/// `normalizeOrderMoneyAmounts`: one amount for each order, in the order they are first named.
fn by_order(value: Option<&Value>) -> Result<Vec<(String, i64)>, Stop> {
    let mut amounts = Vec::new();
    let Some(value) = value.filter(|value| !value.is_null()) else {
        return Ok(amounts);
    };
    for entry in value.as_array().ok_or(Stop::Data)? {
        let entry = entry.as_object().ok_or(Stop::Data)?;
        let order = js::trim(text(entry, "orderId")?);
        if order.is_empty() {
            return Err(Stop::Data);
        }
        add(&mut amounts, order, amount(entry, "amount")?);
    }
    Ok(amounts)
}

fn add(amounts: &mut Vec<(String, i64)>, order: &str, cents: i64) {
    match amounts.iter_mut().find(|(id, _)| id == order) {
        Some((_, sum)) => *sum += cents,
        None => amounts.push((order.to_owned(), cents)),
    }
}

fn of(amounts: &[(String, i64)], order: &str) -> i64 {
    let found = amounts.iter().find(|(id, _)| id == order);
    found.map_or(0, |(_, cents)| *cents)
}

fn told(amounts: &[(String, i64)]) -> Result<Vec<Value>, Stop> {
    let tell =
        |(order, cents): &(String, i64)| Ok(json!({ "orderId": order, "amount": money(*cents)? }));
    amounts.iter().map(tell).collect()
}

/// None for a payment with no history.
pub fn fold(history: &[Fact]) -> Result<Option<Payment>, Stop> {
    let mut payment: Option<Payment> = None;
    for fact in history {
        let data = data(fact)?;
        match (fact.kind.as_str(), &mut payment) {
            (RECORDED, state @ None) => *state = Some(Payment::begun(data, true)?),
            (CREATED, state @ None) => *state = Some(Payment::begun(data, false)?),
            // A creation that was recorded first is told of again once it is attached.
            (CREATED, Some(payment)) if payment.recorded && payment.attached => {}
            (RECORDED | CREATED, Some(_)) | (_, None) => return Err(Stop::Data),
            (kind, Some(payment)) => payment.evolve(kind, data)?,
        }
    }
    Ok(payment)
}

impl Payment {
    fn begun(data: &Data, recorded: bool) -> Result<Self, Stop> {
        text(data, "paymentId")?;
        let reference = match recorded {
            true => None,
            false => optional(data, "processorPaymentReference")?.map(str::to_owned),
        };
        let amount = amount(data, "amount")?;
        Ok(Self {
            root: data.clone(),
            recorded,
            attached: false,
            status: match recorded {
                true => Status::ProviderPending,
                false => Status::PendingConfirmation,
            },
            orders: texts(data.get("orderIds"))?,
            caps: by_order(data.get("orderRefundCaps"))?,
            amount,
            credit: amount_or_none(data, "balanceCreditAmount")?,
            charged: match optional(data, "processorAmount")? {
                Some(charged) => cents(charged).ok_or(Stop::Data)?,
                None => amount,
            },
            reference,
            captured: false,
            refunded: 0,
            credit_refunded: 0,
            refunded_orders: Vec::new(),
            requests: Vec::new(),
            issued: Vec::new(),
            disputes: Vec::new(),
        })
    }

    pub fn evolve(&mut self, kind: &str, data: &Data) -> Result<(), Stop> {
        match kind {
            ATTACHED | REJECTED => {
                let own = text(data, "paymentId")? == self.id()?;
                if self.status != Status::ProviderPending || !own {
                    return Err(Stop::Data);
                }
                self.reference = optional(data, "processorPaymentReference")?.map(str::to_owned);
                self.attached = kind == ATTACHED;
                self.status = match self.attached {
                    true => Status::PendingConfirmation,
                    false => Status::Failed,
                };
            }
            crate::CAPTURED => {
                text(data, "capturedAt")?;
                self.captured = true;
                self.status = Status::Captured;
            }
            FAILED => self.status = Status::Failed,
            CANCELLED => self.status = Status::Cancelled,
            DISPUTED => {
                self.status = Status::Disputed;
                self.disputed(data)?;
            }
            REFUND_REQUESTED => {
                let refund = text(data, "refundId")?;
                if self.requested(refund).is_none() {
                    self.requests.push(Request {
                        refund: refund.to_owned(),
                        orders: texts(data.get("orderIds"))?,
                        cents: amount(data, "amount")?,
                        credit: amount_or_none(data, "balanceCreditRefundAmount")?,
                    });
                }
            }
            REFUNDED => self.returned(data)?,
            kind if ASIDE.contains(&kind) => {}
            _ => return Err(Stop::Data),
        }
        Ok(())
    }

    /// `withReportedDispute`: the newest report of each dispute counts. One from before the
    /// outcome never opens a decided dispute again.
    fn disputed(&mut self, data: &Data) -> Result<(), Stop> {
        let message = optional(data, "disputeMessage")?;
        let state = match optional(data, "disputeLifecycleState")? {
            Some(state) => state,
            None => match message {
                Some("won" | "warning_closed") => "won",
                Some("lost") => "lost",
                _ => "created",
            },
        };
        let at = match optional(data, "disputedAt")?.map(time::parse) {
            Some(Parsed::Ms(at)) => Some(at),
            Some(Parsed::Unknown) => return Err(Stop::Time),
            None | Some(Parsed::NaN) => None,
        };
        let is_inquiry = message.is_some_and(is_inquiry);
        let reported = Dispute {
            id: match optional(data, "providerDisputeId")? {
                Some(id) => id.to_owned(),
                None => format!("{}-dispute", text(data, "paymentId")?),
            },
            verdict: match state {
                "won" => Some(Verdict::Won),
                "lost" => Some(Verdict::Lost),
                _ => None,
            },
            cents: optional(data, "amount")?.and_then(cents),
            at,
            is_inquiry,
            began_as_inquiry: is_inquiry,
        };
        let known = self.disputes.iter_mut().find(|of| of.id == reported.id);
        let Some(known) = known else {
            self.disputes.push(reported);
            return Ok(());
        };
        let began_as_inquiry = known.began_as_inquiry || is_inquiry;
        let is_older = match (reported.at, known.at) {
            (Some(at), Some(known_at)) if at == known_at => {
                known.verdict.is_some() && reported.verdict.is_none()
            }
            (Some(at), Some(known_at)) => at < known_at,
            _ => false,
        };
        if !is_older {
            *known = reported;
        }
        known.began_as_inquiry = began_as_inquiry;
        Ok(())
    }

    /// `assertNoDisputeHoldsRefunds`: one that is won or withdrawn changes nothing. While the bank
    /// only asks, a refund may return all of the payment, and a part of it has to wait.
    fn undisputed(&self, refund: &str, cents: i64) -> Result<(), Refusal> {
        let open = |is_inquiry| {
            let mut all = self.disputes.iter();
            all.any(|of| of.verdict.is_none() && of.is_inquiry == is_inquiry)
        };
        let returns_all = cents == self.amount - self.refunded
            && self.requests.iter().all(|held| held.refund == refund);
        if open(false) || (open(true) && !returns_all) {
            return Err(Refusal::DisputeOpen);
        }
        let is_lost = |of: &Dispute| of.verdict == Some(Verdict::Lost);
        match self.disputes.iter().any(is_lost) {
            true => Err(Refusal::DisputeLost),
            false => Ok(()),
        }
    }

    /// `amountNotReturnedByLostDisputes`, in cents: what neither a refund nor the bank gave
    /// back to the buyer.
    pub fn not_returned(&self) -> Result<i64, Stop> {
        let lost = self.disputes.iter();
        let lost = lost.filter(|of| of.verdict == Some(Verdict::Lost));
        let mut left = self.amount - self.refunded;
        for dispute in lost {
            left -= dispute.cents.ok_or(Stop::Data)?;
        }
        Ok(left.max(0))
    }

    /// `readLostPaymentCoverage`, for one of its orders.
    pub fn coverage(&self, order: &str) -> Result<Coverage, Stop> {
        let is = |verdict| self.disputes.iter().any(|of| of.verdict == verdict);
        let is_lost = !is(None) && is(Some(Verdict::Lost));
        if !is_lost || !self.orders.iter().any(|id| id == order) {
            return Ok(Coverage::NotLost);
        }
        Ok(match self.not_returned()? {
            0 => Coverage::Whole,
            _ => Coverage::Part,
        })
    }

    fn returned(&mut self, data: &Data) -> Result<(), Stop> {
        let refund = optional(data, "refundId")?;
        // The two amounts are compared as they are written.
        self.status = match text(data, "refundedAmount")? == text(&self.root, "amount")? {
            true => Status::Refunded,
            false => Status::PartiallyRefunded,
        };
        self.refunded = amount(data, "refundedAmount")?;
        self.credit_refunded += amount_or_none(data, "balanceCreditRefundAmount")?;
        let totals = data.get("refundedOrderAmounts");
        if totals.is_some_and(|totals| !totals.is_null()) {
            self.refunded_orders = by_order(totals)?;
        } else {
            for (order, cents) in by_order(data.get("orderRefundAmounts"))? {
                add(&mut self.refunded_orders, &order, cents);
            }
        }
        self.requests
            .retain(|request| Some(request.refund.as_str()) != refund);
        self.issued.push(Issued {
            refund: refund.map(str::to_owned),
            reference: optional(data, "processorRefundReference")?.map(str::to_owned),
            orders: texts(data.get("orderIds"))?,
            cents: amount(data, "amount")?,
            credit: amount_or_none(data, "balanceCreditRefundAmount")?,
        });
        Ok(())
    }

    fn id(&self) -> Result<&str, Stop> {
        text(&self.root, "paymentId")
    }

    /// The open request of `refund`.
    pub fn requested(&self, refund: &str) -> Option<&Request> {
        self.requests
            .iter()
            .find(|request| request.refund == refund)
    }

    /// `refundableCapsForState`: a payment that names no caps holds each order to all of it.
    fn cap(&self, order: &str) -> i64 {
        match self.caps.is_empty() {
            false => of(&self.caps, order),
            true if self.orders.iter().any(|id| id == order) => self.amount,
            true => 0,
        }
    }

    /// `isOrderRefundedInFull`: whether completed refunds gave back all that `order` can be
    /// refunded.
    pub fn is_refunded_in_full(&self, order: &str) -> bool {
        let cap = self.cap(order);
        cap > 0 && of(&self.refunded_orders, order) >= cap
    }

    /// `remainingRefundableAmountForOrders`, in cents: less what open requests other than
    /// `refund`'s hold.
    pub fn remaining(&self, orders: &[String], refund: &str) -> i64 {
        let left = |order: &String| {
            let others = self.requests.iter().filter(|held| held.refund != refund);
            let held = others.filter(|held| held.orders.contains(order));
            let held: i64 = held.map(|held| held.cents).sum();
            (self.cap(order) - of(&self.refunded_orders, order) - held).max(0)
        };
        orders.iter().map(left).sum()
    }

    /// Whether a refund that the processor calls `reference` is recorded.
    pub fn is_issued_as(&self, reference: &str) -> bool {
        let mut references = self.issued.iter().map(|issued| issued.reference.as_deref());
        references.any(|of| of == Some(reference))
    }

    /// What the processor gives back for `refund`, in cents: all of it but what goes to a
    /// balance. None for one the payment does not know (`requestedRefundProcessorAmount`).
    pub fn processor_part(&self, refund: &str) -> Option<i64> {
        let asked = self.requested(refund).map(|of| of.cents - of.credit);
        asked.or_else(|| {
            let mut issued = self.issued.iter();
            let issued = issued.find(|of| of.refund.as_deref() == Some(refund));
            issued.map(|of| of.cents - of.credit)
        })
    }

    /// Whether every refund that the processor holds is on record: as one that was issued and is
    /// known by its reference, or as one that was asked for under its id, but not as `but`. Each
    /// record answers for one of the same amount (`everyProcessorRefundIsRecorded`).
    pub fn knows_all(&self, held: &[Held<'_>], but: &str) -> bool {
        let mut issued: Vec<&Issued> = self.issued.iter().collect();
        let mut open: Vec<&Request> = self.requests.iter().collect();
        open.retain(|asked| asked.refund != but);
        // References come first, so that an id never takes the record another refund is known by.
        let mut others = held.to_vec();
        others.retain(|held| {
            let known = issued.iter().position(|of| {
                of.reference.as_deref() == Some(held.reference)
                    && of.cents - of.credit == held.cents
            });
            known.map(|at| issued.remove(at)).is_none()
        });
        others.iter().all(|held| {
            let Some(id) = held.refund else {
                return false;
            };
            let known = issued.iter().position(|of| {
                of.reference.is_none()
                    && of.refund.as_deref() == Some(id)
                    && of.cents - of.credit == held.cents
            });
            if let Some(at) = known {
                issued.remove(at);
                return true;
            }
            let asked = open
                .iter()
                .position(|of| of.refund == id && of.cents - of.credit == held.cents);
            asked.map(|at| open.remove(at)).is_some()
        })
    }

    /// What the processor has given back of it, in cents.
    pub fn returned_by_processor(&self) -> i64 {
        self.refunded - self.credit_refunded
    }

    /// `disputeTookNothingAfterFullRefund`, for a processor that says it withdrew nothing: the
    /// dispute began as an inquiry, and all of the payment is refunded or on its way to be.
    pub fn was_refunded_before(&self, dispute: &str) -> bool {
        let asked = |of: &Dispute| of.id == dispute && of.began_as_inquiry;
        let on_the_way: i64 = self.requests.iter().map(|request| request.cents).sum();
        self.disputes.iter().any(asked) && self.refunded + on_the_way >= self.amount
    }

    /// What has not been given back of it, in cents, whatever open requests hold.
    pub fn left(&self) -> i64 {
        self.amount - self.refunded
    }

    /// The other open refunds of these orders.
    pub fn holding(&self, orders: &[String], refund: &str) -> Vec<&str> {
        let others = self.requests.iter().filter(|held| held.refund != refund);
        others
            .filter(|held| held.orders.iter().any(|order| orders.contains(order)))
            .map(|held| held.refund.as_str())
            .collect()
    }

    /// `balanceCreditPartOfRefund`: Stripe returns what it charged first.
    fn credit_part(&self, cents: i64, refund: &str) -> i64 {
        let others = self.requests.iter().filter(|held| held.refund != refund);
        let planned: i64 = others.map(|held| held.cents - held.credit).sum();
        let taken = self.refunded - self.credit_refunded + planned;
        (cents - (self.charged - taken).max(0)).max(0)
    }

    /// `RequestPaymentRefund`. None when `refund` is requested already.
    pub fn request(
        &self,
        refund: &str,
        orders: &[String],
        cents: i64,
        at: &str,
    ) -> Result<Option<Event>, Refusal> {
        rule(
            matches!(
                self.status,
                Status::Captured | Status::PartiallyRefunded | Status::Disputed
            ),
            "Only captured payments can be refunded.",
        )?;
        rule(cents > 0, "Refund amount must be greater than zero.")?;
        self.undisputed(refund, cents)?;
        self.owns(orders)?;
        if let Some(held) = self.requested(refund) {
            rule(
                held.orders == orders && held.cents == cents,
                "Refund request does not match the existing payment refund request.",
            )?;
            return Ok(None);
        }
        let open: i64 = self.requests.iter().map(|held| held.cents).sum();
        rule(
            cents <= self.amount - self.refunded - open,
            "Refund amount cannot exceed the remaining refundable payment amount.",
        )?;
        rule(
            cents <= self.remaining(orders, refund),
            "Refund amount cannot exceed the remaining refundable order amount.",
        )?;
        let credit = self.credit_part(cents, refund);
        let planned: i64 = self.requests.iter().map(|held| held.credit).sum();
        rule(
            credit == 0 || credit <= self.credit - self.credit_refunded - planned,
            "Refund would return more wallet balance than the payment has left to return; operator review required.",
        )?;
        let mut fact = json!({
            "paymentId": self.id()?,
            "refundId": refund,
            "orderIds": orders,
            "amount": money(cents)?,
            "requestedAt": at,
        });
        if credit > 0 {
            fact["balanceCreditRefundAmount"] = money(credit)?.into();
        }
        Ok(Some((REFUND_REQUESTED, fact)))
    }

    /// `RecordPaymentRefund`. None when it is recorded.
    pub fn refund(&self, done: Completed<'_>) -> Result<Option<Event>, Refusal> {
        rule(
            matches!(
                self.status,
                Status::Captured | Status::PartiallyRefunded | Status::Refunded | Status::Disputed
            ),
            "Only captured payments can be refunded.",
        )?;
        rule(done.cents > 0, "Refund amount must be greater than zero.")?;
        self.owns(done.orders)?;
        let issued = self.issued.iter().find(|issued| {
            (done.refund.is_some() && issued.refund.as_deref() == done.refund)
                || issued.reference.as_deref() == Some(done.reference)
        });
        if let Some(issued) = issued {
            rule(
                issued.orders == done.orders && issued.cents == done.cents,
                "Refund provider update does not match the existing issued refund.",
            )?;
            return Ok(None);
        }
        let refunded = self.refunded + done.cents;
        rule(
            refunded <= self.amount,
            "Refunded amount cannot exceed the captured payment amount.",
        )?;
        rule(
            done.credit <= done.cents,
            "Wallet balance refund cannot exceed the refund amount.",
        )?;
        rule(
            done.credit <= self.credit - self.credit_refunded,
            "Wallet balance refund cannot exceed the wallet balance applied to the payment.",
        )?;
        let planned = done.refund.and_then(|refund| self.requested(refund));
        let planned = planned.map_or(0, |held| held.credit);
        rule(
            done.credit == 0 || done.credit == planned,
            "Wallet balance refund does not match the refund request.",
        )?;
        let shares = self.allocate(done.orders, done.cents)?;
        let mut totals = self.refunded_orders.clone();
        for (order, cents) in &shares {
            add(&mut totals, order, *cents);
        }
        let mut fact = json!({
            "paymentId": self.id()?,
            "refundId": done.refund,
            "orderIds": done.orders,
            "buyerAccountId": text(&self.root, "buyerAccountId")?,
            "amount": money(done.cents)?,
            "refundedAmount": money(refunded)?,
            "orderRefundAmounts": told(&shares)?,
            "refundedOrderAmounts": told(&totals)?,
            "orderRefundCaps": told(&self.caps)?,
            "currencyCode": text(&self.root, "currencyCode")?,
            "processorName": text(&self.root, "processorName")?,
            "processorPaymentReference": self.reference,
            "sellerPayouts": self.payouts(done.orders)?,
            "processorRefundReference": done.reference,
            "processorStatus": done.status,
            "refundedAt": done.at,
        });
        if done.credit > 0 {
            fact["balanceCreditRefundAmount"] = money(done.credit)?.into();
        }
        Ok(Some((REFUNDED, fact)))
    }

    fn owns(&self, orders: &[String]) -> Result<(), Refusal> {
        rule(
            !orders.is_empty(),
            "Payments must include at least one order.",
        )?;
        rule(
            orders.iter().all(|order| self.orders.contains(order)),
            "Refund order must belong to the payment.",
        )
    }

    /// `allocateRefundAmountToOrders`.
    fn allocate(&self, orders: &[String], cents: i64) -> Result<Vec<(String, i64)>, Refusal> {
        let mut left = cents;
        let mut shares = Vec::new();
        for order in orders {
            let room = (self.cap(order) - of(&self.refunded_orders, order)).max(0);
            let share = left.min(room);
            if share > 0 {
                shares.push((order.clone(), share));
                left -= share;
            }
        }
        rule(
            left == 0,
            "Refund amount cannot exceed the remaining refundable order amount.",
        )?;
        Ok(shares)
    }

    /// `filterSellerPayoutsForOrders`.
    fn payouts(&self, orders: &[String]) -> Result<Vec<Value>, Stop> {
        let Some(payouts) = self.root.get("sellerPayouts").filter(|of| !of.is_null()) else {
            return Ok(Vec::new());
        };
        let mut kept = Vec::new();
        for payout in payouts.as_array().ok_or(Stop::Data)? {
            let order = text(payout.as_object().ok_or(Stop::Data)?, "orderId")?;
            if orders.iter().any(|id| id == order) {
                kept.push(payout.clone());
            }
        }
        Ok(kept)
    }
}
