//! Captured fundings whose money Stripe may have taken back since, or a paid refund of theirs it may have failed. Its own
//! report normally says so. This finds the ones whose report never arrived, and records what that report would have.
use super::*;
use crate::{
    asked::Wrong,
    reported::{Dispute, OUTCOME_CONFLICT},
    returned::Again,
};

/// `RETURNED_MONEY_CHECK_DAYS`: a card payment can be disputed for up to 540 days.
pub(crate) const DAYS: i32 = 540;
/// How long until a funding is asked about again: after an answer, and after none that settles it.
pub(crate) const AFTER_AN_ANSWER: i32 = 24;
pub(crate) const AFTER_NONE: i32 = 1;
/// How many one pass asks about. When more are due, each waits longer for its turn and none is passed over.
pub(crate) const PER_PASS: i64 = 25;
/// A pass that this many got no answer for leaves the rest to the next one.
pub(crate) const UNANSWERED: usize = 3;
pub(crate) const NOBODY_KNOWS: &str = "funding-returned-money-unknown";

/// `listWalletFundingsDueForReturnedMoneyCheck`
pub(crate) const DUE: &str = "SELECT c.funding_id, c.returned_money_check_at::text AS due_at FROM payments_wallet_funding_creation_reservations c
     JOIN payments_wallet_funding_pages p ON p.funding_id = c.funding_id
     WHERE p.state->>'capturedAt' IS NOT NULL
       AND (p.updated_at > now() - make_interval(days => $1) OR c.returned_money_unanswered_since IS NOT NULL)
       AND COALESCE(c.returned_money_check_at, c.created_at) <= now()
     ORDER BY COALESCE(c.returned_money_check_at, c.created_at), c.funding_id LIMIT $2";
/// `scheduleReturnedMoneyCheck`: unless another pass has said so since it was read.
pub(crate) const SCHEDULE: &str = "UPDATE payments_wallet_funding_creation_reservations
     SET returned_money_check_at = now() + make_interval(hours => $3),
       returned_money_unanswered_since = CASE WHEN $4 THEN NULL ELSE COALESCE(returned_money_unanswered_since, now()) END
     WHERE funding_id = $1 AND returned_money_check_at IS NOT DISTINCT FROM $2::text::timestamptz";

/// A funding to ask about, and when that was due, to the microsecond.
pub(super) struct Due {
    id: String,
    at: Option<String>,
}

pub(super) async fn due(steps: &mut Steps<'_>) -> Result<Vec<Due>, Error> {
    steps
        .on(PAYMENTS, async |handler: &mut Handler<'_>| {
            let due = handler.prepare(DUE).await?;
            let rows = handler.query(&due, &[&DAYS, &PER_PASS]).await?;
            rows.iter()
                .map(|row| {
                    let id = row.try_get(0).map_err(|_| Error::State)?;
                    let at = row.try_get(1).map_err(|_| Error::State)?;
                    Ok(Due { id, at })
                })
                .collect()
        })
        .await
}

/// Asks about each of the fundings `due`, while there is time.
pub(super) async fn look(
    steps: &mut Steps<'_>,
    stripe: &Stripe,
    prepaid: bool,
    due: &[Due],
    tally: &mut Tally,
) -> Result<(), Error> {
    let mut unanswered = 0;
    for Due { id, at } in due {
        if unanswered == UNANSWERED || steps.elapsed() >= REFUNDING {
            break;
        }
        let mut item = Item::of(steps, stripe, prepaid, id)?;
        let is_answered = match item.ask_again().await {
            Err(Fault::Ends(error)) => return Err(error),
            Err(Fault::Failed(_)) => false,
            Ok(is_answered) => is_answered,
        };
        if !is_answered {
            unanswered += 1;
            item.note(NOBODY_KNOWS);
        }
        tally.count(id, item.came_to(Ok(())))?;
        let hours = if is_answered {
            AFTER_AN_ANSWER
        } else {
            AFTER_NONE
        };
        steps
            .on(PAYMENTS, async |handler: &mut Handler<'_>| {
                let schedule = handler.prepare(SCHEDULE).await?;
                handler
                    .execute(&schedule, &[id, at, &hours, &is_answered])
                    .await
                    .map(drop)
            })
            .await?;
    }
    Ok(())
}

impl Item<'_, '_> {
    /// Whether Stripe said all of it in words that can be acted on. What it did say is recorded all the same.
    async fn ask_again(&mut self) -> Result<bool, Fault> {
        self.record(true, |_| Ok(())).await?;
        let intent = self.funding.reference().ok_or(Refused)?.to_owned();
        let mut is_answered = true;
        for dispute in self.stripe.disputes_of(&intent).await.map_err(unread)? {
            let at = now()?;
            let told = Dispute {
                id: Some(&dispute.id),
                lifecycle: dispute.lifecycle,
                amount: dispute.amount,
                fee: dispute.fee,
            };
            let recorded = self.record(true, |funding| match funding.disputed(&told, &at) {
                Ok(()) => Ok(None),
                Err(Wrong::Rule(rule)) => Ok(Some(rule)),
                Err(Wrong::Unreadable) => Err(Refused),
            });
            // One dispute that cannot be recorded keeps none of the others back.
            if let Some(rule) = recorded.await? {
                self.note(rule);
                // Another end than the recorded one stays as it is until a person looks.
                is_answered &= rule == OUTCOME_CONFLICT;
            }
        }
        // Every other refund still waits for Stripe, and is asked about in each pass.
        let paid = self.funding.paid_out()?;
        let Some(first) = paid.first() else {
            return Ok(is_answered);
        };
        self.before(CHECKING)?;
        let list = self.stripe.refunds_held(self.id, first, &intent).await;
        let list = list.map_err(unread)?;
        for id in &paid {
            // The list leaves out one that failed or was cancelled.
            let Some(reference) = self.funding.in_doubt(id, &list)? else {
                continue;
            };
            self.before(CHECKING)?;
            let found = match self.look(id, Some(&reference)).await? {
                Lookup::Found(refund) => {
                    let at = now()?;
                    self.record(true, |funding| funding.asked_again(id, &refund, &at))
                        .await?
                }
                _ => None,
            };
            match found {
                Some(Again::Paid) => {}
                Some(Again::Ended) => self.settle(id).await?,
                Some(Again::Contrary(reason)) => {
                    self.note(reason);
                    is_answered = false;
                }
                None => {
                    self.note("refund-provider-outcome-unknown");
                    is_answered = false;
                }
            }
        }
        Ok(is_answered)
    }
}
