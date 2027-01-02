//! What reading a seller's listings at eBay takes, whatever it is for: their setup, the calls
//! they have a day, and why a read or what follows it does not go on. The job that lists what
//! can become stock reads them the same way.
use crate::Reason;
use chase_sets_channels_ebay_listing_check_runner::{
    Keep, Refusal,
    census::{self, Census, Listing},
    offers::Checkpoint,
    postgres::{Pass, Stop, budget, by, state},
};
use chase_sets_projection_runner::postgres::{Error, Handler};
use std::{cell::Cell, time::Duration};
use tokio::time::Instant;

/// eBay's listings are read until the pass is this old, as long as the incumbent takes.
pub const READ: Duration = Duration::from_secs(60);

/// Why a run or a look does not go on.
#[derive(Debug, PartialEq, Eq)]
pub enum Halt {
    /// For a reason the seller may be told.
    For(Reason),
    /// Another worker took the run, or its connection ended, so nothing more may happen in
    /// its name.
    Lost,
    Failed(Error),
}

impl Halt {
    /// What it is where neither a seller nor another worker can be the cause.
    pub fn error(self) -> Error {
        match self {
            Self::Failed(error) => error,
            Self::For(_) | Self::Lost => Error::State,
        }
    }
}

impl From<Error> for Halt {
    fn from(error: Error) -> Self {
        Self::Failed(error)
    }
}

impl From<Reason> for Halt {
    fn from(reason: Reason) -> Self {
        Self::For(reason)
    }
}

impl From<Refusal> for Halt {
    fn from(refusal: Refusal) -> Self {
        Self::For(match refusal {
            Refusal::CredentialNotCurrent | Refusal::InvalidSelection => Reason::Access,
            _ => Reason::Incomplete,
        })
    }
}

impl From<Stop> for Halt {
    fn from(stop: Stop) -> Self {
        match stop {
            Stop::Refused(refusal) => refusal.into(),
            Stop::Failed(error) => error.into(),
        }
    }
}

/// One transaction in Channels, which writes nothing where `work` halts.
pub async fn on<T>(
    pass: &Pass<'_, '_>,
    work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Halt>,
) -> Result<T, Halt> {
    let mut halted = None;
    let done = pass.on(keeping(work, &mut halted)).await;
    done.map_err(|stop| halted.unwrap_or_else(|| stop.into()))
}

/// `on` for what eBay was told already, or for giving back what was claimed: done even where
/// the job's lease was lost meanwhile. Every change of a run asks that the run is still held.
pub async fn settle<T>(
    pass: &Pass<'_, '_>,
    work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Halt>,
) -> Result<T, Halt> {
    let mut halted = None;
    let done = pass.settle(keeping(work, &mut halted)).await;
    done.map_err(|stop| halted.unwrap_or_else(|| stop.into()))
}

/// `work` with why it halted kept aside, so that its transaction rolls back.
fn keeping<T>(
    work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Halt>,
    halted: &mut Option<Halt>,
) -> impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Stop> {
    async |handler: &mut Handler<'_>| {
        work(handler).await.map_err(|halt| match halt {
            Halt::Failed(error) => Stop::Failed(error),
            halt => {
                *halted = Some(halt);
                Stop::Refused(Refusal::Incomplete)
            }
        })
    }
}

/// The seller's setup and last listing check, whose binding stays locked until the
/// transaction ends. The seller has to renew something where there is none.
pub async fn standing(
    pass: &Pass<'_, '_>,
    handler: &Handler<'_>,
    (account, connection): (&str, &str),
) -> Result<state::State, Halt> {
    let state = state::read(pass, handler, account, connection).await;
    state.map_err(|stop| match stop {
        Stop::Refused(_) => Reason::Access.into(),
        Stop::Failed(error) => error.into(),
    })
}

/// Reserves the calls of one read of a seller's listings. Each use has its own small number of
/// reads a day under its own name, so it never uses up the checks a seller asks for. The calls
/// still count toward what all sellers together may ask of eBay.
pub async fn reserve(
    handler: &Handler<'_>,
    name: &str,
    per_day: i32,
    calls: i32,
) -> Result<String, Halt> {
    let reserved = budget::reserve(handler, name, per_day, calls, budget::APP_CALLS).await?;
    Ok(reserved.map_err(Reason::from)?)
}

impl From<budget::Spent> for Reason {
    fn from(spent: budget::Spent) -> Self {
        match spent {
            budget::Spent::App => Self::AppDaily,
            budget::Spent::Seller => Self::SellerDaily,
        }
    }
}

/// What reading came to, where it was not cut off and nothing here stopped it.
pub fn came<T>(read: Option<Result<T, Refusal>>, halted: Option<Halt>) -> Result<T, Halt> {
    match (read, halted) {
        (Some(Ok(read)), _) => Ok(read),
        (_, Some(halt)) => Err(halt),
        (Some(Err(refusal)), None) => Err(refusal.into()),
        (None, None) => Err(Reason::Incomplete.into()),
    }
}

/// Every listing the seller has, or why that is not known.
pub fn complete(census: Census) -> Result<Vec<Listing>, Halt> {
    match census {
        Census::Complete(listings) => Ok(listings),
        Census::Unreadable => Err(Reason::Unreadable.into()),
        Census::NeedsAccess => Err(Reason::Access.into()),
        Census::Deferred => Err(Reason::Incomplete.into()),
    }
}

/// Every listing the seller has, read in one go until `until`. How far it got is not kept.
pub async fn listings(
    pass: &Pass<'_, '_>,
    token: &str,
    reservation: &str,
    until: Instant,
) -> Result<Vec<Listing>, Halt> {
    let open = Cell::new(false);
    let mut spending = Spending {
        pass,
        reservation,
        open: &open,
        halted: None,
    };
    let nothing = Checkpoint {
        census: String::new(),
        checked: 0,
        total: 0,
        offers: Vec::new(),
        legacy: None,
    };
    let reading = census::discover(pass.ebay, token, nothing, &mut spending);
    let read = by(until, &open, reading).await;
    complete(came(read, spending.halted.take())?)
}

/// Spends the calls that were reserved, each in a transaction of its own.
pub struct Spending<'a, 'b, 'c> {
    pub pass: &'a Pass<'b, 'c>,
    pub reservation: &'a str,
    /// A transaction is open.
    pub open: &'a Cell<bool>,
    pub halted: Option<Halt>,
}

impl Spending<'_, '_, '_> {
    pub async fn on<T>(
        &mut self,
        work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Halt>,
    ) -> Result<T, Refusal> {
        self.open.set(true);
        let done = on(self.pass, work).await;
        self.open.set(false);
        done.map_err(|halt| {
            self.halted = Some(halt);
            Refusal::Incomplete
        })
    }
}

/// A look keeps nothing of how far it got.
impl Keep for Spending<'_, '_, '_> {
    async fn save(&mut self, _so_far: &Checkpoint) -> Result<(), Refusal> {
        Ok(())
    }

    async fn spend(&mut self) -> Result<bool, Refusal> {
        let reservation = self.reservation;
        // A call eBay may have counted stays counted, whatever comes of the read.
        self.on(async |handler: &mut Handler<'_>| Ok(budget::spend(handler, reservation).await?))
            .await
    }
}
