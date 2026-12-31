//! Gives a seller the file of a run of theirs, or pauses its listings once more: `claimAndDownload`, `retryClamp`
//! and `pauseRunListings` of the TypeScript.
//!
//! What the channel sells reaches Chase Sets only while the seller's extension is paired. Without it the listings of
//! the file are off sale here from before the seller has it until the run ends, so that no card sells twice.

use super::{
    ACTION, INVALID, STALE, Said, Stop, UNAVAILABLE,
    end::{Theirs, acting, is_empty},
    listings::{self, Ended, Job, UNTIL, marketplace},
    panel::{ENDS, Shown},
    run::Run,
    step::{self, Step},
};
use crate::{closing::MARKETPLACE, inbound::Coverage};
use chase_sets_api_mounts::{Answer, Body, Failed, File, Query};
use chase_sets_event_store::room;
use chase_sets_marketplace_inbound_clamp_releaser::postgres::{
    follow, leaves_any, moved, sale, take, unconfirmed,
};
use chase_sets_projection_runner::postgres::Handler;
use http::{HeaderName, HeaderValue, StatusCode};
use serde_json::Value;
use std::{collections::HashSet, sync::Arc, time::Instant};

const CSV: &str = "text/csv; charset=utf-8";
const REVISION: HeaderName = HeaderName::from_static("x-channel-sync-run-revision");
const STILL: Stop = Stop::Refused(StatusCode::CONFLICT, "inbound-clamp-recovery");

/// What an attempt that paused only some listings left behind, once nothing needs to be paused.
pub const NEEDLESS: &str = "UPDATE channels_manual_sync_clamp_status SET state='engaged',updated_at=now() WHERE run_id=$1 AND state='recovery'";
/// `recordClampStatus`
pub const RECORD: &str = "INSERT INTO channels_manual_sync_clamp_status
     (run_id,connection_id,account_id,run_revision,state,requested_listing_count,affected_listing_count,updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,now())
     ON CONFLICT (run_id) DO UPDATE SET
       state=EXCLUDED.state,
       requested_listing_count=EXCLUDED.requested_listing_count,
       affected_listing_count=EXCLUDED.affected_listing_count,
       updated_at=EXCLUDED.updated_at,
       run_revision=EXCLUDED.run_revision
     WHERE channels_manual_sync_clamp_status.connection_id=EXCLUDED.connection_id
       AND channels_manual_sync_clamp_status.account_id=EXCLUDED.account_id
       AND channels_manual_sync_clamp_status.run_revision <= EXCLUDED.run_revision";
/// `reopenEndedRun`, but for the row it tells.
pub const REOPEN: &str =
    "UPDATE channels_manual_sync_clamp_status SET state='engaged',updated_at=now()
      WHERE run_id=$1 AND connection_id=$2 AND account_id=$3 AND state='released'";

impl Shown<'_> {
    /// `POST /{connectionId}/manual-sync/runs/{runId}/retry-clamp`
    pub async fn retry(self, run: &str, query: &Query, body: Body) -> Result<Answer, Failed> {
        let revision = match self.asked(run, query, body).await? {
            Ok(revision) => revision,
            Err(answer) => return Ok(answer),
        };
        match self.retried(run, revision).await {
            Ok(panel) => Ok(Answer::ok(panel)),
            Err(stop) => stop.answer(),
        }
    }

    /// `POST /{connectionId}/manual-sync/runs/{runId}/download`
    pub async fn download(self, run: &str, query: &Query, body: Body) -> Result<Answer, Failed> {
        let revision = match self.asked(run, query, body).await? {
            Ok(revision) => revision,
            Err(answer) => return Ok(answer),
        };
        match self.claimed(run, revision).await {
            Ok((run, file)) => {
                let name = format!("tcgplayer-staged-{}.csv", run.text("run_id")?);
                let mut answer = Answer::file(File::whole(CSV, name, file));
                let revision = HeaderValue::from(run.revision()?);
                answer.headers.push((REVISION, revision));
                Ok(answer)
            }
            Err(stop) => stop.answer(),
        }
    }

    /// The revision the caller saw, or what they are answered instead.
    async fn asked(
        &self,
        run: &str,
        query: &Query,
        body: Body,
    ) -> Result<Result<i64, Answer>, Failed> {
        let body = match body.read().await {
            Ok(body) => body,
            Err(refused) => return Ok(Err(refused)),
        };
        if !is_empty(&body) {
            return INVALID.answer().map(Err);
        }
        match self.theirs(run).fence(query) {
            Ok(revision) => Ok(Ok(revision)),
            Err(stop) => stop.answer().map(Err),
        }
    }

    async fn retried(self, id: &str, revision: i64) -> Result<Value, Stop> {
        let (session, run) = self.theirs(id).begin(revision, "composed").await?;
        drop(session);
        self.pause(&run).await?;
        self.panel(self.connection().await?, Some(run)).await
    }

    async fn claimed(self, id: &str, revision: i64) -> Result<(Run, String), Stop> {
        let (session, run) = self.theirs(id).begin(revision, "composed").await?;
        drop(session);
        self.pause(&run).await?;
        let file = file(run.header()?, run.members()).await?;
        match self.claim(run, revision).await {
            Ok(run) => Ok((run, file)),
            Err(stop) => {
                // The run may have ended while its listings were being paused.
                self.theirs(id).offer_ended_back(Instant::now()).await;
                Err(stop)
            }
        }
    }

    /// `claimRun`
    async fn claim(&self, run: Run, revision: i64) -> Result<Run, Stop> {
        let mut session = self.db.session().await?;
        let run = run.again(&mut session).await?;
        if run.revision()? != revision {
            return Err(STALE);
        }
        step::take(&mut session, run, Step::Claimed, self.context).await
    }

    /// `pauseRunListings`
    async fn pause(&self, run: &Run) -> Result<(), Stop> {
        let of = Ended::of(run)?;
        let listings = of.listings();
        let once: HashSet<&String> = listings.iter().collect();
        if listings.is_empty() || once.len() != listings.len() {
            return Err(ACTION);
        }
        let id = run.text("run_id")?;
        let coverage = self.inbound().coverage().await.map_err(|_| UNAVAILABLE)?;
        if coverage == Coverage::Live {
            // They go back on sale when the run ends.
            let mut session = self.db.session().await?;
            session.execute(NEEDLESS, &Said::all(&[id.into()])).await?;
            return Ok(());
        }
        // On record first, so that a pause which outlives this request can still be found and undone. A record at a
        // later revision means that the run has moved on, also while its own row shows an older state.
        let (revision, asked) = (run.revision()?, listings.len());
        if !self.record(id, revision, "engaged", (asked, 0)).await? {
            return Err(ACTION);
        }
        let theirs = self.theirs(id);
        let engaged = engage(theirs, listings.to_vec()).await;
        // It may have ended, and put its listings back while some were still being paused.
        let of = [id, self.which.id, self.which.account].map(Said::from);
        let mut session = self.db.session().await?;
        let reopened = session.execute(REOPEN, &Said::all(&of)).await?;
        drop(session);
        if reopened > 0 {
            theirs.offer_ended_back(Instant::now()).await;
        }
        let (is_engaged, affected) = engaged?;
        let state = if is_engaged { "engaged" } else { "recovery" };
        if !self.record(id, revision, state, (asked, affected)).await? {
            return Err(ACTION);
        }
        is_engaged.then_some(()).ok_or(STILL)
    }

    /// False when nothing was recorded, because the record belongs to a later revision of the run.
    async fn record(
        &self,
        run: &str,
        revision: i64,
        state: &str,
        (asked, affected): (usize, usize),
    ) -> Result<bool, Failed> {
        let numbers = [
            revision.to_string(),
            asked.to_string(),
            affected.to_string(),
        ];
        let [revision, asked, affected] = &numbers;
        let (connection, account) = (self.which.id, self.which.account);
        let said = [run, connection, account, revision, state, asked, affected].map(Said::from);
        let mut session = self.db.session().await?;
        Ok(session.execute(RECORD, &Said::all(&said)).await? == 1)
    }
}

impl Theirs<'_> {
    /// `offerListingsBack`: a run that has not ended is left alone.
    pub(super) async fn offer_ended_back(self, began: Instant) {
        let ended = async {
            let mut session = self.db.session().await?;
            match Run::read(&mut session, self.run).await? {
                Some(run) if ENDS.contains(&run.text("state")?) => Ended::of(&run).map(Some),
                _ => Ok(None),
            }
        };
        if let Ok::<_, Failed>(Some(ended)) = ended.await {
            listings::offer_back(self, ended, began).await;
        }
    }
}

/// `engage`: takes every listing of the run's items off sale that is on sale, and holds it. With whether it holds
/// them all goes how many that are. After `UNTIL` no further listing is begun, so that the caller has their answer
/// in time; asked again, it goes on with the rest.
async fn engage(of: Theirs<'_>, listings: Vec<String>) -> Result<(bool, usize), Stop> {
    let began = Instant::now();
    let is_over = move || began.elapsed() >= UNTIL;
    let job = Arc::new(Job::of(of, acting(of.context), listings));
    if !job.run().takes(&job.listings) {
        return Err(Failed("a run is over listings nobody can pause".into()).into());
    }
    let on = of.marketplace;

    let look = async |handler: &mut Handler<'_>, job: &Job| {
        unconfirmed(handler, &job.run(), &job.listings).await
    };
    for other in marketplace(on, &job, look).await.map_err(unasked)?.0 {
        if is_over() {
            break;
        }
        let other = Arc::new(other);
        let settle = async move |handler: &mut Handler<'_>, job: &Job| {
            other.settle(handler, &job.context, &job.account).await
        };
        // Whether it was settled is seen when the listings are read.
        reached(marketplace(on, &job, settle).await)?;
    }
    follow_moved(of, &job, &is_over).await?;

    let look = async move |handler: &mut Handler<'_>, job: &Job| {
        sale(handler, &job.run(), &job.listings, &is_over).await
    };
    let (found, _) = marketplace(on, &job, look).await.map_err(unasked)?;
    let found = found.ok_or_else(|| Failed("a listing of a run is not there".into()))?;
    let affected = found.affected();
    let mut holds_all = !found.in_recovery && found.unsettled == 0;
    let found = Arc::new(found);
    for at in 0..found.takes.len() {
        if is_over() {
            holds_all = false;
            break;
        }
        let one = Arc::clone(&found);
        let hold = async move |handler: &mut Handler<'_>, job: &Job| {
            take(handler, &job.context, &job.run(), &one.takes[at]).await
        };
        match reached(marketplace(on, &job, hold).await)? {
            Some((is_held, events)) => {
                of.commits.record_ids(MARKETPLACE, events);
                holds_all &= is_held;
            }
            None => holds_all = false,
        }
    }

    // An order may have taken units from a listing since it was paused.
    follow_moved(of, &job, &is_over).await?;
    if holds_all {
        let look = async move |handler: &mut Handler<'_>, job: &Job| {
            leaves_any(handler, &job.run(), &job.listings, &found, &is_over).await
        };
        holds_all = !marketplace(on, &job, look).await.map_err(unasked)?.0;
    }
    Ok((holds_all, affected))
}

/// `followHeldPauses`
async fn follow_moved(
    of: Theirs<'_>,
    job: &Arc<Job>,
    is_over: &(dyn Fn() -> bool + Sync),
) -> Result<(), Stop> {
    let look = async |handler: &mut Handler<'_>, job: &Job| {
        moved(handler, &job.run(), &job.listings).await
    };
    let (listings, _) = marketplace(of.marketplace, job, look)
        .await
        .map_err(unasked)?;
    for listing in listings {
        if is_over() {
            break;
        }
        let one = async move |handler: &mut Handler<'_>, job: &Job| {
            follow(handler, &job.run(), &listing).await
        };
        reached(marketplace(of.marketplace, job, one).await)?;
    }
    Ok(())
}

/// None for a listing that could not be decided on, which the run then does not hold.
fn reached<T>(done: Result<T, listings::Stop>) -> Result<Option<T>, Stop> {
    match done {
        Ok(done) => Ok(Some(done)),
        Err(listings::Stop::Ends) => Err(unasked(listings::Stop::Ends)),
        Err(_) => Ok(None),
    }
}

fn unasked(_: listings::Stop) -> Stop {
    Failed("Marketplace could not be asked to pause listings".into()).into()
}

/// `planStagedImportBatches`: the file of a run, which has a row for each member that changes something.
async fn file(header: Vec<&str>, members: &[Value]) -> Result<String, Stop> {
    let cells = members
        .iter()
        .filter_map(|member| member["csvRow"].as_object());
    let cells: Vec<_> = cells.collect();
    if cells.is_empty() {
        return Err(ACTION);
    }
    let named = |row: &serde_json::Map<String, Value>| -> usize {
        let values = header.iter().filter_map(|name| row.get(*name)?.as_str());
        values.map(|value| value.len() + 3).sum()
    };
    let long = cells
        .iter()
        .map(|row| named(row) + header.len() + 2)
        .sum::<usize>();
    room::makes(long).await?;
    let mut file = String::with_capacity(long);
    line(&mut file, header.iter().copied());
    for row in cells {
        file.push_str("\r\n");
        let value = |name: &&str| row.get(*name).and_then(Value::as_str).unwrap_or_default();
        line(&mut file, header.iter().map(value));
    }
    Ok(file)
}

/// One record of `serializeCsv`.
fn line<'a>(file: &mut String, fields: impl Iterator<Item = &'a str>) {
    for (at, field) in fields.enumerate() {
        if at > 0 {
            file.push(',');
        }
        // `quoteCsvField`
        if field.contains(['"', ',', '\r', '\n']) {
            file.push('"');
            file.push_str(&field.replace('"', "\"\""));
            file.push('"');
        } else {
            file.push_str(field);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn a_file_has_the_rows_that_change_something() {
        let header = vec!["TCGplayer Id", "Product Name", "Add to Quantity"];
        let members = [
            json!({ "csvRow": { "Add to Quantity": "2", "TCGplayer Id": "7", "Product Name": "Ash, \"Blaine\"" } }),
            json!({ "csvRow": null }),
            // What the header does not name is not in it, and what a row lacks is empty.
            json!({ "csvRow": { "TCGplayer Id": "8", "Add to Quantity": "-1", "Other": "x" } }),
            json!({ "csvRow": { "Product Name": "a\nb" } }),
        ];
        let told = file(header.clone(), &members).await.unwrap();
        let rows = [
            "TCGplayer Id,Product Name,Add to Quantity",
            "7,\"Ash, \"\"Blaine\"\"\",2",
            "8,,-1",
            ",\"a\nb\",",
        ];
        assert_eq!(told, rows.join("\r\n"));
        assert_eq!(file(header, &members[1..2]).await, Err(ACTION));
    }
}
