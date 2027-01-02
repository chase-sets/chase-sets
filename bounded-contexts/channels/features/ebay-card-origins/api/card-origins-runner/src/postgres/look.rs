//! Looks once a day whether the eBay listings are still for sale that a seller's cards were added
//! from and that are not managed here (`daily-look.ts`). It reads eBay's listing search alone.
use super::{Rest, get};
use chase_sets_channels_ebay::{
    Custody, Ebay,
    card_origins::{DAY, LOOK, LOOK_AGAIN, SCANNED},
};
use chase_sets_channels_ebay_listing_check_runner::{
    census::{Census, Listing},
    origins::Reading,
    postgres::{Pass, budget, origins},
};
use chase_sets_channels_ebay_listing_label_runner::{
    Reason,
    postgres::reading::{Halt, READ, listings, on, settle, standing},
};
use chase_sets_projection_runner::postgres::{
    Error, Handler,
    steps::{Fault, Steps, Tally},
};
use chrono::{DateTime, Utc};
use std::time::Duration;
use tokio::time::Instant;

/// One look a day, and a second try for a seller whose listings take many calls (`looksPerDay`).
pub(crate) const LOOKS: i32 = 2;
/// Looks stop at half of what all sellers may ask for together, so their own checks go on.
pub(crate) const OF_ALL: i32 = budget::APP_CALLS / 2;
/// A look that would have less time than this waits for a pass with more, since taking a seller up
/// puts the next try hours off.
pub(crate) const LEAST: Duration = Duration::from_secs(20);

/// The seller whose look it is.
struct Look {
    account: String,
    connection: String,
    started: DateTime<Utc>,
}

/// Looks for the seller who waits longest. Once nobody waits, this process asks again in ten minutes.
pub(super) async fn work(
    custody: &Custody,
    ebay: &Ebay,
    steps: &mut Steps<'_>,
    tally: &mut Tally,
) -> Result<(), Error> {
    static NOBODY: Rest = Rest::new();
    if NOBODY.lasts() {
        return Ok(());
    }
    let left = READ.saturating_sub(steps.elapsed());
    if left < LEAST {
        return Ok(());
    }
    let pass = Pass::new(custody, ebay, steps);
    let environment = ebay.environment().as_str();
    let due = on(&pass, async |handler: &mut Handler<'_>| {
        Ok(Look::take(handler, environment).await?)
    });
    let Some(due) = due.await.map_err(Halt::error)? else {
        NOBODY.begin();
        return Ok(());
    };
    tally.found(1);
    let connection = &due.connection;
    let came = match due.look(&pass, pass.at(left)).await {
        Ok(()) => Ok(true),
        Err(Halt::Failed(error)) => Err(Fault::from(error)),
        Err(halt) => {
            let reason = match halt {
                Halt::For(reason) => reason.as_str(),
                _ => "lost",
            };
            eprintln!(
                "[channels] the daily look at cards from eBay did not finish connection={connection} reason={reason}"
            );
            Ok(false)
        }
    };
    tally.count(&format!("card look {connection}"), came)
}

impl Look {
    /// The next one is due in three hours from here on, or in a day once this one has read everything.
    async fn take(handler: &Handler<'_>, environment: &str) -> Result<Option<Self>, Error> {
        let rows = handler
            .rows(LOOK, &[&environment, &LOOK_AGAIN, &DAY])
            .await?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        let started: DateTime<Utc> = get(row, "startedAt")?;
        Ok(Some(Self {
            account: get(row, "accountId")?,
            connection: get(row, "connectionId")?,
            // As a `Date` holds it.
            started: DateTime::from_timestamp_millis(started.timestamp_millis())
                .ok_or(Error::State)?,
        }))
    }

    fn seller(&self) -> (&str, &str) {
        (&self.account, &self.connection)
    }

    async fn look(&self, pass: &Pass<'_, '_>, until: Instant) -> Result<(), Halt> {
        let began = on(pass, async |handler: &mut Handler<'_>| {
            let state = standing(pass, handler, self.seller()).await?;
            if !state.census {
                return Err(Reason::Access.into());
            }
            let name = format!("cards:{}", state.scope.binding_id);
            let reserved = budget::reserve(handler, &name, LOOKS, budget::CALLS, OF_ALL).await?;
            Ok((state.token, reserved.map_err(Reason::from)?))
        });
        let (token, reservation) = began.await?;
        let kept = match listings(pass, &token, &reservation, until).await {
            Ok(listings) => self.keep(pass, listings).await,
            Err(halt) => Err(halt),
        };
        let given = settle(pass, async |handler: &mut Handler<'_>| {
            Ok(budget::settle(handler, &reservation).await?)
        });
        match (kept, given.await) {
            (Err(Halt::For(_)), Err(halt)) => Err(halt),
            (kept, given) => kept.and(given),
        }
    }

    async fn keep(&self, pass: &Pass<'_, '_>, listings: Vec<Listing>) -> Result<(), Halt> {
        let census = Census::Complete(listings);
        on(pass, async |handler: &mut Handler<'_>| {
            let state = standing(pass, handler, self.seller()).await?;
            // A listing that eBay was asked to move may not be found anywhere for a moment. The scan goes
            // on naming it until the seller checks again, so only one from the last day is heeded.
            let open = match &state.head {
                Some(head) if !head.scan.adopted.is_empty() => {
                    let today = handler
                        .rows(SCANNED, &[&state.stream, &head.version, &DAY])
                        .await?;
                    (!today.is_empty()).then_some(&head.scan.adopted[..])
                }
                _ => None,
            };
            let reading = Reading::of(&[], &census, open.unwrap_or_default());
            let binding = &state.scope.binding_id;
            Ok(origins::read(handler, binding, reading.as_ref(), self.started).await?)
        })
        .await
    }
}
