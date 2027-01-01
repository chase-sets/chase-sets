//! What Settlement is asked for a refund that ended (`settle`), as commands on the account's
//! wallet. Each is done once however often it is asked for.
use crate::refund::{How, Owed};
use chase_sets_payments_wallet_funding_runner::{REFUND_FAILED, REFUNDED};
use chase_sets_settlement_fulfillment_source_runner::{
    Stop,
    wallet::{
        Event, Wallet,
        refund::{Evidence, Failure, Refund, Report},
    },
};
use serde_json::Value;

/// One thing that Settlement is asked for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step<'a> {
    /// To take the refund's money off the balance.
    Commit { reference: &'a str },
    /// To give back what was taken.
    Credit {
        reference: &'a str,
        failure: Failure<'a>,
    },
    /// To free what was set aside.
    Release { evidence: Evidence<'a> },
}

impl Owed {
    /// In this order, and the next only once the one before it is done.
    pub fn steps(&self) -> Vec<Step<'_>> {
        match &self.how {
            How::Commit { reference } => vec![Step::Commit { reference }],
            // The failure may have arrived before the success was committed, and only what
            // was taken is given back.
            How::Credit {
                reference,
                reason,
                transaction,
            } => vec![
                Step::Commit { reference },
                Step::Credit {
                    reference,
                    failure: Failure {
                        reason: reason.as_deref(),
                        transaction: transaction.as_deref(),
                    },
                },
            ],
            How::ReleaseEnded {
                cancelled,
                evidence,
            } => vec![Step::Release {
                evidence: Evidence::Ended {
                    cancelled: *cancelled,
                    evidence,
                },
            }],
            How::ReleaseRejected {
                request,
                code,
                absence,
            } => vec![Step::Release {
                evidence: Evidence::CreateRejected {
                    request,
                    code,
                    absence,
                },
            }],
        }
    }

    /// What `step` records of the account's wallet for the refund `refund` of `funding`.
    pub fn decide(
        &self,
        step: Step<'_>,
        (funding, refund): (&str, &str),
        wallet: &Wallet,
        at: Option<&Value>,
    ) -> Result<Vec<Event>, Stop> {
        let account = &self.money.account;
        let of = self.refund(funding, refund);
        match step {
            Step::Commit { reference } => {
                let fact = fact(REFUNDED, &of);
                wallet.commit_refund(account, &self.report(of, reference, &fact), at)
            }
            Step::Credit { reference, failure } => {
                let fact = fact(REFUND_FAILED, &of);
                wallet.credit_refund(account, &self.report(of, reference, &fact), &failure, at)
            }
            Step::Release { evidence } => {
                wallet.release_refund(&of, &self.reservation, &evidence, at)
            }
        }
    }

    /// Whether `step` is done, now that what it decided is in the wallet.
    pub fn is_done(
        &self,
        step: Step<'_>,
        (funding, refund): (&str, &str),
        wallet: &Wallet,
    ) -> Result<bool, Stop> {
        let of = self.refund(funding, refund);
        let told = match step {
            Step::Commit { reference } => {
                wallet.refund_committed(&self.report(of, reference, &fact(REFUNDED, &of)))?
            }
            Step::Credit { reference, .. } => {
                wallet.refund_credited(&self.report(of, reference, &fact(REFUND_FAILED, &of)))?
            }
            Step::Release { .. } => Ok(()),
        };
        Ok(told.is_ok())
    }

    fn refund<'a>(&self, funding: &'a str, refund: &'a str) -> Refund<'a> {
        Refund {
            funding,
            refund,
            cents: self.money.cents,
        }
    }

    fn report<'a>(&'a self, refund: Refund<'a>, reference: &'a str, fact: &'a str) -> Report<'a> {
        Report {
            refund,
            reservation: &self.reservation,
            reference,
            fact,
        }
    }
}

fn fact(kind: &str, of: &Refund<'_>) -> String {
    format!("{kind}:{}:{}", of.funding, of.refund)
}
