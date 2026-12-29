//! One check a seller asked for: what they have on eBay, beside their stock here
//! (`processListingCheck`).
use super::{
    Pass, Stop, budget, by, context, get, now,
    sales::{self, Since},
    state::{self, State, commit, record},
    stock::{Identity, matching},
    whole_ms,
};
use crate::{
    Keep, Refusal,
    census::{self, Census},
    described::described,
    matching::{Action, Facts, Scan, Screen, matched},
    moves,
    offers::{self, Before, Checkpoint, Observed},
};
use chase_sets_projection_runner::postgres::{
    Error, Handler,
    append::{Context, Decided},
};
use chrono::{DateTime, Utc};
use serde_json::{Value, json};
use std::{cell::Cell, collections::HashMap, time::Duration};
use tokio::time::{Instant, timeout_at};

/// How often a seller's inventory may change under one check.
const RESTARTS: i32 = 3;
const ATTEMPTS: i32 = 3;
/// One attempt reads eBay until the pass is this old.
pub(crate) const READ: Duration = Duration::from_secs(60);
/// One that is to move listings leaves time for that. What it read is kept for the next.
pub(crate) const READ_TO_MOVE: Duration = Duration::from_secs(35);
/// How long eBay has to move the listings a seller chose.
pub(crate) const MOVING: Duration = Duration::from_secs(30);
/// Until when at the latest, so that what moved is recorded within the pass.
pub(crate) const MOVED: Duration = Duration::from_secs(65);

pub(crate) const CLAIM: &str = "WITH next_job AS (
    SELECT binding_id FROM channels_ebay_listing_checks WHERE state='checking' AND due_at<=now()
    ORDER BY due_at,binding_id LIMIT 1 FOR UPDATE SKIP LOCKED)
   UPDATE channels_ebay_listing_checks AS c SET lease_id=gen_random_uuid(),attempts=attempts+1,
   due_at=CASE WHEN deadline_at<=now() THEN now()+interval '90 seconds'
     ELSE least(deadline_at,now()+interval '90 seconds') END
   FROM next_job WHERE c.binding_id=next_job.binding_id
   RETURNING c.binding_id AS \"bindingId\",account_id AS \"accountId\",connection_id AS \"connectionId\",
   fence,request,lease_id::text AS lease,checkpoint,skus,attempts,restarts,census_reservation::text AS \"censusReservation\",
   greatest(0,floor(extract(epoch FROM deadline_at-now())*1000))::integer AS \"remainingMs\",
   deadline_at-interval '15 minutes' AS \"startedAt\"";
/// The checkpoint is text, so that its members keep their order.
pub(crate) const SAVE: &str = "UPDATE channels_ebay_listing_checks SET checked=$3,total=$4,checkpoint=$5,
   due_at=least(deadline_at,clock_timestamp()+interval '90 seconds'),
   restarts=restarts+CASE WHEN $3=0 AND checkpoint IS NOT NULL AND ($5::text)::jsonb->'legacy' IS NULL THEN 1 ELSE 0 END,
   attempts=CASE WHEN checked<$3 THEN 1 ELSE attempts END
   WHERE binding_id=$1 AND lease_id=$2::text::uuid AND due_at>clock_timestamp() RETURNING restarts";
/// It also says that the move was asked for, which nobody who takes the check over asks again.
pub(crate) const EXTEND: &str = "UPDATE channels_ebay_listing_checks SET fence=$3,request=request||'{\"moving\":true}'::jsonb,
   due_at=least(deadline_at,clock_timestamp()+interval '90 seconds')
   WHERE binding_id=$1 AND lease_id=$2::text::uuid AND due_at>clock_timestamp() RETURNING binding_id";
pub(crate) const FINISH: &str = "UPDATE channels_ebay_listing_checks SET state='complete',result=$3::text::jsonb,fence=$4,skus=coalesce($5::text::jsonb,skus),
   request=NULL,checkpoint=NULL,lease_id=NULL
   WHERE binding_id=$1 AND lease_id=$2::text::uuid AND due_at>clock_timestamp() RETURNING binding_id";
pub(crate) const INTERRUPT: &str = "UPDATE channels_ebay_listing_checks SET lease_id=NULL,due_at=least(deadline_at,now()+interval '5 seconds'),
    state=CASE WHEN attempts<3 AND $3::text='incomplete' THEN 'checking'
      WHEN request->'action'->>'intent'='scan' THEN 'failed' ELSE 'complete' END,
    result=CASE WHEN attempts<3 AND $3='incomplete' THEN NULL ELSE
      jsonb_build_object('state','failed','checked',checked,'total',total,'reason',$3::text,
        'confirmationFailed',request->'action'->>'intent'<>'scan') END,
    request=CASE WHEN attempts<3 AND $3='incomplete' THEN request ELSE NULL END,
    checkpoint=CASE WHEN attempts<3 AND $3='incomplete' THEN checkpoint ELSE NULL END
   WHERE binding_id=$1 AND lease_id=$2::text::uuid AND due_at>clock_timestamp() RETURNING state";

/// Why a check does not go on, and what went wrong here where something did.
#[derive(Debug)]
struct Trouble {
    reason: Refusal,
    fault: Option<Error>,
}

impl From<Refusal> for Trouble {
    fn from(reason: Refusal) -> Self {
        Self {
            reason,
            fault: None,
        }
    }
}

impl From<Error> for Trouble {
    fn from(error: Error) -> Self {
        Self {
            reason: Refusal::Incomplete,
            fault: Some(error),
        }
    }
}

impl From<Stop> for Trouble {
    fn from(stop: Stop) -> Self {
        match stop {
            Stop::Refused(refusal) => refusal.into(),
            Stop::Failed(error) => error.into(),
        }
    }
}

/// A check this pass took up. Every write asks that it still holds it.
struct Claim {
    binding: String,
    account: String,
    connection: String,
    fence: String,
    lease: String,
    /// None for what cannot be read, which ends as a check that failed.
    action: Option<Action>,
    /// A worker went on to ask eBay for the move the seller confirmed.
    moving: bool,
    context: Option<Context>,
    checkpoint: Option<String>,
    skus: HashMap<String, String>,
    attempts: i32,
    restarts: i32,
    remaining: Duration,
    /// When the seller asked for it.
    started: DateTime<Utc>,
    /// The calls it may spend on listings made outside the Inventory API.
    reservation: Option<String>,
}

/// What eBay said.
struct Read {
    offers: Vec<Observed>,
    skus: HashMap<String, String>,
    /// The quantities were read before this moment, so orders from here on are not in them.
    quantities: DateTime<Utc>,
    census: Census,
}

/// Listings to move once what was found is committed.
struct Moving {
    listings: Vec<String>,
    screen: Screen,
    /// What was found, without these listings among those that eBay was asked to move.
    scan: Scan,
    /// The version of the seller's scan that says they were asked for.
    version: i64,
    skus: String,
}

/// Takes the check that is due as far as it goes. False when none was.
pub(crate) async fn run(pass: &Pass<'_, '_>) -> Result<bool, Error> {
    let claimed = pass
        .on(async |handler: &mut Handler<'_>| Ok(Claim::take(handler).await?))
        .await;
    let job = match claimed {
        Ok(Some(job)) => job,
        Ok(None) => return Ok(false),
        Err(Stop::Failed(error)) => return Err(error),
        Err(Stop::Refused(_)) => return Err(Error::State),
    };
    let came = match check(pass, &job).await {
        Ok(()) => Ok(true),
        Err(Trouble { reason, fault }) => {
            let told = pass
                .settle(async |handler: &mut Handler<'_>| {
                    Ok(job.interrupt(handler, reason).await?)
                })
                .await;
            match (fault, told) {
                (Some(error), _) | (None, Err(Stop::Failed(error))) => Err(error),
                (None, Err(Stop::Refused(_))) => Err(Error::State),
                (None, Ok(())) => Ok(false),
            }
        }
    };
    pass.note(format!("listing check {}", job.binding), came);
    Ok(true)
}

async fn check(pass: &Pass<'_, '_>, job: &Claim) -> Result<(), Trouble> {
    // Whoever went on to ask eBay stopped before it could say what eBay answered.
    if job.moving {
        return Err(Refusal::AdoptionUncertain.into());
    }
    if job.restarts >= RESTARTS {
        return Err(Refusal::InventoryChanging.into());
    }
    if job.remaining.is_zero() {
        return Err(Refusal::CheckTimeout.into());
    }
    if job.attempts > ATTEMPTS {
        return Err(Refusal::Incomplete.into());
    }
    let action = job.action.as_ref().ok_or(Refusal::Incomplete)?;
    let context = job.context.as_ref().ok_or(Refusal::Incomplete)?;
    if context.audit.for_account_id != job.account {
        return Err(Refusal::GenerationConflict.into());
    }
    let before = pass
        .on(async |handler: &mut Handler<'_>| job.standing(pass, handler).await)
        .await?;
    let read = read(pass, job, &before).await?;
    let moving = pass
        .on(async |handler: &mut Handler<'_>| {
            compare(pass, job, handler, (action, context), &read).await
        })
        .await?;
    let Some(moving) = moving else {
        return Ok(());
    };
    // Nothing here asks eBay for it again, whatever comes of it.
    let outcome = timeout_at(
        pass.at(MOVED).min(Instant::now() + MOVING),
        moves::migrate(pass.ebay, &before.token, &moving.listings),
    )
    .await
    .map_err(|_| Refusal::AdoptionUncertain)??;
    pass.settle(async |handler: &mut Handler<'_>| {
        moved(
            pass,
            job,
            handler,
            context,
            (&moving, &outcome),
            &read.census,
        )
        .await
    })
    .await
    // eBay may have moved listings that could not be recorded: that is said, rather than
    // that the seller's choice was not applied.
    .map_err(|stop| Trouble {
        reason: Refusal::AdoptionUncertain,
        ..stop.into()
    })
}

/// Everything the seller has on eBay, as far as one attempt gets.
async fn read(pass: &Pass<'_, '_>, job: &Claim, before: &State) -> Result<Read, Trouble> {
    let longest = match job.action {
        Some(Action::Adopt { .. }) => READ_TO_MOVE,
        _ => READ,
    };
    let until = pass.at(longest).min(Instant::now() + job.remaining);
    let resume = job.checkpoint.as_deref().map(serde_json::from_str);
    let known = Before {
        resume: resume.transpose().map_err(|_| Refusal::Incomplete)?,
        links: before
            .head
            .as_ref()
            .map_or(&[], |head| head.scan.assigned.as_slice()),
        skus: &job.skus,
    };
    let open = Cell::new(false);
    let mut keeping = Keeping {
        pass,
        job,
        open: &open,
        fault: None,
    };
    let reading = async {
        let found = offers::discover(pass.ebay, &before.token, known, &mut keeping).await?;
        let quantities = now()?;
        // It resumes only with the inventory it was kept beside.
        let census = if before.census {
            census::discover(pass.ebay, &before.token, found.kept, &mut keeping).await?
        } else {
            Census::NeedsAccess
        };
        let links = before.head.as_ref();
        let links = links.map_or(&[][..], |head| &head.scan.assigned);
        Ok(Read {
            offers: described(found.offers, &census, &job.connection, links),
            skus: found.skus,
            quantities,
            census,
        })
    };
    let read = by(until, &open, reading).await;
    let read = read.unwrap_or_else(|| Err(Refusal::Incomplete.into()));
    read.map_err(|trouble: Trouble| Trouble {
        fault: trouble.fault.or(keeping.fault),
        ..trouble
    })
}

/// Keeps how far a check got, each time in a transaction of its own.
struct Keeping<'a, 'b, 'c> {
    pass: &'a Pass<'b, 'c>,
    job: &'a Claim,
    /// A transaction is open.
    open: &'a Cell<bool>,
    fault: Option<Error>,
}

impl Keeping<'_, '_, '_> {
    async fn on<T>(
        &mut self,
        work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Stop>,
    ) -> Result<T, Refusal> {
        self.open.set(true);
        let done = self.pass.on(work).await;
        self.open.set(false);
        done.map_err(|stop| match stop {
            Stop::Refused(refusal) => refusal,
            Stop::Failed(error) => {
                self.fault = Some(error);
                Refusal::Incomplete
            }
        })
    }
}

impl Keep for Keeping<'_, '_, '_> {
    async fn save(&mut self, so_far: &Checkpoint) -> Result<(), Refusal> {
        let job = self.job;
        let restarts = self
            .on(async |handler: &mut Handler<'_>| job.save(handler, so_far).await)
            .await?;
        // That it started over is kept, so that no later attempt forgets it.
        if restarts >= RESTARTS {
            return Err(Refusal::InventoryChanging);
        }
        Ok(())
    }

    async fn spend(&mut self) -> Result<bool, Refusal> {
        let Some(reservation) = &self.job.reservation else {
            return Ok(false);
        };
        // A call eBay may have counted stays counted, whatever comes of the check.
        self.on(async |handler: &mut Handler<'_>| Ok(budget::spend(handler, reservation).await?))
            .await
    }
}

/// Compares what was read with the seller's stock, and commits it. What it returns is still
/// to be moved.
async fn compare(
    pass: &Pass<'_, '_>,
    job: &Claim,
    handler: &mut Handler<'_>,
    (action, context): (&Action, &Context),
    read: &Read,
) -> Result<Option<Moving>, Stop> {
    let state = job.standing(pass, handler).await?;
    let offered = read.offers.iter().map(|one| Identity {
        product: one.offer.product.as_deref(),
        variation: &one.offer.variation,
        certificate: one.offer.certificate.as_deref(),
    });
    let items = read.census.listings().iter().flat_map(|one| &one.items);
    let others = items
        .filter(|item| {
            // As in the incumbent, an empty text says nothing.
            [&item.product, &item.variation, &item.certificate]
                .into_iter()
                .any(|said| said.as_ref().is_some_and(|said| !said.is_empty()))
        })
        .map(|item| Identity {
            product: item.product.as_deref(),
            variation: item.variation.as_deref().unwrap_or_default(),
            certificate: item.certificate.as_deref(),
        });
    let identities: Vec<_> = offered.chain(others).collect();
    let stock = matching(handler, &job.account, &state.setup, &identities).await?;
    let previous = state.head.as_ref().map(|head| &head.scan);
    let found = matched(&Facts {
        scope: &state.scope,
        observed: &read.offers,
        stock: &stock,
        previous,
        action,
        census: &read.census,
    })?;
    let screen = shown(&found.screen)?;
    if !state.scope.writable {
        job.finish(handler, &job.fence, screen, None).await?;
        job.announce(handler, context).await?;
        return Ok(None);
    }
    for link in &found.ended {
        record(handler, context, link, true).await?;
        sales::end(handler, link).await?;
    }
    for link in &found.approved {
        record(handler, context, link, false).await?;
        let mut offers = read.offers.iter();
        let offer = offers.find(|one| one.offer.offer_id == link.external_offer_id);
        let since = Since {
            counted: job.started,
            sales: read.quantities,
            sold: offer.and_then(|one| one.sold).unwrap_or(0),
            now: read.quantities,
        };
        sales::start(handler, &job.account, link, &since).await?;
    }
    let scan = found.scan;
    // A move is recorded before it is asked for: its answer may never come, and a listing
    // that eBay did move could not be linked without this.
    let asked = scan.moving(&found.adopt);
    let changed = previous.is_none_or(|before| {
        (&before.proof, &before.legacy, &before.adopted)
            != (&asked.proof, &asked.legacy, &asked.adopted)
    });
    let mut version = state.head.as_ref().map_or(0, |head| head.version);
    if changed {
        commit(handler, context, &state.stream, version, &asked).await?;
        version += 1;
    }
    let skus: HashMap<&str, &str> = scan
        .assigned
        .iter()
        .filter_map(|one| {
            let hash = &one.link.variation;
            let sku = read.skus.get(hash).or_else(|| job.skus.get(hash))?;
            Some((hash.as_str(), sku.as_str()))
        })
        .collect();
    let skus = serde_json::to_string(&skus).map_err(|_| Error::State)?;
    let fence = state.fence(Some(version))?;
    if !found.adopt.is_empty() {
        // The move comes after this commit, so the check stays held for it.
        job.extend(handler, &fence).await?;
        return Ok(Some(Moving {
            listings: found.adopt,
            screen: found.screen,
            scan,
            version,
            skus,
        }));
    }
    job.finish(handler, &fence, screen, Some(&skus)).await?;
    if !changed {
        job.announce(handler, context).await?;
    }
    Ok(None)
}

/// Records what eBay moved, even if the credential was refreshed meanwhile. The version of
/// the scan still refuses where another check was committed.
async fn moved(
    pass: &Pass<'_, '_>,
    job: &Claim,
    handler: &mut Handler<'_>,
    context: &Context,
    (moving, outcome): (&Moving, &moves::Outcome),
    census: &Census,
) -> Result<(), Stop> {
    let state = state::read(pass, handler, &job.account, &job.connection).await?;
    let mut fence = state.standing()?;
    if !outcome.refused.is_empty() {
        // eBay did not move these, so the scan stops saying that it was asked to.
        let scan = moving.scan.moving(&outcome.moved);
        let adopted = json!(scan.adopted);
        let mut scan = serde_json::to_value(scan).map_err(|_| Error::State)?;
        // The incumbent writes the list here even when it is empty.
        scan["adopted"] = adopted;
        commit(handler, context, &state.stream, moving.version, &scan).await?;
        fence = state.fence(Some(moving.version + 1))?;
    }
    let refused = outcome.refused.iter().map(|(listing, error)| {
        let mut listings = census.listings().iter();
        let listing = listings.find(|one| one.listing_id == *listing);
        json!({ "title": listing.and_then(|one| one.title.as_deref()), "errorId": error })
    });
    let mut screen = shown(&moving.screen)?;
    screen["adoption"] = json!({
        "moved": outcome.moved.len(),
        "refused": refused.collect::<Vec<_>>(),
    });
    job.finish(handler, &fence, screen, Some(&moving.skus))
        .await?;
    if outcome.refused.is_empty() {
        job.announce(handler, context).await?;
    }
    Ok(())
}

fn shown(screen: &Screen) -> Result<Value, Error> {
    serde_json::to_value(screen).map_err(|_| Error::State)
}

impl Claim {
    async fn take(handler: &Handler<'_>) -> Result<Option<Self>, Error> {
        let rows = handler.rows(CLAIM, &[]).await?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        let request: Option<Value> = get(row, "request")?;
        let request = request.unwrap_or_default();
        let remaining: i32 = get(row, "remainingMs")?;
        let skus: Value = get(row, "skus")?;
        Ok(Some(Self {
            binding: get(row, "bindingId")?,
            account: get(row, "accountId")?,
            connection: get(row, "connectionId")?,
            fence: get(row, "fence")?,
            lease: get(row, "lease")?,
            action: serde_json::from_value(request["action"].clone()).ok(),
            moving: request["moving"] == true,
            context: context(&request["context"]),
            checkpoint: get(row, "checkpoint")?,
            skus: serde_json::from_value(skus).map_err(|_| Error::State)?,
            attempts: get(row, "attempts")?,
            restarts: get(row, "restarts")?,
            remaining: Duration::from_millis(remaining.try_into().map_err(|_| Error::State)?),
            started: whole_ms(get(row, "startedAt")?)?,
            reservation: get(row, "censusReservation")?,
        }))
    }

    /// The seller's setup and last check, if they are still those the seller saw.
    async fn standing(&self, pass: &Pass<'_, '_>, handler: &Handler<'_>) -> Result<State, Stop> {
        let state = state::read(pass, handler, &self.account, &self.connection).await?;
        if state.standing()? != self.fence || state.scope.binding_id != self.binding {
            return Err(Refusal::GenerationConflict.into());
        }
        Ok(state)
    }

    /// Keeps how far it got, and returns how often it started over.
    async fn save(&self, handler: &Handler<'_>, so_far: &Checkpoint) -> Result<i32, Stop> {
        let [checked, total] = [so_far.checked, so_far.total].map(i32::try_from);
        let (Ok(checked), Ok(total)) = (checked, total) else {
            return Err(Error::State.into());
        };
        let kept = serde_json::to_string(so_far).map_err(|_| Error::State)?;
        let saved = handler
            .rows(SAVE, &[&self.binding, &self.lease, &checked, &total, &kept])
            .await?;
        let saved = saved.first().ok_or(Refusal::GenerationConflict)?;
        Ok(get(saved, "restarts")?)
    }

    /// Holds it for the move, under the fence of the scan that says so.
    async fn extend(&self, handler: &Handler<'_>, fence: &str) -> Result<(), Stop> {
        let held = handler
            .rows(EXTEND, &[&self.binding, &self.lease, &fence])
            .await?;
        held.first().ok_or(Refusal::GenerationConflict)?;
        Ok(())
    }

    /// Shows the seller what was found. The SKUs that were kept stay without `skus`.
    async fn finish(
        &self,
        handler: &Handler<'_>,
        fence: &str,
        result: Value,
        skus: Option<&str>,
    ) -> Result<(), Stop> {
        let result = result.to_string();
        let held = handler
            .rows(
                FINISH,
                &[&self.binding, &self.lease, &result, &fence, &skus],
            )
            .await?;
        held.first().ok_or(Refusal::GenerationConflict)?;
        Ok(self.settle(handler).await?)
    }

    /// Gives back the calls it did not use.
    async fn settle(&self, handler: &Handler<'_>) -> Result<(), Error> {
        if let Some(reservation) = &self.reservation {
            budget::settle(handler, reservation).await?;
        }
        Ok(())
    }

    /// Ends it, or has it tried again where that may help. A choice that was refused
    /// changes no link: what the last check found counts again, beside the refusal.
    async fn interrupt(&self, handler: &mut Handler<'_>, reason: Refusal) -> Result<(), Error> {
        let reason = reason.as_str();
        let left = handler
            .rows(INTERRUPT, &[&self.binding, &self.lease, &reason])
            .await?;
        let Some(left) = left.first() else {
            return Ok(());
        };
        if get::<&str>(left, "state")? == "checking" {
            return Ok(());
        }
        self.settle(handler).await?;
        match &self.context {
            Some(context) => self.announce(handler, context).await,
            None => Ok(()),
        }
    }

    /// Something may have been held back while the check ran. This has the connection
    /// looked at again, though no scan was committed.
    async fn announce(&self, handler: &mut Handler<'_>, context: &Context) -> Result<(), Error> {
        let stream = format!("channels.ebay-listing-check-{}", self.lease);
        let finished = Decided {
            kind: "channels.ebay-listing-check.finished",
            payload: json!({ "connectionId": self.connection }),
        };
        handler.append(context, &stream, 0, &[finished]).await
    }
}
