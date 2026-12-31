//! What an operator does about refunds of money that was added by card: `acknowledgeRefundAttention`,
//! `recheckRejectedRefund` and `settleOutsideRefunds` of `wallet-funding/api/runtime.ts`, with `settleOutside` of
//! `prepaid-refund-authority.ts` and `settleOutsidePrepaidRefunds` of Settlement's `wallets/api/runtime.ts` behind the
//! last. Settlement has the routes.
//!
//! Stripe is only asked for its list of the payment's refunds. The refund that it refused to make is never asked for
//! again.

use super::{
    books::{Books, Halt, folded, rule, settlement},
    till::settled,
};
use chase_sets_api_mounts::{Commits, Failed};
use chase_sets_event_store::{Context, Pool, Type, column, now};
use chase_sets_payments_wallet_funding_outcome_runner::{
    Funding,
    reviewed::{Asking, Outside, Said, is_same, is_settled, taken},
};
use chase_sets_settlement_fulfillment_source_runner::{
    Stop,
    wallet::{
        Wallet,
        outside::{Debit, Plan, Refused, Settlement, Taken},
        refund::{Evidence, Refund},
    },
};
use chase_sets_stripe::{Stripe, refunds::Lookup};
use serde_json::{Map, Value};

const NOT_FOUND: &str = "refund_not_found";
const NOT_HELD: &str = "refund_outside_settlement_not_held";
/// The balance may show it or not. Asking again finds out first.
const UNCONFIRMED: &str = "refund_outside_settlement_unconfirmed";

/// `listWalletAdjustmentsByLedgerEntry`, for the ones that are cleared or named.
const ADJUSTMENTS: &str = "\
SELECT adjustment_id, status, reversal_of_adjustment_id, posted_ledger_entry_id
FROM settlement_wallet_adjustment_pages
WHERE posted_ledger_entry_id = ANY($1::text[])";

type Operation = Map<String, Value>;

/// An operator, and what they need.
pub struct Reviewer<'a> {
    pub payments: &'a Pool,
    pub settlement: &'a Pool,
    /// Whether Settlement holds money that was added by card.
    pub is_held: bool,
    /// Stores what they do in their own name.
    pub context: &'a Context,
    pub commits: &'a Commits,
}

/// A debit that somebody posted by hand and that may stand for an outside refund.
#[derive(Clone, Debug, PartialEq)]
pub struct Waiting {
    /// None where the pages do not have it yet.
    pub adjustment: Option<String>,
    pub debit: Debit,
}

/// How a request to settle outside refunds ends.
#[derive(Clone, Debug, PartialEq)]
pub enum Outcome {
    /// The refund as it stands, and whether the refunds that were named are the ones that came off the balance.
    Settled {
        refund: Operation,
        is_as_named: bool,
    },
    /// Settlement changed nothing.
    Refused {
        reason: &'static str,
        waiting: Vec<Waiting>,
    },
}

/// `PrepaidOutsideRefundAnswer`
enum Told {
    Settled(Vec<Taken>),
    NotSettled,
    Refused(&'static str, Vec<Waiting>),
}

fn refund_of(funding: &Funding, id: &str) -> Result<Operation, Halt> {
    funding.refund(id).cloned().ok_or(Halt::Rule(NOT_FOUND))
}

/// The refund as it stands, for somebody who named `named`.
fn standing(funding: &Funding, id: &str, named: &[String]) -> Result<Outcome, Halt> {
    let refunds = funding.outside(id)?.map(taken).transpose()?;
    let known = refunds.unwrap_or_default().into_iter();
    let known: Vec<_> = known.map(|taken| taken.reference).collect();
    Ok(Outcome::Settled {
        refund: refund_of(funding, id)?,
        is_as_named: is_same(&known, named),
    })
}

impl Reviewer<'_> {
    fn books<'a>(&'a self, id: &'a str) -> Books<'a> {
        Books {
            payments: self.payments,
            context: self.context,
            commits: self.commits,
            id,
        }
    }

    fn said<'a>(&'a self, reason: &'a str) -> Said<'a> {
        Said {
            by: &self.context.performed_by_user_id,
            reason,
        }
    }

    /// Takes on a recorded matter, which stays on record. The matter as it is now.
    pub async fn acknowledge(
        &self,
        funding: &str,
        index: usize,
        reason: &str,
    ) -> Result<Operation, Halt> {
        let books = self.books(funding);
        let said = self.said(reason);
        let known = books.record(|funding| funding.acknowledge(index, said, &now()));
        let matter = known.await?.0.matter(index).cloned();
        matter.ok_or(Halt::Rule("refund_attention_not_found"))
    }

    /// Has Stripe's list read again for a refund that it refused to make. The refund as it stands then.
    pub async fn recheck(
        &self,
        stripe: &Stripe,
        funding: &str,
        id: &str,
        reason: &str,
    ) -> Result<Operation, Halt> {
        let books = self.books(funding);
        let before = books.read().await?;
        if before.recheckable(id)? {
            let intent = before.reference().unwrap_or_default();
            let found = stripe.wallet_refund(funding, id, intent, None).await;
            let proved = books.record(|funding| funding.reproved(id, &found, &now()));
            proved.await?;
        }
        let said = self.said(reason);
        let rechecked = books.record(|funding| funding.rechecked(id, said, &now()));
        rechecked.await?;
        let settled = settled(&books, (self.settlement, self.is_held), id).await?;
        refund_of(&settled, id)
    }

    /// Has the refunds `named` taken off the balance, and the held refund `id` ended with them.
    pub async fn settle_outside(
        &self,
        stripe: &Stripe,
        (funding, id): (&str, &str),
        (named, unrelated): (&[String], &[String]),
        reason: &str,
    ) -> Result<Outcome, Halt> {
        let books = self.books(funding);
        let before = books.read().await?;
        let recorded = before.outside(id)?.cloned();
        let intent = before.reference().ok_or(Halt::Rule(NOT_FOUND))?;
        if let Some(recorded) = recorded {
            if is_settled(&recorded) {
                return standing(&before, id, named);
            }
            // An earlier answer may have been lost.
            let asking = before.asking(id, &recorded)?;
            if let Told::Settled(refunds) = self.asked(funding, id, &asking, None).await? {
                let done = |it: &mut Funding| it.complete_outside(id, &recorded, &refunds, &now());
                return standing(&books.record(done).await?.0, id, named);
            }
        }
        before.holds(id)?;
        let (evidence, listed) = match stripe.wallet_refund(funding, id, intent, None).await {
            Lookup::Absent { evidence, refunds } => (evidence, refunds),
            // A list that has the refund after all is one for a recheck.
            Lookup::Found(_) => return Err(Halt::Rule(NOT_HELD)),
            Lookup::Unclear => {
                return Err(Halt::Rule("refund_outside_settlement_list_unavailable"));
            }
        };
        let outside = Outside {
            named,
            listed: &listed,
            evidence: &evidence,
            said: self.said(reason),
        };
        let requested = books.record(|funding| funding.request_outside(id, &outside, &now()));
        let requested = requested.await?.0;
        let request = requested.outside(id)?.cloned();
        let request = request.ok_or(Halt::Rule(UNCONFIRMED))?;
        let asking = requested.asking(id, &request)?;
        match self.asked(funding, id, &asking, Some(unrelated)).await? {
            Told::Settled(refunds) => {
                let done = |it: &mut Funding| it.complete_outside(id, &request, &refunds, &now());
                standing(&books.record(done).await?.0, id, named)
            }
            Told::Refused(reason, waiting) => {
                let dropped = books.record(|funding| funding.drop_outside(id, &request));
                dropped.await?;
                Ok(Outcome::Refused { reason, waiting })
            }
            Told::NotSettled => Err(Halt::Rule(UNCONFIRMED)),
        }
    }

    /// `askOutsideSettlement`: has Settlement take them off, or without `unrelated` only say whether it did. No
    /// answer says nothing about whether the balance changed.
    async fn asked(
        &self,
        funding: &str,
        id: &str,
        asking: &Asking,
        unrelated: Option<&[String]>,
    ) -> Result<Told, Halt> {
        rule(self.is_held, UNCONFIRMED)?;
        let held = Refund {
            funding,
            refund: id,
            cents: asking.money.cents,
        };
        let told = self.settling(held, asking, unrelated).await;
        told.unwrap_or_else(|Failed(why)| {
            tracing::warn!(%why, funding_id = funding, "Settlement did not answer for outside refunds.");
            None
        })
        .ok_or(Halt::Rule(UNCONFIRMED))
    }

    /// `settleOutsidePrepaidRefunds`
    async fn settling(
        &self,
        held: Refund<'_>,
        asking: &Asking,
        unrelated: Option<&[String]>,
    ) -> Result<Option<Told>, Failed> {
        let account = &asking.money.account;
        let mut settlement_of = Settlement {
            held,
            reservation: &asking.reservation,
            evidence: Evidence::CreateRejected {
                request: &asking.request,
                code: &asking.code,
                absence: &asking.evidence,
            },
            refunds: &asking.refunds,
            reviewed: &[],
        };
        let at = Value::from(now());
        let refused = |_: Stop| Failed("a wallet's figures refuse outside refunds".into());
        let before = self.wallet(account).await?;
        let standing = before.plan_outside(&settlement_of, Some(&at));
        let standing = standing.map_err(refused)?;
        if let Plan::Settled(refunds) = standing {
            return Ok(Some(Told::Settled(refunds)));
        }
        let Some(unrelated) = unrelated else {
            return Ok(Some(Told::NotSettled));
        };
        if let Plan::Refused(why) = standing
            && why != Refused::Review
        {
            return Ok(Some(Told::Refused(why.name(), Vec::new())));
        }
        let (waiting, cleared) = self.review(&before, held.funding, unrelated).await?;
        if !waiting.is_empty() {
            return Ok(Some(Told::Refused(Refused::Review.name(), waiting)));
        }
        // A debit that is posted from now on is none of these, and the wallet refuses then.
        settlement_of.reviewed = &cleared;
        let asked = &settlement_of;
        let told = settlement(
            (self.settlement, self.commits),
            account,
            |wallet, at| wallet.settle_outside(asked, at),
            |wallet| Ok((wallet.plan_outside(asked, Some(&at))?, wallet.clone())),
        );
        Ok(match told.await {
            Some((Plan::Settled(refunds), _)) => Some(Told::Settled(refunds)),
            Some((Plan::Refused(why), wallet)) => {
                let waiting = if why == Refused::Review {
                    self.review(&wallet, held.funding, unrelated).await?.0
                } else {
                    Vec::new()
                };
                Some(Told::Refused(why.name(), waiting))
            }
            Some((Plan::Apply(_), _)) | None => None,
        })
    }

    async fn wallet(&self, account: &str) -> Result<Wallet, Failed> {
        let mut db = self.settlement.session().await?;
        let folded = folded(&mut db, account).await;
        let (wallet, _) = folded.map_err(|error| Failed(error.to_string()))?;
        Ok(wallet)
    }

    /// `reviewDebitAdjustments`: the debits that may stand for an outside refund, and the entries of those that do
    /// not. The wallet says which debits there are, and the pages only what each one is.
    async fn review(
        &self,
        wallet: &Wallet,
        funding: &str,
        unrelated: &[String],
    ) -> Result<(Vec<Waiting>, Vec<String>), Failed> {
        let debits = wallet.debits_since(funding);
        let debits = debits.map_err(|_| Failed("a wallet's debits could not be read".into()))?;
        if debits.is_empty() {
            return Ok((Vec::new(), Vec::new()));
        }
        let entries: Vec<&str> = debits.iter().map(|debit| &*debit.entry).collect();
        let mut db = self.settlement.session().await?;
        let rows = db
            .query(ADJUSTMENTS, &[(&entries, Type::TEXT_ARRAY)])
            .await?;
        let mut pages = Vec::new();
        for row in &rows {
            let (id, status): (String, &str) = (column(row, 0)?, column(row, 1)?);
            let reverses: Option<&str> = column(row, 2)?;
            let is_cleared = status == "reversed" || reverses.is_some() || unrelated.contains(&id);
            let entry: String = column(row, 3)?;
            pages.push((entry, id, is_cleared));
        }
        let (mut waiting, mut cleared) = (Vec::new(), Vec::new());
        for debit in debits {
            match pages.iter().find(|(entry, ..)| *entry == debit.entry) {
                Some((_, _, true)) => cleared.push(debit.entry),
                page => waiting.push(Waiting {
                    adjustment: page.map(|(_, id, _)| id.clone()),
                    debit,
                }),
            }
        }
        Ok((waiting, cleared))
    }
}
