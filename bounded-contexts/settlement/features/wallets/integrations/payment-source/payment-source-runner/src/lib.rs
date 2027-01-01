//! The leased Settlement payment input projection replay pass, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, readiness or
//! serving change. A stored payment or refund fact becomes the statements of the
//! incumbent `buildSettlementPaymentInputProjectionHandlers`, and the money it
//! moves: a capture spends the buyer's wallet credit and credits each seller, a
//! refund or dispute debits them, and a refund the platform pays for consumes the
//! protection reserve. See the README for what it does not cover.
use chase_sets_projection_runner::{
    Cascades, Fact, Replay, js,
    time::{self, Parsed},
};
use chase_sets_settlement_account_risk_runner::sql::REVIEW_REFRESH;
pub use chase_sets_settlement_fulfillment_source_runner::{Statement, Stop};
use chase_sets_settlement_fulfillment_source_runner::{
    bind,
    wallet::{Capture, Moved, Posting, Prepaid, Proceeds, amount, signed_cents},
};
use liability::Allocation;
use serde_json::{Map, Value, json};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

pub mod liability;
#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod sql;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "settlement.payment-input-projection";
pub const PROJECTION: &str = "settlement-payment-input-projection";
pub const CHECKPOINT: &str = "settlement-payment-input-projection:payments:v3";
pub const LEASE: &str = "projection-group:settlement.settlement-payment-input-projection";
pub const CREATED: &str = "payments.payment-created";
pub const AUTHORIZED: &str = "payments.payment-authorized";
pub const CAPTURED: &str = "payments.payment-captured";
pub const FAILED: &str = "payments.payment-failed";
pub const CANCELLED: &str = "payments.payment-cancelled";
pub const REFUNDED: &str = "payments.payment-refunded";
pub const DISPUTED: &str = "payments.payment-disputed";
pub const REFUND_REQUESTED: &str = "payments.refund-requested";
pub const REFUND_ISSUED: &str = "payments.refund-issued";
pub const REFUND_FAILED: &str = "payments.refund-failed";
/// The manifest subscription's order, which the event page binds.
pub const EVENT_TYPES: [&str; 10] = [
    CREATED,
    AUTHORIZED,
    CAPTURED,
    FAILED,
    CANCELLED,
    REFUNDED,
    DISPUTED,
    REFUND_REQUESTED,
    REFUND_ISSUED,
    REFUND_FAILED,
];
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &[
    "settlement_payment_sources",
    "settlement_refund_sources",
    "settlement_protection_reserve_facts",
    "settlement_refund_liability_allocations",
];
/// `AUTHENTICITY_FEE_PLATFORM_ACCOUNT_ID`.
const FEE_ACCOUNT: &str = "acc_platform_authenticity_fee_revenue";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "payments",
    target: "settlement",
    version: 3,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "settlement payment source mutation rejected",
    interrupted: "settlement payment source transaction interrupted",
};

/// The incumbent's step for a stored fact.
pub enum Step<'a> {
    Rows(Vec<Statement>),
    /// A fact that moves money once its row is written.
    Payment(Payment<'a>),
}

/// The incumbent's step for a handled fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Step<'_>>, Stop> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let update = |sql, names: &[&str]| {
        let mut values = named(data, names)?;
        values.push(Some(row.version.to_string()));
        Ok(Step::Rows(vec![Statement { sql, values }]))
    };
    Ok(Some(match kind {
        CREATED => Step::Rows(created(row, data)?),
        AUTHORIZED => update(
            sql::AUTHORIZED,
            &["paymentId", "processorStatus", "authorizedAt"],
        )?,
        REFUND_REQUESTED => Step::Rows(refund_requested(row, data)?),
        REFUND_ISSUED => update(
            sql::REFUND_ISSUED,
            &[
                "refundId",
                "processorStatus",
                "processorRefundReference",
                "issuedAt",
            ],
        )?,
        REFUND_FAILED => update(
            sql::REFUND_FAILED,
            &[
                "refundId",
                "processorStatus",
                "failureCode",
                "failureMessage",
                "failedAt",
            ],
        )?,
        _ => Step::Payment(Payment {
            event: row,
            data,
            id: data
                .get("paymentId")
                .and_then(Value::as_str)
                .ok_or(Stop::Data)?,
        }),
    }))
}

/// The payment's row, its orders' trust signals and its sellers' countable
/// reviews.
fn created(row: &Fact, data: &Map<String, Value>) -> Result<Vec<Statement>, Stop> {
    let payouts = payouts(data.get("sellerPayouts"))?;
    let stored = Value::Array(payouts.iter().map(|payout| payout.stored.clone()).collect());
    let processor = member(data, "processorAmount").or(member(data, "amount"));
    let mut values = named(data, &["paymentId", "buyerAccountId"])?;
    values.extend([
        data.get("orderIds").map(js::stringify),
        Some(js::stringify(&stored)),
        bind(data.get("amount"))?,
        or_zero(data, "balanceCreditAmount")?,
        bind(processor)?,
    ]);
    values.extend(named(
        data,
        &[
            "currencyCode",
            "processorName",
            "processorPaymentReference",
            "processorStatus",
            "createdAt",
        ],
    )?);
    values.push(Some(row.version.to_string()));
    let mut statements = vec![Statement {
        sql: sql::CREATED,
        values,
    }];
    let eligible = signed(processor)? > 0 && signed(member(data, "marketplaceSalesFeeAmount"))? > 0;
    let at = bind(data.get("createdAt"))?;
    for payout in &payouts {
        statements.push(Statement {
            sql: sql::TRUST,
            values: vec![
                Some(payout.order.clone()),
                Some(payout.seller.clone()),
                Some(eligible.to_string()),
                at.clone(),
            ],
        });
    }
    for (index, payout) in payouts.iter().enumerate() {
        let seller = &payout.seller;
        if payouts[..index].iter().all(|seen| seen.seller != *seller) {
            statements.push(Statement {
                sql: REVIEW_REFRESH,
                values: vec![Some(seller.clone()), at.clone()],
            });
        }
    }
    Ok(statements)
}

/// Who funds the refund, when its authorization says, and the refund's row.
fn refund_requested(row: &Fact, data: &Map<String, Value>) -> Result<Vec<Statement>, Stop> {
    let mut statements = Vec::new();
    let version = Some(row.version.to_string());
    let causation = data.get("causation").and_then(Value::as_object);
    let allocation = causation
        .and_then(|causation| causation.get("allocation"))
        .and_then(Value::as_object);
    if let (Some(causation), Some(allocation)) = (causation, allocation)
        && truthy(data.get("refundId"))
        && truthy(causation.get("remedyId"))
        && truthy(allocation.get("fundingKind"))
    {
        statements.push(Statement {
            sql: sql::ALLOCATED,
            values: vec![
                bind(data.get("refundId"))?,
                bind(data.get("paymentId"))?,
                bind(causation.get("remedyId"))?,
                bind(causation.get("coverageId"))?,
                bind(allocation.get("currencyCode"))?.or(Some("usd".into())),
                or_zero(allocation, "sellerFundedAmount")?,
                or_zero(allocation, "platformFundedAmount")?,
                bind(allocation.get("fundingKind"))?,
                Some(row.occurred_at.clone()),
                version.clone(),
            ],
        });
    }
    let mut values = named(data, &["refundId", "paymentId"])?;
    values.push(data.get("orderIds").map(js::stringify));
    values.extend(named(
        data,
        &[
            "amount",
            "currencyCode",
            "reason",
            "processorName",
            "requestedAt",
        ],
    )?);
    values.push(version);
    statements.push(Statement {
        sql: sql::REFUND_REQUESTED,
        values,
    });
    Ok(statements)
}

/// What a payment promised one seller for one order
/// (`normalizeSellerPayoutComponents`). Amounts are cents.
#[derive(Clone, Debug, PartialEq)]
pub struct Payout {
    pub order: String,
    pub seller: String,
    net: i64,
    shipping: i64,
    protection: i64,
    allowance: i64,
    overage: i64,
    worth: i64,
    /// The normalized component, whose members keep their text.
    stored: Value,
}

/// The payouts of a list, without a component that names no order or seller.
pub fn payouts(value: Option<&Value>) -> Result<Vec<Payout>, Stop> {
    let components = value.and_then(Value::as_array).into_iter().flatten();
    let mut payouts = Vec::new();
    for component in components.filter_map(Value::as_object) {
        let text = |name: &str| component.get(name).and_then(Value::as_str);
        let (Some(order), Some(seller)) = (text("orderId"), text("sellerAccountId")) else {
            continue;
        };
        let or = |name: &str, default: Value| member(component, name).cloned().unwrap_or(default);
        let money = |name: &str| or(name, "0.00".into());
        let lines = component.get("marketplaceSalesFeeLines");
        let allowance = money("shippingAllowanceAmount");
        let stored = json!({
            "orderId": order,
            "sellerAccountId": seller,
            "marketplaceSalesFeeAmount": money("marketplaceSalesFeeAmount"),
            "marketplaceSalesFeeLines": lines.filter(|lines| lines.is_array()).unwrap_or(&json!([])),
            "sellerItemNetAmount": money("sellerItemNetAmount"),
            "sellerShippingPayoutAmount": or("sellerShippingPayoutAmount", allowance.clone()),
            "shippingAllowanceAmount": allowance,
            "protectionAmount": money("protectionAmount"),
            "protectionAllowanceAmount": money("protectionAllowanceAmount"),
            "protectionOverageAmount": money("protectionOverageAmount"),
            "sellerPayoutAmount": money("sellerPayoutAmount"),
        });
        let payout = Payout {
            order: order.into(),
            seller: seller.into(),
            net: cents(&stored["sellerItemNetAmount"])?,
            shipping: cents(&stored["sellerShippingPayoutAmount"])?,
            protection: cents(&stored["protectionAmount"])?,
            allowance: cents(&stored["protectionAllowanceAmount"])?,
            overage: cents(&stored["protectionOverageAmount"])?,
            worth: cents(&stored["sellerPayoutAmount"])?,
            stored,
        };
        let funded = payout.allowance + payout.overage == payout.protection;
        let covered = payout.allowance <= payout.net;
        let reconciled = payout.net - payout.allowance + payout.shipping == payout.worth;
        if !(funded && covered && reconciled) {
            return Err(Stop::Poison);
        }
        payouts.push(payout);
    }
    Ok(payouts)
}

impl Payout {
    /// `assertMarketplaceSalesFeeBreakdown`: the fee lines, when there are any,
    /// reproduce the fee and what is left for the seller.
    fn fee_reproduced(&self) -> Result<(), Stop> {
        let lines = self.stored["marketplaceSalesFeeLines"].as_array();
        let lines = lines.map_or(&[][..], Vec::as_slice);
        if lines.is_empty() {
            return Ok(());
        }
        let whole = |value: &Value, within: std::ops::RangeInclusive<f64>| {
            let number = value.as_f64().ok_or(Stop::Poison)?;
            if number.fract() == 0.0 && within.contains(&number) {
                Ok(number as i128)
            } else {
                Err(Stop::Poison)
            }
        };
        let (mut total, mut gross) = (0_i128, 0_i128);
        for line in lines {
            let quantity = whole(&line["quantity"], 1.0..=f64::MAX)?;
            let bps = whole(&line["marketplaceSalesFeePercentageBps"], 0.0..=10_000.0)?;
            let price = cents(&line["unitPriceAmount"])?;
            let percentage = (i128::from(price) * bps + 9_999) / 10_000;
            let fixed = cents(&line["marketplaceSalesFeeFixedAmount"])?;
            // The percentage is never more than the price.
            let uncapped = percentage as i64 + fixed;
            amount(uncapped)?;
            // A line without the member has no cap to read, which is not a null one.
            let unit = match line.get("marketplaceSalesFeeCapAmount") {
                Some(Value::Null) => uncapped,
                Some(cap) => uncapped.min(cents(cap)?),
                None => return Err(Stop::Poison),
            };
            let times = |cents: i64| i128::from(cents).checked_mul(quantity).ok_or(Stop::Poison);
            let charged = cents(&line["marketplaceSalesFeeTotalAmount"])?;
            if unit != cents(&line["marketplaceSalesFeeUnitAmount"])?
                || times(unit)? != i128::from(charged)
            {
                return Err(Stop::Poison);
            }
            total += i128::from(charged);
            gross = gross.checked_add(times(price)?).ok_or(Stop::Poison)?;
        }
        let fee = cents(&self.stored["marketplaceSalesFeeAmount"])?;
        if total == i128::from(fee) && gross - total == i128::from(self.net) {
            Ok(())
        } else {
            Err(Stop::Poison)
        }
    }
}

/// One wallet command a fact gives.
#[derive(Clone, Debug, PartialEq)]
pub enum Move<'a> {
    Post(Posting<'a>),
    Capture {
        account: &'a str,
        capture: Capture<'a>,
    },
    Release {
        account: String,
        hold: String,
        reason: &'static str,
        at: &'a Value,
    },
    /// Wallet balance the payment applied, which this refund returns.
    Return {
        account: &'a str,
        payment: &'a str,
        refund: &'a str,
        cents: i64,
        at: &'a Value,
    },
}

/// A payment fact that moves money.
#[derive(Clone, Copy)]
pub struct Payment<'a> {
    pub event: &'a Fact,
    data: &'a Map<String, Value>,
    id: &'a str,
}

impl<'a> Payment<'a> {
    fn update(&self, sql: &'static str, names: &[&str]) -> Result<Statement, Stop> {
        let mut values = named(self.data, names)?;
        values.push(Some(self.event.version.to_string()));
        Ok(Statement { sql, values })
    }

    /// A read keyed by the payment.
    pub fn keyed(&self, sql: &'static str) -> Statement {
        let values = vec![Some(self.id.into())];
        Statement { sql, values }
    }

    /// The row a capture, a failure, a cancellation or a dispute updates.
    pub fn row(&self) -> Result<Statement, Stop> {
        match self.event.kind.as_str() {
            CAPTURED => self.update(
                sql::CAPTURED,
                &["paymentId", "processorStatus", "capturedAt"],
            ),
            FAILED => self.update(
                sql::FAILED,
                &[
                    "paymentId",
                    "processorStatus",
                    "failureCode",
                    "failureMessage",
                    "failedAt",
                ],
            ),
            CANCELLED => self.update(sql::CANCELLED, &["paymentId", "cancelledAt"]),
            DISPUTED => self.update(
                sql::DISPUTED,
                &[
                    "paymentId",
                    "processorStatus",
                    "disputeStatus",
                    "disputeMessage",
                    "disputedAt",
                ],
            ),
            _ => Err(Stop::Data),
        }
    }

    /// The payouts a capture credits.
    pub fn payouts(&self) -> Result<Vec<Payout>, Stop> {
        payouts(self.data.get("sellerPayouts"))
    }

    /// `debitAppliedBalanceCredit`, `releaseBalanceCreditHold`,
    /// `creditSellerPayouts` and `creditAuthenticityFee`.
    pub fn captured(&self, payouts: &'a [Payout]) -> Result<Vec<Move<'a>>, Stop> {
        let at = self.data.get("capturedAt");
        let dollars = || match member(self.data, "currencyCode") {
            None => Ok(()),
            currency => usd(currency),
        };
        // An available entry for the payment itself. Its amount cannot be negative, and
        // a debit spends first what the payment's own hold reserved.
        let entry = |account: String, entry: &str, kind, credit, cents, description| {
            dollars()?;
            if cents < 0 {
                return Err(Stop::Poison);
            }
            Ok(Move::Post(Posting {
                account,
                entry: format!("{entry}_{}", self.id),
                kind,
                credit,
                cents,
                pending: false,
                order: None,
                payment: Some(self.id.into()),
                description: format!("{description} payment {}", self.id),
                // The payment is captured, so its debit is recorded whatever is left:
                // the buyer owes what a hold that lapsed no longer covers.
                overdraw: !credit,
                prepaid: if credit {
                    Prepaid::Untouched
                } else {
                    Prepaid::Hold(self.hold())
                },
                at: Some(posted(at)?),
            }))
        };
        let mut moves = Vec::new();
        let buyer = self.data.get("buyerAccountId");
        let applied = signed(member(self.data, "balanceCreditAmount"))?;
        if applied != 0 {
            moves.push(entry(
                buyer.and_then(Value::as_str).ok_or(Stop::Data)?.into(),
                "led_balance_credit",
                "platform-purchase",
                false,
                applied,
                "Applied wallet balance to",
            )?);
        }
        moves.extend(self.released(buyer, applied, "payment-captured", "capturedAt")?);
        for payout in payouts {
            payout.fee_reproduced()?;
            dollars()?;
            for (proceeds, cents) in [
                (Proceeds::Sale, payout.net - payout.allowance),
                (Proceeds::Rebate, payout.shipping),
            ] {
                moves.push(Move::Capture {
                    account: &payout.seller,
                    capture: Capture {
                        proceeds,
                        cents,
                        order: &payout.order,
                        payment: self.id,
                        at,
                    },
                });
            }
        }
        let fee = signed(member(self.data, "authenticityFeeAmount"))?;
        if fee != 0 {
            moves.push(entry(
                FEE_ACCOUNT.into(),
                "led_authenticity_fee",
                "authenticity-fee",
                true,
                fee,
                "Authenticity check fee for",
            )?);
        }
        Ok(moves)
    }

    /// The reservation a failed payment gives back.
    pub fn failed(&self) -> Result<Option<Move<'a>>, Stop> {
        let credit = signed(member(self.data, "balanceCreditAmount"))?;
        let buyer = self.data.get("buyerAccountId");
        self.released(buyer, credit, "payment-failed", "failedAt")
    }

    /// The reservation a cancelled payment gives back, from its row as it stood.
    pub fn cancelled(&self, row: Option<&Map<String, Value>>) -> Result<Option<Move<'a>>, Stop> {
        let Some(row) = row else {
            return Ok(None);
        };
        let credit = signed(member(row, "balance_credit_amount"))?;
        let buyer = row.get("buyer_account_id");
        self.released(buyer, credit, "payment-cancelled", "cancelledAt")
    }

    fn released(
        &self,
        buyer: Option<&Value>,
        credit: i64,
        reason: &'static str,
        at: &str,
    ) -> Result<Option<Move<'a>>, Stop> {
        if credit <= 0 {
            return Ok(None);
        }
        Ok(Some(Move::Release {
            account: buyer.and_then(Value::as_str).ok_or(Stop::Data)?.into(),
            hold: self.hold(),
            reason,
            at: posted(self.data.get(at))?,
        }))
    }

    /// `balanceCreditHoldId`.
    fn hold(&self) -> String {
        format!("hold_balance_credit_{}", self.id)
    }

    fn contribution_id(&self, payout: &Payout) -> String {
        format!("protection_contribution_{}_{}", self.id, payout.order)
    }

    /// An order's contribution to the protection reserve, unless it makes none.
    pub fn contribution(&self, payout: &Payout) -> Result<Option<Statement>, Stop> {
        if payout.protection == 0 {
            return Ok(None);
        }
        let share = |name: &str| bind(payout.stored.get(name));
        Ok(Some(Statement {
            sql: sql::CONTRIBUTION,
            values: vec![
                Some(self.contribution_id(payout)),
                Some(payout.order.clone()),
                Some(self.id.into()),
                Some(self.event.version.to_string()),
                share("protectionAmount")?,
                share("protectionAllowanceAmount")?,
                share("protectionOverageAmount")?,
                bind(self.data.get("capturedAt"))?,
            ],
        }))
    }

    pub fn contributed(&self, payout: &Payout) -> Statement {
        let key = [self.contribution_id(payout), payout.order.clone()];
        Statement {
            sql: sql::CONTRIBUTED,
            values: key.map(Some).into(),
        }
    }

    /// The contributions that kept this one out have to be this one.
    pub fn same_contribution(
        &self,
        payout: &Payout,
        rows: &[Map<String, Value>],
    ) -> Result<(), Stop> {
        let [row] = rows else {
            return Err(Stop::Poison);
        };
        let of = |name: &str| row.get(name).unwrap_or(&Value::Null);
        let instant = |at: Option<&Value>| at.and_then(Value::as_str).map(time::parse);
        let captured = instant(self.data.get("capturedAt")).ok_or(Stop::Data)?;
        if captured == Parsed::Unknown {
            return Err(Stop::Time);
        }
        let same = *of("fact_id") == self.contribution_id(payout)
            && of("fact_kind") == "contribution"
            && *of("order_id") == payout.order
            && of("payment_id") == self.id
            && *of("payment_stream_version") == self.event.version
            && cents(of("protection_amount"))? == payout.protection
            && cents(of("allowance_amount"))? == payout.allowance
            && cents(of("overage_amount"))? == payout.overage
            && captured != Parsed::NaN
            && instant(row.get("recorded_at")) == Some(captured);
        if same { Ok(()) } else { Err(Stop::Poison) }
    }

    /// What `postSellerDisputeLedgerEntries` posts by, for what the payment's row says
    /// it was worth and promised. None for an inquiry that is still open.
    pub fn dispute(&self, source: &Source) -> Result<Option<Dispute>, Stop> {
        // The payment was refunded in full before its inquiry became a dispute. Its sellers paid for
        // the refund, and the processor took nothing more.
        let took_nothing = self.data.get("fundsWithdrawn") == Some(&Value::Bool(false));
        let is_released = took_nothing || self.dispute_released()?;
        let is_inquiry = self.is_inquiry()?;
        if is_inquiry && !is_released {
            return Ok(None);
        }
        let shares = prorated(self.data.get("amount"), source.paid(self), &source.payouts)?;
        let id = match member(self.data, "providerDisputeId") {
            None => self.id,
            Some(id) => id.as_str().ok_or(Stop::Poison)?,
        };
        Ok(Some(Dispute {
            id: ledger_part(id),
            takes_nothing: is_inquiry || took_nothing,
            is_released,
            at: self.data.get("disputedAt").cloned().unwrap_or_default(),
            shares,
        }))
    }

    /// The postings of a dispute that takes its shares from the sellers.
    pub fn disputed(&self, payouts: &[Payout], dispute: &Dispute) -> Result<Vec<Move<'a>>, Stop> {
        let mut moves = Vec::new();
        for (payout, cents) in owed(payouts, &dispute.shares) {
            usd(self.data.get("currencyCode"))?;
            let entry = |entry, credit, description| -> Result<_, Stop> {
                Ok(Move::Post(Posting {
                    account: payout.seller.clone(),
                    entry,
                    kind: "adjustment",
                    credit,
                    cents,
                    pending: false,
                    order: Some(payout.order.clone()),
                    payment: Some(self.id.into()),
                    description: format!("{description} for payment {}", self.id),
                    overdraw: !credit,
                    prepaid: Prepaid::Untouched,
                    at: Some(posted(self.data.get("disputedAt"))?),
                }))
            };
            moves.push(entry(dispute.debit(payout), false, "Chargeback clawback")?);
            if dispute.is_released {
                let released = "Chargeback hold released";
                moves.push(entry(dispute.release(payout), true, released)?);
            }
        }
        Ok(moves)
    }

    /// `isDisputeInquiry`: a bank's question before a dispute, for which the processor
    /// withdraws nothing. It closes, or becomes a dispute of the same id.
    fn is_inquiry(&self) -> Result<bool, Stop> {
        let Some(message) = member(self.data, "disputeMessage") else {
            return Ok(false);
        };
        let message = message.as_str().ok_or(Stop::Poison)?;
        Ok(js::trim(message).to_lowercase().starts_with("warning_"))
    }

    /// `shouldReleaseDisputeHold`.
    fn dispute_released(&self) -> Result<bool, Stop> {
        let lifecycle = self.data.get("disputeLifecycleState");
        match lifecycle.and_then(Value::as_str) {
            Some("won") => return Ok(true),
            Some("lost") => return Ok(false),
            _ => {}
        }
        let lower = |name: &str| match member(self.data, name) {
            None => Ok(String::new()),
            Some(Value::String(text)) => Ok(text.to_lowercase()),
            Some(_) => Err(Stop::Poison),
        };
        let (status, message) = (lower("disputeStatus")?, lower("disputeMessage")?);
        Ok(status.contains("closed") && ["won", "warning_closed"].contains(&message.as_str()))
    }
}

/// A dispute that moves its sellers' money, or one that takes nothing and may give some back.
#[derive(Clone, Debug, PartialEq)]
pub struct Dispute {
    /// The part of its entries' names that says which it is.
    id: String,
    /// An inquiry, or a dispute the processor withdrew nothing for. What was taken for one all
    /// the same is in its sellers' wallets, and only that is given back.
    takes_nothing: bool,
    /// Its sellers get back what it took.
    pub is_released: bool,
    /// Its `disputedAt`.
    at: Value,
    /// What each payout gives back of the disputed amount, in cents.
    pub shares: Vec<i64>,
}

impl Dispute {
    /// The entry that takes a payout's share from its seller.
    pub fn debit(&self, payout: &Payout) -> String {
        format!("led_chargeback_{}_{}", self.id, ledger_part(&payout.order))
    }

    /// What a release gives back for a payout, in cents: what `debit` took, since reports of one
    /// dispute can name different amounts. Without a debit it is the payout's share, and
    /// nothing for one that takes nothing.
    pub fn given_back(&self, share: i64, debit: Option<Moved>) -> Result<i64, Stop> {
        let Some(debit) = debit else {
            return Ok(if self.takes_nothing { 0 } else { share });
        };
        // A debit from after this report is the real dispute's, which a late one does not end.
        if self.takes_nothing && is_later(&debit.at, &self.at)? {
            return Ok(0);
        }
        Ok(debit.cents)
    }

    /// The entry that gives it back.
    fn release(&self, payout: &Payout) -> String {
        let order = ledger_part(&payout.order);
        format!("led_chargeback_release_{}_{order}", self.id)
    }
}

/// What a payment's row says it was worth, and what its sellers were promised.
#[derive(Clone, Debug, PartialEq)]
pub struct Source {
    paid: Option<Value>,
    pub payouts: Vec<Payout>,
}

impl Source {
    /// The fact's own payouts come before the row's.
    pub fn read(payment: &Payment<'_>, row: Option<&Map<String, Value>>) -> Result<Self, Stop> {
        let stored = row.and_then(|row| row.get("seller_payouts"));
        Ok(Self {
            paid: row.and_then(|row| member(row, "amount")).cloned(),
            payouts: payouts(member(payment.data, "sellerPayouts").or(stored))?,
        })
    }

    /// The payment's amount, which without a row is the fact's own.
    fn paid<'v>(&'v self, payment: &Payment<'v>) -> Option<&'v Value> {
        self.paid.as_ref().or(payment.data.get("amount"))
    }
}

/// A `payments.payment-refunded` fact.
#[derive(Clone, Copy)]
pub struct Refund<'a> {
    pub payment: Payment<'a>,
    /// The refund's id, unless it is absent or empty.
    pub id: Option<&'a str>,
    caps: &'a [Value],
    amounts: &'a [Value],
    totals: &'a [Value],
}

/// What of an order's cap was refunded before a fact, and with it.
#[derive(Clone, Copy)]
struct Progress {
    cap: i64,
    before: i64,
    after: i64,
}

impl Progress {
    /// This fact's share of `total`, so that partial refunds add up to it.
    fn share(self, total: i64) -> i64 {
        let of = |covered: i64| {
            let covered = i128::from(covered.min(self.cap));
            nearest(i128::from(total) * covered, self.cap)
        };
        of(self.after) - of(self.before)
    }
}

impl<'a> Refund<'a> {
    pub fn read(payment: Payment<'a>) -> Result<Self, Stop> {
        let list = |name: &str| match member(payment.data, name) {
            None => Ok(&[][..]),
            Some(Value::Array(entries)) => Ok(entries.as_slice()),
            Some(_) => Err(Stop::Data),
        };
        Ok(Self {
            payment,
            id: match payment.data.get("refundId") {
                Some(Value::String(id)) if !id.is_empty() => Some(id),
                id if truthy(id) => return Err(Stop::Data),
                _ => None,
            },
            caps: list("orderRefundCaps")?,
            amounts: list("orderRefundAmounts")?,
            totals: list("refundedOrderAmounts")?,
        })
    }

    fn of(&self, name: &str) -> Option<&'a Value> {
        self.payment.data.get(name)
    }

    fn version(&self) -> Option<String> {
        Some(self.payment.event.version.to_string())
    }

    /// The payment's row.
    pub fn row(&self, source: &Source) -> Result<Statement, Stop> {
        let refunded = self.of("refundedAmount").filter(|sum| truthy(Some(sum)));
        let partial = match refunded {
            None => false,
            // `compareMoney` reads both as signed amounts.
            refunded => {
                let paid = source.paid(&self.payment).ok_or(Stop::Poison)?;
                signed(refunded)? < signed(Some(paid))?
            }
        };
        let status = if partial {
            "partially-refunded"
        } else {
            "refunded"
        };
        let names = ["paymentId", "processorStatus", "refundedAt"];
        let mut statement = self.payment.update(sql::REFUNDED, &names)?;
        statement.values.push(Some(status.into()));
        Ok(statement)
    }

    /// `returnRefundedBalanceCredit`: the part of the refund that goes back to the
    /// buyer's wallet, when Payments gave it one.
    pub fn returned(&self) -> Result<Option<Move<'a>>, Stop> {
        let part = self.of("balanceCreditRefundAmount");
        let cents = signed(part.filter(|part| truthy(Some(part))))?;
        if cents <= 0 {
            return Ok(None);
        }
        let refund = self.id.ok_or(Stop::Poison)?;
        usd(self.of("currencyCode"))?;
        let buyer = self.of("buyerAccountId").and_then(Value::as_str);
        Ok(Some(Move::Return {
            account: buyer.ok_or(Stop::Data)?,
            payment: self.payment.id,
            refund,
            cents,
            at: self.at()?,
        }))
    }

    /// The order's progress, or `None` when this fact refunds nothing of it.
    fn progress(&self, order: &str) -> Result<Option<Progress>, Stop> {
        let cap = order_amount(self.caps, order)?;
        let delta = order_amount(self.amounts, order)?;
        let after = order_amount(self.totals, order)?;
        let before = (after - delta).max(0);
        Ok((cap != 0 && delta != 0).then_some(Progress { cap, before, after }))
    }

    /// `allocateSellerRefundDebitAmounts`: what each payout gives back of a refund
    /// nobody authorized otherwise.
    pub fn seller_funded(&self, source: &Source) -> Result<Vec<i64>, Stop> {
        if self.caps.is_empty() || self.amounts.is_empty() {
            let paid = source.paid(&self.payment);
            return prorated(self.of("amount"), paid, &source.payouts);
        }
        let shares = source.payouts.iter().map(|payout| {
            let progress = self.progress(&payout.order)?;
            Ok(progress.map_or(0, |progress| progress.share(payout.worth)))
        });
        shares.collect()
    }

    /// What each payout gives back of a refund whose authorization has the sellers pay
    /// `cents`, or None when they owe something and no refunded order has a payout to take
    /// it from. It is never more than of the same refund without an authorization. The
    /// rest of the sellers' part stays with the platform.
    pub fn authorized(&self, source: &Source, cents: i64) -> Result<Option<Vec<i64>>, Stop> {
        let exposed = self.exposed(&source.payouts)?;
        let limits = self.seller_funded(source)?;
        if cents > 0 && !exposed {
            return Ok(None);
        }
        let most = limits.iter().sum();
        // `distributeSellerFundedPortion`.
        Ok(Some(largest_remainder(cents.min(most), &limits)))
    }

    /// `hasSellerExposure`: a refund that names no orders is of all of them.
    fn exposed(&self, payouts: &[Payout]) -> Result<bool, Stop> {
        if self.amounts.iter().any(Value::is_null) {
            return Err(Stop::Poison);
        }
        let named = |order: &str| self.amounts.iter().any(|entry| entry["orderId"] == order);
        let refunded = |payout: &&Payout| self.amounts.is_empty() || named(&payout.order);
        Ok(payouts
            .iter()
            .filter(refunded)
            .any(|payout| payout.worth > 0))
    }

    /// `postSellerRefundDebits`.
    pub fn debits(&self, payouts: &[Payout], shares: &[i64]) -> Result<Vec<Move<'a>>, Stop> {
        let Payment { event, id, .. } = self.payment;
        let debits = owed(payouts, shares).map(|(payout, cents)| {
            usd(self.of("currencyCode"))?;
            Ok(Move::Post(Posting {
                account: payout.seller.clone(),
                entry: format!("led_refund_{id}_{}_{}", payout.order, event.version),
                kind: "refund",
                credit: false,
                cents,
                pending: false,
                order: Some(payout.order.clone()),
                payment: Some(id.into()),
                description: format!("Refund debit for payment {id}"),
                overdraw: true,
                prepaid: Prepaid::Untouched,
                at: Some(self.at()?),
            }))
        });
        debits.collect()
    }

    /// The refund in cents, and its currency as the fact gives it.
    pub fn completed(&self) -> Result<(i64, &'a Value), Stop> {
        let cents = cents(self.of("amount").ok_or(Stop::Poison)?)?;
        let currency = self.of("currencyCode").ok_or(Stop::Poison)?;
        Ok((cents, currency))
    }

    /// When the refund completed.
    pub fn at(&self) -> Result<&'a Value, Stop> {
        posted(self.of("refundedAt"))
    }

    /// The liability record's columns both outcomes write.
    fn liability(&self, refund: &str, by: &Allocation) -> Result<Vec<Option<String>>, Stop> {
        Ok(vec![
            Some(refund.into()),
            Some(self.payment.id.into()),
            Some(by.remedy.clone()),
            by.coverage.clone(),
            Some(by.currency.clone()),
            Some(by.seller.clone()),
            Some(by.platform.clone()),
            Some(by.funding.clone()),
            bind(self.of("amount"))?,
        ])
    }

    /// `recordQuarantinedRefundLiability`.
    pub fn quarantined(
        &self,
        refund: &str,
        by: &Allocation,
        reason: &str,
        detail: String,
    ) -> Result<Statement, Stop> {
        let mut values = self.liability(refund, by)?;
        let at = bind(self.of("refundedAt"))?;
        values.extend([Some(reason.into()), Some(detail), at, self.version()]);
        let sql = sql::QUARANTINED;
        Ok(Statement { sql, values })
    }

    /// The same for the `seller` cents no payout can take.
    pub fn unexposed(&self, refund: &str, by: &Allocation, seller: i64) -> Result<Statement, Stop> {
        let detail = format!(
            "Seller-funded portion {} has no seller exposure to post against.",
            amount(seller)?
        );
        self.quarantined(refund, by, "no-seller-exposure", detail)
    }

    /// `recordReconciledRefundLiability`, for the cents the sellers were debited
    /// and the platform paid.
    pub fn reconciled(
        &self,
        refund: &str,
        by: &Allocation,
        debited: i64,
        platform: i64,
    ) -> Result<Statement, Stop> {
        let mut values = self.liability(refund, by)?;
        let at = bind(self.of("refundedAt"))?;
        let [debited, platform] = [amount(debited)?, amount(platform)?].map(Some);
        values.extend([debited, platform, at, self.version()]);
        let sql = sql::RECONCILED;
        Ok(Statement { sql, values })
    }

    /// `recordProtectionReserveReversals`: what each order's contribution gives
    /// back.
    pub fn reversals(&self, payouts: &[Payout]) -> Result<Vec<Statement>, Stop> {
        let Payment { event, id, .. } = self.payment;
        let mut statements = Vec::new();
        for payout in payouts {
            let Some(progress) = self.progress(&payout.order)? else {
                continue;
            };
            let order = &payout.order;
            let allowance = progress.share(payout.allowance);
            let overage = progress.share(payout.overage);
            if allowance + overage == 0 {
                continue;
            }
            statements.push(Statement {
                sql: sql::REVERSAL,
                values: vec![
                    Some(format!(
                        "protection_reversal_{id}_{order}_{}",
                        event.version
                    )),
                    Some(order.clone()),
                    Some(id.into()),
                    self.version(),
                    Some(amount(allowance + overage)?),
                    Some(amount(allowance)?),
                    Some(amount(overage)?),
                    bind(self.of("refundedAt"))?,
                ],
            });
        }
        Ok(statements)
    }
}

/// The payouts that owe something, with what each owes.
fn owed<'p>(payouts: &'p [Payout], shares: &'p [i64]) -> impl Iterator<Item = (&'p Payout, i64)> {
    let shares = shares.iter().copied();
    payouts.iter().zip(shares).filter(|(_, cents)| *cents > 0)
}

/// `orderAmount`, in cents: the first entry for the order.
fn order_amount(entries: &[Value], order: &str) -> Result<i64, Stop> {
    for entry in entries {
        if entry.is_null() {
            return Err(Stop::Poison);
        }
        if entry["orderId"] == order {
            return match &entry["amount"] {
                Value::Null => Ok(0),
                amount => cents(amount),
            };
        }
    }
    Ok(0)
}

/// `allocateRefundDebitAmounts`: the payouts' share of an amount the whole
/// payment gave back.
fn prorated(
    debit: Option<&Value>,
    paid: Option<&Value>,
    payouts: &[Payout],
) -> Result<Vec<i64>, Stop> {
    let debit = cents(debit.ok_or(Stop::Poison)?)?;
    let paid = cents(paid.ok_or(Stop::Poison)?)?;
    let weights: Vec<_> = payouts.iter().map(|payout| payout.worth).collect();
    let exposure: i64 = weights.iter().sum();
    if debit == 0 || paid == 0 || exposure == 0 {
        return Ok(vec![0; payouts.len()]);
    }
    let share = nearest(i128::from(exposure) * i128::from(debit), paid);
    Ok(largest_remainder(share.min(exposure).min(debit), &weights))
}

/// `roundRational` to the nearest cent, a half up. A result too large to hold is
/// capped, as its callers cap it.
fn nearest(numerator: i128, denominator: i64) -> i64 {
    let denominator = i128::from(denominator);
    let rounded = (numerator * 2 + denominator) / (denominator * 2);
    i64::try_from(rounded).unwrap_or(i64::MAX)
}

/// `allocateMoneyByLargestRemainder`, which gives nothing when no weight does.
fn largest_remainder(total: i64, weights: &[i64]) -> Vec<i64> {
    let weight: i128 = weights.iter().copied().map(i128::from).sum();
    if weight == 0 {
        return vec![0; weights.len()];
    }
    let parts = weights
        .iter()
        .map(|part| i128::from(total) * i128::from(*part));
    let (mut shares, remainders): (Vec<i64>, Vec<i128>) = parts
        .map(|part| ((part / weight) as i64, part % weight))
        .unzip();
    let mut order: Vec<_> = (0..weights.len()).collect();
    order.sort_by_key(|index| std::cmp::Reverse(remainders[*index]));
    let left = total - shares.iter().sum::<i64>();
    for index in order.into_iter().take(left as usize) {
        shares[index] += 1;
    }
    shares
}

/// `ledgerIdPart`: each run of other characters becomes one underscore, and none
/// is left at either end.
fn ledger_part(text: &str) -> String {
    let mut part = String::new();
    let mut replaced = false;
    for c in text.chars() {
        let kept = c.is_ascii_alphanumeric() || c == '_';
        if kept || !replaced {
            part.push(if kept { c } else { '_' });
        }
        replaced = !kept;
    }
    part.trim_matches('_').to_owned()
}

/// `value ?? undefined`: a member that is neither missing nor null.
fn member<'v>(data: &'v Map<String, Value>, name: &str) -> Option<&'v Value> {
    data.get(name).filter(|value| !value.is_null())
}

/// The binds of a payload's members.
fn named(data: &Map<String, Value>, names: &[&str]) -> Result<Vec<Option<String>>, Stop> {
    names.iter().map(|name| bind(data.get(*name))).collect()
}

/// The bind of an amount that is `0.00` when it is missing.
fn or_zero(data: &Map<String, Value>, name: &str) -> Result<Option<String>, Stop> {
    Ok(bind(data.get(name))?.or(Some("0.00".into())))
}

/// `Boolean(value)`.
fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(set)) => *set,
        Some(Value::Number(number)) => number.as_f64() != Some(0.0),
        Some(Value::String(text)) => !text.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

/// `moneyToCents`. Only text has a `trim`.
fn cents(value: &Value) -> Result<i64, Stop> {
    unsigned(value.as_str().ok_or(Stop::Poison)?)
}

fn unsigned(text: &str) -> Result<i64, Stop> {
    signed_cents(text)
        .filter(|_| !js::trim(text).starts_with('-'))
        .ok_or(Stop::Poison)
}

/// `signedMoneyToCents`, zero for an amount that is missing.
fn signed(value: Option<&Value>) -> Result<i64, Stop> {
    value.map_or(Ok(0), |value| {
        value.as_str().and_then(signed_cents).ok_or(Stop::Poison)
    })
}

/// `normalizeCurrencyCode`.
fn usd(value: Option<&Value>) -> Result<(), Stop> {
    let code = value.and_then(Value::as_str).ok_or(Stop::Poison)?;
    if js::trim(code).to_lowercase() == "usd" {
        Ok(())
    } else {
        Err(Stop::Poison)
    }
}

/// Whether `Date.parse` makes one time more than another. Nothing is more than a time it cannot read.
fn is_later(one: &Value, other: &Value) -> Result<bool, Stop> {
    let read = |at: &Value| match at {
        Value::String(text) => time::parse(text),
        // It reads a number or a list as the text of either.
        Value::Number(_) | Value::Array(_) => Parsed::Unknown,
        Value::Null | Value::Bool(_) | Value::Object(_) => Parsed::NaN,
    };
    match (read(one), read(other)) {
        (Parsed::NaN, _) | (_, Parsed::NaN) => Ok(false),
        (Parsed::Ms(one), Parsed::Ms(other)) => Ok(one > other),
        _ => Err(Stop::Time),
    }
}

/// When a posting or a release happened. Without it the incumbent stamps its own
/// time, which this port leaves to it.
fn posted(at: Option<&Value>) -> Result<&Value, Stop> {
    at.filter(|at| !at.is_null()).ok_or(Stop::Data)
}
