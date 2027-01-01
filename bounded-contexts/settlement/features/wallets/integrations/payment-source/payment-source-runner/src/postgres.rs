use crate::{
    CANCELLED, CAPTURED, Dispute, Move, Payment, Payout, REFUNDED, REPLAY, Refund, Source, Step,
    Stop,
    liability::{self, Allocation, Decision, Reservation},
    plan, sql,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection, row::node_row},
    recovery::Reset,
    time::input_may_follow,
};
use chase_sets_settlement_coverage_command_runner::{
    Settle, Stop as Refused, postgres::command, stream as reserve_stream,
};
pub use chase_sets_settlement_fulfillment_source_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_settlement_fulfillment_source_runner::{
    Statement,
    postgres::{Asking, IDENTITY, Loaded, first, load, run, spend_rule, stopped},
};
use serde_json::Value;
use std::collections::HashMap;

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(PaymentSources, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(PaymentSources, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(PaymentSources, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(PaymentSources, endpoints, owner, stream).await
}

/// Public so the host's registry reads that this group signals.
pub struct PaymentSources;
impl Projection for PaymentSources {
    const REPLAY: Replay = REPLAY;
    // context.json: replay-only. A replay re-applies each fact over the kept
    // rows, and an entry that is already posted is left as it is.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    // The incumbent registers a projection whose handlers also command the
    // wallets and the reserve, not a reaction, so its ledger records no output
    // position.
    const SIGNALS: bool = true;
    // A payment whose hold does not cover it asks when added money can be spent.
    const READS: &'static [&'static str] = &[IDENTITY];
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        match plan(row).map_err(stopped)? {
            None => Ok(()),
            Some(Step::Rows(statements)) => run_all(handler, statements).await,
            Some(Step::Payment(payment)) => paid(handler, &payment).await,
        }
    }
}

/// A fact that moves money: its row first, so that one PostgreSQL refuses is
/// quarantined as the incumbent's is, and then its wallet commands.
async fn paid(handler: &mut Handler<'_>, payment: &Payment<'_>) -> Result<(), Error> {
    let mut wallets = Wallets::default();
    match payment.event.kind.as_str() {
        CAPTURED => {
            write(handler, payment.row()).await?;
            let payouts = payment.payouts().map_err(stopped)?;
            let moves = payment.captured(&payouts).map_err(stopped)?;
            wallets.settle(handler, moves).await?;
            for payout in &payouts {
                let Some(insert) = payment.contribution(payout).map_err(stopped)? else {
                    continue;
                };
                if !run(handler, &insert).await?.is_empty() {
                    continue;
                }
                let kept = run(handler, &payment.contributed(payout)).await?;
                let kept: Vec<_> = kept.iter().map(node_row).collect::<Result<_, _>>()?;
                payment.same_contribution(payout, &kept).map_err(stopped)?;
            }
            Ok(())
        }
        CANCELLED => {
            let buyer = first(handler, &payment.keyed(sql::BUYER)).await?;
            write(handler, payment.row()).await?;
            let released = payment.cancelled(buyer.as_ref()).map_err(stopped)?;
            wallets.settle(handler, released).await
        }
        REFUNDED => {
            let refund = Refund::read(*payment).map_err(stopped)?;
            let source = source(handler, payment).await?;
            write(handler, refund.row(&source)).await?;
            let returned = refund.returned().map_err(stopped)?;
            wallets.settle(handler, returned).await?;
            refunded(handler, &mut wallets, &refund, &source).await?;
            let reversals = refund.reversals(&source.payouts).map_err(stopped)?;
            run_all(handler, reversals).await
        }
        crate::DISPUTED => {
            let source = source(handler, payment).await?;
            write(handler, payment.row()).await?;
            let Some(mut dispute) = payment.dispute(&source).map_err(stopped)? else {
                return Ok(());
            };
            let payouts = &source.payouts;
            if dispute.is_released {
                dispute.shares = wallets.given_back(handler, &dispute, payouts).await?;
            }
            let moves = payment.disputed(payouts, &dispute).map_err(stopped)?;
            wallets.settle(handler, moves).await
        }
        _ => {
            write(handler, payment.row()).await?;
            let released = payment.failed().map_err(stopped)?;
            wallets.settle(handler, released).await
        }
    }
}

/// `reconcileRefundLiability`: the sellers' debits, and what the platform pays
/// from the reserve, as the refund's authorization says.
async fn refunded(
    handler: &mut Handler<'_>,
    wallets: &mut Wallets,
    refund: &Refund<'_>,
    source: &Source,
) -> Result<(), Error> {
    let payouts = &source.payouts;
    let authorized = match refund.id {
        None => None,
        Some(id) => first(handler, &keyed(sql::ALLOCATION, id))
            .await?
            .map(|row| (id, row)),
    };
    let Some((id, row)) = authorized else {
        let shares = refund.seller_funded(source).map_err(stopped)?;
        let debits = refund.debits(payouts, &shares).map_err(stopped)?;
        return wallets.settle(handler, debits).await;
    };
    let by = Allocation::read(&row).map_err(stopped)?;
    let reservation = match by.named() {
        None => None,
        Some(coverage) => {
            let recorded_at = &refund.payment.event.recorded_at;
            reservation(handler, &by.currency, coverage, recorded_at).await?
        }
    };
    let (completed, currency) = refund.completed().map_err(stopped)?;
    let decided = liability::decide(id, &by, completed, currency, reservation.as_ref());
    let (seller, platform, settled) = match decided.map_err(stopped)? {
        Decision::Quarantined { reason, detail } => {
            return write(handler, refund.quarantined(id, &by, reason, detail)).await;
        }
        Decision::Allocated {
            seller,
            platform,
            settled,
        } => (seller, platform, settled),
    };
    let Some(shares) = refund.authorized(source, seller).map_err(stopped)? else {
        let unexposed = refund.unexposed(id, &by, seller);
        return write(handler, unexposed).await;
    };
    let debits = refund.debits(payouts, &shares).map_err(stopped)?;
    wallets.settle(handler, debits).await?;
    if platform > 0
        && !settled
        && let (Some(coverage), Some(held)) = (by.named(), &reservation)
    {
        let settle = Settle {
            coverage,
            refund: id,
            platform,
            seller,
            currency,
            policy: &held.policy,
            causation: &refund.payment.event.id,
            at: refund.at().map_err(stopped)?,
        };
        let refused = |_| Error::Handler;
        let stream = reserve_stream(currency).map_err(refused)?;
        command(handler, &stream, |reserve| reserve.settle(&settle)).await?;
    }
    let debited = shares.iter().sum();
    write(handler, refund.reconciled(id, &by, debited, platform)).await
}

/// The reservation of the coverage a refund names, as the reserve's events tell it, or its
/// row when they do not. A recent refund waits for one that is neither made nor refused.
async fn reservation(
    handler: &Handler<'_>,
    currency: &str,
    coverage: &str,
    recorded_at: &str,
) -> Result<Option<Reservation>, Error> {
    let refused = |stop| match stop {
        Refused::Poison => Error::Handler,
        Refused::Data | Refused::Shape => Error::State,
    };
    let stream = reserve_stream(&Value::from(currency)).map_err(refused)?;
    let mut events = keyed(sql::COVERAGE_EVENTS, &stream);
    events.values.push(Some(coverage.to_owned()));
    let mut told = Vec::new();
    for row in run(handler, &events).await? {
        let get = |_| Error::State;
        told.push((row.try_get(0).map_err(get)?, row.try_get(1).map_err(get)?));
    }
    if let Some(reservation) = Reservation::told(coverage, &told).map_err(refused)? {
        return Ok(reservation);
    }
    match first(handler, &keyed(sql::COVERAGE, coverage)).await? {
        Some(row) => Reservation::read(&row).map(Some).map_err(stopped),
        None if input_may_follow(recorded_at) => Err(Error::Source),
        None => Ok(None),
    }
}

async fn source(handler: &Handler<'_>, payment: &Payment<'_>) -> Result<Source, Error> {
    let row = first(handler, &payment.keyed(sql::SOURCE)).await?;
    Source::read(payment, row.as_ref()).map_err(stopped)
}

fn keyed(sql: &'static str, id: &str) -> Statement {
    let values = vec![Some(id.to_owned())];
    Statement { sql, values }
}

async fn write(handler: &Handler<'_>, planned: Result<Statement, Stop>) -> Result<(), Error> {
    run(handler, &planned.map_err(stopped)?).await.map(drop)
}

async fn run_all(handler: &Handler<'_>, statements: Vec<Statement>) -> Result<(), Error> {
    for statement in &statements {
        run(handler, statement).await?;
    }
    Ok(())
}

/// The wallets a fact has touched, each at the version its appends left it.
#[derive(Default)]
struct Wallets(HashMap<String, Loaded>);

impl Wallets {
    async fn of(&mut self, handler: &Handler<'_>, account: &str) -> Result<&mut Loaded, Error> {
        if !self.0.contains_key(account) {
            let loaded = load(handler, account).await?;
            self.0.insert(account.to_owned(), loaded);
        }
        self.0.get_mut(account).ok_or(Error::State)
    }

    /// The cents that each payout's seller gets back from a dispute, by what the events of
    /// their wallet say it took. The ledger's own table can be behind those.
    async fn given_back(
        &mut self,
        handler: &Handler<'_>,
        dispute: &Dispute,
        payouts: &[Payout],
    ) -> Result<Vec<i64>, Error> {
        let mut back = Vec::with_capacity(payouts.len());
        for (payout, share) in payouts.iter().zip(&dispute.shares) {
            let wallet = &self.of(handler, &payout.seller).await?.wallet;
            let debit = wallet.moved(&dispute.debit(payout)).map_err(stopped)?;
            back.push(dispute.given_back(*share, debit).map_err(stopped)?);
        }
        Ok(back)
    }

    /// Runs the commands in order. A posting and a capture open a wallet nobody
    /// has opened. A release and a return do not.
    async fn settle<'m>(
        &mut self,
        handler: &mut Handler<'_>,
        moves: impl IntoIterator<Item = Move<'m>>,
    ) -> Result<(), Error> {
        for step in moves {
            match step {
                Move::Post(posting) => {
                    let loaded = self.of(handler, &posting.account).await?;
                    let asking = Asking {
                        handler,
                        is_from_payments: true,
                    };
                    let rule = spend_rule(asking, &loaded.wallet, &posting).await?;
                    loaded.open(handler, &posting.account, posting.at).await?;
                    let events = loaded.wallet.post_by(&posting, &rule).map_err(stopped)?;
                    loaded.append(handler, events).await?;
                }
                Move::Capture { account, capture } => {
                    let loaded = self.of(handler, account).await?;
                    loaded.open(handler, account, capture.at).await?;
                    let events = loaded.wallet.capture(&capture).map_err(stopped)?;
                    loaded.append(handler, events).await?;
                }
                Move::Release {
                    account,
                    hold,
                    reason,
                    at,
                } => {
                    let loaded = self.of(handler, &account).await?;
                    let released = loaded.wallet.release(&hold, reason, Some(at));
                    loaded.append(handler, released.map_err(stopped)?).await?;
                }
                Move::Return {
                    account,
                    payment,
                    refund,
                    cents,
                    at,
                } => {
                    let loaded = self.of(handler, account).await?;
                    let wallet = &loaded.wallet;
                    let returned = wallet.return_applied(payment, refund, cents, Some(at));
                    loaded.append(handler, returned.map_err(stopped)?).await?;
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn it_signals_and_is_not_a_reaction() {
        const { assert!(PaymentSources::SIGNALS && !PaymentSources::REACTION) }
        assert!(PaymentSources::STREAM_PREFIXES.is_empty());
    }
}
