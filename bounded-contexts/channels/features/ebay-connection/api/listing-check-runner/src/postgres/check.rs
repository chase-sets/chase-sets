//! One check a seller asked for: what they have on eBay, beside their stock here
//! (`processListingCheck`).
use super::{
    Pass, Stop, budget, by, context, get, now, origins,
    sales::{self, Since},
    state::{self, State, commit, record},
    stock::{Identity, matching},
    whole_ms,
};
use crate::{
    Keep, Refusal,
    census::{self, Census},
    described::described,
    matching::{Action, Facts, matched},
    moves::{self, Chosen, Move},
    offers::{self, Before, Checkpoint, Observed},
    origins::Reading,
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
/// How long eBay has for one request to move listings.
pub(crate) const MOVING: Duration = Duration::from_secs(45);
/// Until when at the latest, so that its answer is recorded within the pass.
pub(crate) const MOVED: Duration = Duration::from_secs(65);
/// Nothing is asked with less time than this for the answer.
pub(crate) const LEAST: Duration = Duration::from_secs(20);
/// How many seconds eBay has to show what it moved before it is read again.
pub(crate) const SETTLE: i32 = 10;
/// How often it is read for that.
pub(crate) const LOOKS: u32 = 3;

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
/// The passes that follow ask eBay for the move this says was confirmed.
pub(crate) const BEGIN_MOVE: &str = "UPDATE channels_ebay_listing_checks SET fence=$3,request=request||$4::text::jsonb,skus=$5::text::jsonb,
   checked=0,total=NULL,checkpoint=NULL,lease_id=NULL,attempts=0,restarts=0,due_at=now()
   WHERE binding_id=$1 AND lease_id=$2::text::uuid AND due_at>clock_timestamp() RETURNING binding_id";
/// It is held for eBay's answer, or given back for the next pass after some seconds. What an
/// earlier reading of eBay found is forgotten.
pub(crate) const SAVE_MOVE: &str = "UPDATE channels_ebay_listing_checks SET request=request||jsonb_build_object('move',$3::text::jsonb),
   lease_id=CASE WHEN $4::integer IS NULL THEN lease_id END,
   attempts=CASE WHEN $4 IS NULL THEN attempts ELSE 0 END,checked=0,total=NULL,checkpoint=NULL,
   due_at=clock_timestamp()+make_interval(secs=>coalesce($4,90))
   WHERE binding_id=$1 AND lease_id=$2::text::uuid AND due_at>clock_timestamp() RETURNING binding_id";
pub(crate) const FINISH: &str = "UPDATE channels_ebay_listing_checks SET state='complete',result=$3::text::jsonb,fence=$4,skus=coalesce($5::text::jsonb,skus),
   request=NULL,checkpoint=NULL,lease_id=NULL
   WHERE binding_id=$1 AND lease_id=$2::text::uuid AND due_at>clock_timestamp() RETURNING binding_id";
pub(crate) const INTERRUPT: &str = "UPDATE channels_ebay_listing_checks SET lease_id=NULL,due_at=least(deadline_at,now()+interval '5 seconds'),
    state=CASE WHEN attempts<3 AND $3::text='incomplete' THEN 'checking'
      WHEN request->'action'->>'intent'='scan' THEN 'failed' ELSE 'complete' END,
    result=CASE WHEN attempts<3 AND $3='incomplete' THEN NULL ELSE
      coalesce($4::text::jsonb,'{}')||jsonb_build_object('state','failed','checked',checked,'total',total,'reason',$5::text,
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
    /// eBay is asked for a move the seller confirmed.
    moving: bool,
    /// How far that got. None for one that an earlier release asked for, all in one pass.
    asked: Option<Move>,
    /// The list the seller confirmed something on, for when that does not come to a new one.
    kept: Option<Value>,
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
    /// Listings eBay may have moved that the Inventory API does not show.
    unseen: Vec<String>,
}

/// Takes the check that is due as far as it goes. False when none was.
pub(crate) async fn run(pass: &Pass<'_, '_>) -> Result<bool, Error> {
    let claimed = pass
        .on(async |handler: &mut Handler<'_>| Ok(Claim::take(handler).await?))
        .await;
    let mut job = match claimed {
        Ok(Some(job)) => job,
        Ok(None) => return Ok(false),
        Err(Stop::Failed(error)) => return Err(error),
        Err(Stop::Refused(_)) => return Err(Error::State),
    };
    let mut asked = job.asked.take();
    let came = match check(pass, &job, &mut asked).await {
        Ok(()) => Ok(true),
        Err(Trouble { reason, fault }) => {
            let asked = asked.as_ref();
            let told = pass
                .settle(async |handler: &mut Handler<'_>| {
                    Ok(job.interrupt(handler, reason, asked).await?)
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

/// `asked` is how far a move got, also where this fails.
async fn check(pass: &Pass<'_, '_>, job: &Claim, asked: &mut Option<Move>) -> Result<(), Trouble> {
    // Whoever asked eBay for it stopped before it could say what eBay answered.
    if job.moving && asked.is_none() {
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
    let context = job.context.as_ref().ok_or(Refusal::Incomplete)?;
    if let Some(asked) = asked.as_mut().filter(|asked| asked.looks == 0) {
        return ask(pass, job, asked).await;
    }
    // Once every request is over, eBay is read as for a check the seller asks for.
    let action = match asked {
        Some(_) => &Action::Scan,
        None => job.action.as_ref().ok_or(Refusal::Incomplete)?,
    };
    let before = pass
        .on(async |handler: &mut Handler<'_>| job.standing(pass, handler).await)
        .await?;
    let Some(read) = read(pass, job, &before, asked).await? else {
        return Ok(());
    };
    let asked = asked.as_ref();
    pass.on(async |handler: &mut Handler<'_>| {
        compare(pass, job, handler, (action, context), &read, asked).await
    })
    .await?;
    Ok(())
}

/// Asks eBay to move the next few listings, or ends the asking. One request a pass, so that
/// other sellers' checks go on between them.
async fn ask(pass: &Pass<'_, '_>, job: &Claim, asked: &mut Move) -> Result<(), Trouble> {
    asked.without_request();
    let listings = asked.next(job.remaining);
    if listings.is_empty() {
        asked.looks = 1;
        pass.on(async |handler: &mut Handler<'_>| {
            job.save_move(handler, asked, Some(SETTLE)).await
        })
        .await?;
        return Ok(());
    }
    let before = pass
        .on(async |handler: &mut Handler<'_>| job.standing(pass, handler).await)
        .await?;
    if Instant::now() + LEAST > pass.at(MOVED) {
        pass.on(async |handler: &mut Handler<'_>| job.save_move(handler, asked, Some(0)).await)
            .await?;
        return Ok(());
    }
    asked.sent.clone_from(&listings);
    pass.on(async |handler: &mut Handler<'_>| job.save_move(handler, asked, None).await)
        .await?;
    // It is never asked for again before eBay was read.
    let until = pass.at(MOVED).min(Instant::now() + MOVING);
    let answer = timeout_at(until, moves::ask(pass.ebay, &before.token, &listings)).await;
    asked.record(answer.unwrap_or_else(|_| moves::unclear(&listings)));
    pass.settle(async |handler: &mut Handler<'_>| job.save_move(handler, asked, Some(0)).await)
        .await?;
    Ok(())
}

/// Everything the seller has on eBay, as far as one attempt gets. None where eBay is read
/// again for listings it does not show as moved yet.
async fn read(
    pass: &Pass<'_, '_>,
    job: &Claim,
    before: &State,
    asked: &mut Option<Move>,
) -> Result<Option<Read>, Trouble> {
    let until = pass.at(READ).min(Instant::now() + job.remaining);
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
        let mut unseen = Vec::new();
        if let Some(asked) = asked.as_mut() {
            let inside = found.offers.iter();
            let inside = inside.map(|one| one.offer.listing_id.as_str()).collect();
            unseen = asked.unseen(&inside);
            if !unseen.is_empty() && asked.looks < LOOKS {
                asked.looks += 1;
                let wait = Some(SETTLE);
                keeping
                    .on(async |handler: &mut Handler<'_>| job.save_move(handler, asked, wait).await)
                    .await?;
                return Ok(None);
            }
            asked.settle(&inside);
        }
        // It resumes only with the inventory it was kept beside.
        let census = if before.census {
            census::discover(pass.ebay, &before.token, found.kept, &mut keeping).await?
        } else {
            Census::NeedsAccess
        };
        // Without the search there is no list to go on with, and the one before the move stays.
        if asked.is_some() && !matches!(census, Census::Complete(_)) {
            return Err(Refusal::Incomplete.into());
        }
        // One that is shown nowhere would release its stock, while eBay may still sell it.
        let listed = |id: &String| census.listings().iter().any(|one| one.listing_id == *id);
        if !unseen.iter().all(listed) {
            return Err(Refusal::AdoptionUncertain.into());
        }
        let links = before.head.as_ref();
        let links = links.map_or(&[][..], |head| &head.scan.assigned);
        Ok(Some(Read {
            offers: described(found.offers, &census, &job.connection, links),
            skus: found.skus,
            quantities,
            census,
            unseen,
        }))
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

/// Compares what was read with the seller's stock, and commits it. Listings the seller chose
/// to move are left for the passes that follow.
async fn compare(
    pass: &Pass<'_, '_>,
    job: &Claim,
    handler: &mut Handler<'_>,
    (action, context): (&Action, &Context),
    read: &Read,
    asked: Option<&Move>,
) -> Result<(), Stop> {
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
    // The scan stops saying that eBay was asked to move what it surely did not.
    let not_moved = asked.map(Move::not_moved).unwrap_or_default();
    let known = previous.map(|scan| {
        let mut scan = scan.clone();
        scan.adopted.retain(|id| !not_moved.contains(id.as_str()));
        scan
    });
    let found = matched(&Facts {
        scope: &state.scope,
        observed: &read.offers,
        stock: &stock,
        previous: known.as_ref(),
        action,
        census: &read.census,
        open: &read.unseen,
    })?;
    let mut screen = serde_json::to_value(&found.screen).map_err(|_| Error::State)?;
    if let Some(asked) = asked {
        screen["adoption"] = asked.result();
    }
    let reading = Reading::of(&read.offers, &read.census, &read.unseen);
    let (account, binding) = (&job.account, &state.scope.binding_id);
    if !state.scope.writable {
        origins::found(handler, account, binding, reading.as_ref(), job.started).await?;
        job.finish(handler, &job.fence, screen, None).await?;
        return Ok(job.announce(handler, context).await?);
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
    origins::found(handler, account, binding, reading.as_ref(), job.started).await?;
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
        let listings = read.census.listings().iter();
        let titles: HashMap<_, _> = listings.map(|one| (&one.listing_id, &one.title)).collect();
        let chosen = found.adopt.into_iter().map(|id| Chosen {
            title: titles.get(&id).copied().cloned().flatten(),
            id,
        });
        let asked = Move::start(chosen.collect());
        return job
            .begin_move(handler, &fence, &screen, &asked, &skus)
            .await;
    }
    job.finish(handler, &fence, screen, Some(&skus)).await?;
    if !changed {
        job.announce(handler, context).await?;
    }
    Ok(())
}

impl Claim {
    async fn take(handler: &Handler<'_>) -> Result<Option<Self>, Error> {
        let rows = handler.rows(CLAIM, &[]).await?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        let request: Option<Value> = get(row, "request")?;
        let mut request = request.unwrap_or_default();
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
            asked: serde_json::from_value(request["move"].clone()).ok(),
            kept: request
                .get_mut("kept")
                .map(Value::take)
                .filter(Value::is_object),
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
        let context = self.context.as_ref();
        if state.standing()? != self.fence
            || state.scope.binding_id != self.binding
            || context.is_none_or(|context| context.audit.for_account_id != self.account)
        {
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

    /// Hands a confirmed move to the passes that follow, under the fence of the scan that says
    /// eBay was asked for it.
    async fn begin_move(
        &self,
        handler: &Handler<'_>,
        fence: &str,
        kept: &Value,
        asked: &Move,
        skus: &str,
    ) -> Result<(), Stop> {
        let request = json!({ "moving": true, "kept": kept, "move": asked }).to_string();
        let held = handler
            .rows(
                BEGIN_MOVE,
                &[&self.binding, &self.lease, &fence, &request, &skus],
            )
            .await?;
        held.first().ok_or(Refusal::GenerationConflict)?;
        Ok(())
    }

    /// Keeps how far a move got. The check is given back for the next pass after `wait`
    /// seconds, or else held for what eBay is about to answer.
    async fn save_move(
        &self,
        handler: &Handler<'_>,
        asked: &Move,
        wait: Option<i32>,
    ) -> Result<(), Stop> {
        let asked = serde_json::to_string(asked).map_err(|_| Error::State)?;
        let held = handler
            .rows(SAVE_MOVE, &[&self.binding, &self.lease, &asked, &wait])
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
    /// changes no link: what the last check found counts again, beside the refusal. A move
    /// was not confirmed, whatever stopped it, and the seller reads how far it got.
    async fn interrupt(
        &self,
        handler: &mut Handler<'_>,
        reason: Refusal,
        asked: Option<&Move>,
    ) -> Result<(), Error> {
        let told = asked
            .map_or(reason, |_| Refusal::AdoptionUncertain)
            .as_str();
        let kept = self.kept.clone().map(|mut kept| {
            // Nothing on a list can be confirmed once it is out of date or eBay was asked for
            // a move.
            if self.moving || reason == Refusal::GenerationConflict {
                kept["proof"] = "".into();
            }
            if let Some(asked) = asked {
                kept["adoption"] = asked.result();
            }
            kept.to_string()
        });
        let reason = reason.as_str();
        let left = handler
            .rows(
                INTERRUPT,
                &[&self.binding, &self.lease, &reason, &kept, &told],
            )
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
