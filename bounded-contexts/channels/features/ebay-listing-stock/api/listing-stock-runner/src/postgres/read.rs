//! One list: the seller's listings as eBay has them now, and which can become inventory
//! (`read`).
use super::store::Claim;
use crate::stock::{self, List, READS_PER_DAY};
use chase_sets_channels_ebay_listing_check_runner::{
    Keep, Refusal,
    census::{self, Progress},
    offers::Checkpoint,
    postgres::{Pass, budget, by},
};
use chase_sets_channels_ebay_listing_label_runner::{
    Reason, labels,
    postgres::reading::{Halt, READ, Spending, came, complete, on, reserve, settle, standing},
};
use chase_sets_projection_runner::postgres::{Error, Handler};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{cell::Cell, collections::BTreeSet};

pub(crate) const ATTEMPTS: i32 = 4;
/// A list that takes longer than this to read is given up, in seconds.
pub(crate) const LIST: f64 = 900.0;
/// The wait before a read that may work is tried again, in seconds.
pub(crate) const AGAIN: f64 = 20.0;

/// What was read so far, and which of those listings eBay calls single. It is stored as text
/// that either runtime can parse.
#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Kept {
    pub legacy: Progress,
    pub single: BTreeSet<String>,
}

/// Reads the list that waits longest, if one does.
pub(super) async fn work(pass: &Pass<'_, '_>) -> Result<(), Error> {
    let environment = pass.ebay.environment().as_str();
    let claimed = on(pass, async |handler: &mut Handler<'_>| {
        Ok(Claim::take(handler, environment).await?)
    });
    let Some(claim) = claimed.await.map_err(Halt::error)? else {
        return Ok(());
    };
    let came = match list(pass, &claim).await {
        Ok(came) => Ok(came),
        Err(Halt::Failed(error)) => Err(error),
        Err(_) => Ok(false),
    };
    pass.note(format!("stock list {}", claim.connection), came);
    Ok(())
}

/// Whether there is a list now. Where there is none, the run says why or is tried again.
async fn list(pass: &Pass<'_, '_>, claim: &Claim) -> Result<bool, Halt> {
    let mut reading = Reading {
        pass,
        claim,
        attempts: claim.attempts,
        reservation: claim.reservation.clone(),
    };
    let reason = match reading.read().await {
        Ok(()) => return Ok(true),
        Err(Halt::For(reason)) => reason,
        Err(halt) => return Err(halt),
    };
    let again = reason == Reason::Incomplete && !reading.late() && reading.attempts < ATTEMPTS;
    settle(pass, async |handler: &mut Handler<'_>| {
        if again {
            return claim.postpone(handler, AGAIN).await;
        }
        claim.fail(handler, reason.as_str()).await?;
        if let Some(reservation) = &reading.reservation {
            budget::settle(handler, reservation).await?;
        }
        Ok(())
    })
    .await?;
    Ok(false)
}

struct Reading<'a, 'b, 'c> {
    pass: &'a Pass<'b, 'c>,
    claim: &'a Claim,
    attempts: i32,
    reservation: Option<String>,
}

impl Reading<'_, '_, '_> {
    fn late(&self) -> bool {
        self.claim.asked > LIST
    }

    async fn read(&mut self) -> Result<(), Halt> {
        let (pass, claim) = (self.pass, self.claim);
        if self.late() || self.attempts > ATTEMPTS {
            return Err(Reason::Incomplete.into());
        }
        let (state, reservation) = on(pass, async |handler: &mut Handler<'_>| {
            let state = standing(pass, handler, claim.seller()).await?;
            if !state.census {
                return Err(Reason::Access.into());
            }
            if let Some(reservation) = &claim.reservation {
                return Ok((state, reservation.clone()));
            }
            let name = format!("stock:{}", state.scope.binding_id);
            let reserved = reserve(handler, &name, READS_PER_DAY, budget::CALLS).await?;
            claim.start_reading(handler, &reserved).await?;
            Ok((state, reserved))
        })
        .await?;
        self.reservation = Some(reservation.clone());
        let kept: Option<Kept> = claim
            .checkpoint
            .as_deref()
            .map(serde_json::from_str)
            .transpose()
            .map_err(|_| Reason::Incomplete)?;
        let (legacy, single) = match kept {
            Some(kept) => (Some(kept.legacy), kept.single),
            None => (None, BTreeSet::new()),
        };
        let open = Cell::new(false);
        let mut keeping = Keeping {
            spending: Spending {
                pass,
                reservation: &reservation,
                open: &open,
                halted: None,
            },
            claim,
            attempts: &mut self.attempts,
            single,
        };
        let so_far = Checkpoint {
            census: String::new(),
            checked: 0,
            total: 0,
            offers: Vec::new(),
            legacy,
        };
        let reading = census::discover(pass.ebay, &state.token, so_far, &mut keeping);
        let read = by(pass.at(READ), &open, reading).await;
        let listings = complete(came(read, keeping.spending.halted.take())?)?;
        let list: List = stock::judge(&state.scope, &listings, &keeping.single)?;
        on(pass, async |handler: &mut Handler<'_>| {
            claim.finish(handler, &list).await?;
            Ok(budget::settle(handler, &reservation).await?)
        })
        .await
    }
}

/// Keeps every page that was read, and which listings eBay calls single as their pages come
/// by. A listing with only one variation otherwise looks like one without any.
struct Keeping<'a, 'b, 'c, 'd> {
    spending: Spending<'a, 'b, 'c>,
    claim: &'a Claim,
    attempts: &'d mut i32,
    single: BTreeSet<String>,
}

impl Keep for Keeping<'_, '_, '_, '_> {
    async fn save(&mut self, so_far: &Checkpoint) -> Result<(), Refusal> {
        let legacy = so_far.legacy.clone().unwrap_or_default();
        // The listings are read from the first page again.
        if legacy.page == 0 {
            self.single.clear();
        }
        let kept = Kept {
            legacy,
            single: self.single.clone(),
        };
        let kept = serde_json::to_string(&kept).map_err(|_| Refusal::Incomplete)?;
        let claim = self.claim;
        let saved = self
            .spending
            .on(async |handler: &mut Handler<'_>| claim.save(handler, &kept).await);
        saved.await?;
        *self.attempts = 1;
        Ok(())
    }

    async fn spend(&mut self) -> Result<bool, Refusal> {
        self.spending.spend().await
    }

    fn page(&mut self, body: &Value) {
        self.single.extend(labels::single(body));
    }
}
