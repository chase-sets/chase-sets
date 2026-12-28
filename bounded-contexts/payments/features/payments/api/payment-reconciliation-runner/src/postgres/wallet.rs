//! What Settlement is asked about the wallet credit a payment uses. The credit is
//! Settlement's, in a database of its own, so each question is one transaction there. All
//! of them may be asked again.
use super::{Error, Fault, Handler, Reach, SETTLEMENT, Write, now};
use crate::{Reason, reason::reason};
use chase_sets_settlement_fulfillment_source_runner::{
    Stop,
    wallet::{Wallet, payment_hold, stream},
};
use serde_json::Value;

const WALLET: &str = "The wallet has not acknowledged what became of the payment.";
const REFUSED: Reason = reason("wallet-refused", WALLET);
const UNAVAILABLE: Reason = reason("wallet-unavailable", WALLET);
const NOT_YET: Reason = reason("wallet-not-settled", WALLET);

/// Keeps everybody else from the wallet until the transaction ends.
const LOCK: &str =
    "SELECT current_version FROM event_store_streams WHERE stream_id = $1 FOR UPDATE";
/// `hasReleasedSpendHold`.
pub(crate) const ENDED: &str = "SELECT EXISTS (
       SELECT FROM settlement_wallet_spend_holds
       WHERE hold_id = $1 AND account_id = $2 AND payment_id = $3
         AND status = 'released' AND release_reason = $4)";

/// What is to become of the credit held for a payment.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Need {
    /// The payment was never begun, and never will be.
    Retire,
    /// The payment was refused as it was made.
    Release,
    /// The payment waits for its buyer, who has only so long.
    Expire,
    /// Settlement ends the hold itself, for this reason.
    Ended(&'static str),
}

/// Has Settlement do it, and says why it has not.
pub(super) async fn acknowledge(
    reach: &mut Reach<'_, '_>,
    payment: &str,
    buyer: &str,
    need: Need,
) -> Result<(), Fault> {
    let at = Value::from(now()?);
    let hold = payment_hold(payment);
    let acknowledged = async |handler: &mut Handler<'_>| {
        if let Need::Ended(reason) = need {
            let ended = handler.prepare(ENDED).await?;
            let rows = handler
                .query(&ended, &[&hold, &buyer, &payment, &reason])
                .await?;
            let row = rows.first().ok_or(Error::State)?;
            return row.try_get(0).map_err(|_| Error::State);
        }
        let stream = stream(buyer);
        let lock = handler.prepare(LOCK).await?;
        handler.query(&lock, &[&stream]).await?;
        let history = handler.target_stream(&stream).await?;
        let refused = |_: Stop| Error::Handler;
        let wallet = Wallet::fold(&history).map_err(refused)?;
        let decided = match need {
            Need::Retire => wallet.retire(buyer, payment, "payment-cancelled", Some(&at)),
            Need::Release => wallet.release(&hold, "payment-failed", Some(&at)),
            Need::Expire => wallet.set_expiry(&hold, Some(&at)),
            Need::Ended(_) => Ok(Vec::new()),
        };
        let write = Write {
            stream,
            length: history.len(),
            events: decided.map_err(refused)?,
        };
        handler.append_as_system(vec![write]).await?;
        Ok(true)
    };
    match reach.steps.on(SETTLEMENT, acknowledged).await {
        Ok(true) => Ok(()),
        Ok(false) => Err(Fault::Left(NOT_YET)),
        Err(Error::Handler | Error::State) => Err(Fault::Left(REFUSED)),
        Err(error) => match Fault::from(error) {
            Fault::Left(_) => Err(Fault::Left(UNAVAILABLE)),
            ends => Err(ends),
        },
    }
}
