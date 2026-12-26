//! The fourth step, `resumeEndedRuns`: what an ended manual sync still holds
//! paused goes back on sale. The job holds no seller grant, so an extension that
//! checked in on time is its proof that the seller's sales are seen again.
use super::{CHANNELS, Pass, acting, execute, get, instant, rows};
use chase_sets_marketplace_inbound_clamp_releaser::{
    Run,
    postgres::{Recovered, recover},
};
use chase_sets_projection_runner::postgres::{
    Error, Handler,
    steps::{Fault, Steps},
};
use std::time::Duration;
use tokio_postgres::{Row, types::ToSql};

/// `channelSyncRunTerminalStates`.
pub(crate) const ENDED: [&str; 7] = [
    "applied",
    "validation-rejected",
    "application-unknown",
    "superseded",
    "stale-basis",
    "abandoned",
    "staged-applied",
];

// The statements keep the incumbent's text, where it has one; the tests compare
// them with it.
pub(crate) const HOLDING: &str = "SELECT held.run_id,held.connection_id,held.account_id
           FROM channels_manual_sync_clamp_status AS held
           JOIN channel_sync_runs AS run ON run.run_id=held.run_id
           JOIN channel_connections AS connection ON connection.connection_id=held.connection_id
            AND connection.status IN ('active','paused')
           JOIN channel_connector_pairings AS pairing ON pairing.connection_id=held.connection_id
            AND pairing.state='paired'
           JOIN channel_connector_liveness_authority AS seen ON seen.connection_id=held.connection_id
            AND seen.live_pairing_id=pairing.pairing_id AND seen.heartbeat_due_at > $2::timestamptz
          WHERE held.state<>'released' AND run.state = ANY($1::text[])
          ORDER BY held.updated_at,held.run_id LIMIT 20";
/// The two rows `putListingsBack` asks for, of a run that has ended.
const RUN: &str = "SELECT run.revision
       FROM channel_sync_runs AS run
       JOIN channels_manual_sync_clamp_status AS held ON held.run_id=run.run_id
      WHERE run.run_id=$1 AND held.connection_id=$2 AND held.account_id=$3
        AND run.state = ANY($4::text[])";
/// The listings of `readRun`'s members.
const MEMBERS: &str =
    "SELECT listing_id FROM channel_sync_run_rows WHERE run_id=$1 ORDER BY ordinal";
pub(crate) const STATUS: &str = "UPDATE channels_manual_sync_clamp_status
        SET state=$4,run_revision=$5,requested_listing_count=$6,affected_listing_count=$7,updated_at=now()
      WHERE run_id=$1 AND connection_id=$2 AND account_id=$3 AND run_revision <= $5";
pub(crate) const LATER: &str =
    "UPDATE channels_manual_sync_clamp_status SET updated_at=now() WHERE run_id=$1";

/// An ended run that still holds listings.
struct Ended {
    id: String,
    connection: String,
    account: String,
}

/// What it was over.
struct Members {
    revision: i64,
    listings: Vec<String>,
}

pub(super) async fn release_listings(pass: &mut Pass<'_, '_>) -> Result<(), Error> {
    let due = async |handler: &mut Handler<'_>| {
        let values: [&(dyn ToSql + Sync); 2] = [&ENDED.as_slice(), &instant()?];
        let due = rows(handler, HOLDING, &values).await?;
        let ended = |row: &Row| {
            Ok(Ended {
                id: get(row, 0)?,
                connection: get(row, 1)?,
                account: get(row, 2)?,
            })
        };
        due.iter().map(ended).collect()
    };
    pass.step("ended-runs", due, |run| &run.id, release).await
}

/// Whether the run holds nothing any more.
async fn release(steps: &mut Steps<'_>, ended: &Ended, until: Duration) -> Result<u64, Fault> {
    let released = put_back(steps, ended, until).await;
    if matches!(released, Err(Fault::Failed(_))) {
        // It goes to the back of the line, so it never keeps the others waiting.
        steps
            .on(CHANNELS, async |handler: &mut Handler<'_>| {
                execute(handler, LATER, &[&ended.id]).await
            })
            .await?;
    }
    released
}

/// `putListingsBack`.
async fn put_back(steps: &mut Steps<'_>, ended: &Ended, until: Duration) -> Result<u64, Fault> {
    let members = steps
        .on(CHANNELS, async |handler: &mut Handler<'_>| {
            members(handler, ended).await
        })
        .await?;
    let Some(Members { revision, listings }) = members else {
        return Ok(0);
    };
    let run = Run {
        account: &ended.account,
        connection: &ended.connection,
        id: &ended.id,
    };
    let context = acting(&ended.account);
    let Recovered {
        examined,
        held,
        failed,
    } = recover(steps, &context, &run, &listings, until).await?;
    let state = if held == 0 { "released" } else { "engaged" };
    steps
        .on(CHANNELS, async |handler: &mut Handler<'_>| {
            let count = |count: usize| i32::try_from(count).map_err(|_| Error::State);
            let (requested, affected) = (count(listings.len())?, count(examined)?);
            let values: [&(dyn ToSql + Sync); 7] = [
                &ended.id,
                &ended.connection,
                &ended.account,
                &state,
                &revision,
                &requested,
                &affected,
            ];
            execute(handler, STATUS, &values).await
        })
        .await?;
    match failed {
        Some(code) => Err(Fault::Failed(code)),
        None => Ok(u64::from(held == 0)),
    }
}

async fn members(handler: &Handler<'_>, ended: &Ended) -> Result<Option<Members>, Error> {
    let values: [&(dyn ToSql + Sync); 4] = [
        &ended.id,
        &ended.connection,
        &ended.account,
        &ENDED.as_slice(),
    ];
    let runs = rows(handler, RUN, &values).await?;
    let Some(run) = runs.first() else {
        return Ok(None);
    };
    let listings = rows(handler, MEMBERS, &[&ended.id]).await?;
    Ok(Some(Members {
        revision: get(run, 0)?,
        listings: listings
            .iter()
            .map(|row| get(row, 0))
            .collect::<Result<_, _>>()?,
    }))
}
