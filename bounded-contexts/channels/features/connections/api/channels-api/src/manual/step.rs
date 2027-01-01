//! A run on its way to its end: `transition` of the TypeScript, for the steps that do not end it.

use super::{Said, Stop, run::Run};
use crate::{read_on, text};
use chase_sets_api_mounts::{Failed, rows};
use chase_sets_channels_sync_run_runner::{Plan, Statement, TRANSITIONED, plan};
use chase_sets_event_store::{Append, Context, Expected, NewEvent, Session, Stored, append};
use chase_sets_projection_runner::Fact;
use serde_json::{Value, json};

const WRITTEN: &str = "SELECT recorded_at FROM event_store_events WHERE event_id=$1";

/// What becomes of a run.
#[derive(Clone, Copy)]
pub enum Step<'a> {
    /// The seller has its file.
    Claimed,
    /// They gave it to TCGplayer.
    Uploaded { at: &'a str, file: &'a str },
}

/// Stores the step and projects it, and answers with the run as it is then.
pub async fn take(
    session: &mut Session,
    run: Run,
    step: Step<'_>,
    context: &Context,
) -> Result<Run, Stop> {
    let (to, at, file) = match step {
        Step::Claimed => ("claimed", None, None),
        Step::Uploaded { at, file } => ("awaiting-verification", Some(at), Some(file)),
    };
    let (id, revision) = (run.text("run_id")?, run.revision()?);
    let event = NewEvent {
        kind: TRANSITIONED,
        payload: json!({
            "runId": id,
            "reservationId": run.text("reservation_id")?,
            "expectedRevision": revision,
            "fromState": run.text("state")?,
            "toState": to,
            "verificationSnapshotId": null,
            "verificationSnapshotGeneration": null,
            "uploadAttemptedAt": at,
            "uploadFileName": file,
            "importSummary": null,
            "stagedReadback": null,
        }),
        metadata: Value::Null,
    };
    let stream = &stream(id);
    session.begin().await?;
    let stored = append(
        session,
        Append {
            stream,
            // A run begins with its first event, and each other is a revision of it.
            expected: Expected::Version(revision + 1),
            context,
            events: &[event],
        },
    )
    .await?;
    let stored = stored.into_iter().next().ok_or_else(rows::unread)?;
    project(session, stream, stored).await?;
    let run = run.again(session).await?;
    session.commit().await?;
    Ok(run)
}

pub fn stream(run: &str) -> String {
    format!("channels.tcgplayer-sync-run-{run}")
}

/// What the projection makes of an event of a run that was just stored.
fn planned(stream: &str, stored: Stored, at: &str) -> Result<Plan, Failed> {
    let fact = Fact {
        recorded_at: at.to_owned(),
        occurred_at: at.to_owned(),
        id: stored.id,
        stream: stream.to_owned(),
        version: stored.version,
        position: stored.position,
        kind: stored.kind,
        payload: stored.payload,
        trace_id: None,
    };
    match plan(&fact) {
        Ok(Some(plan)) => Ok(plan),
        _ => Err(Failed(
            "an event of a run is none the projection takes".into(),
        )),
    }
}

/// Whether the projection would take it as the first event of a run.
pub fn begins(stream: &str, event: &NewEvent, at: &str) -> bool {
    let fact = Fact {
        recorded_at: at.to_owned(),
        occurred_at: at.to_owned(),
        id: String::new(),
        stream: stream.to_owned(),
        version: 1,
        position: 1,
        kind: event.kind.to_owned(),
        payload: event.payload.clone(),
        trace_id: None,
    };
    matches!(plan(&fact), Ok(Some(_)))
}

async fn ran(session: &mut Session, statement: &Statement) -> Result<u64, Failed> {
    let values = statement.values.iter();
    let said: Vec<Said<'_>> = values.map(|value| Said(value.as_deref())).collect();
    Ok(session.execute(statement.sql, &Said::all(&said)).await?)
}

/// `projectChannelSyncRunComposed` of a run whose id nobody had before. The projection takes no time from its event.
pub async fn create(
    session: &mut Session,
    stream: &str,
    stored: Stored,
    at: &str,
) -> Result<(), Failed> {
    let Plan::Create {
        insert,
        members,
        count,
        ..
    } = planned(stream, stored, at)?
    else {
        return Err(Failed("a run does not begin with its first event".into()));
    };
    if ran(session, &insert).await? != 1
        || ran(session, &members).await? != u64::from(count.unsigned_abs())
    {
        return Err(Failed("a run was not made whole".into()));
    }
    Ok(())
}

/// `projectChannelSyncRunTransitioned`, as the projection does it.
pub async fn project(session: &mut Session, stream: &str, stored: Stored) -> Result<(), Failed> {
    let of = [stored.id.as_str()].map(Said::from);
    let written = read_on(session, WRITTEN, &Said::all(&of)).await?;
    let at = text(written.first().ok_or_else(rows::unread)?, "recorded_at")?;
    let Plan::Change { update, .. } = planned(stream, stored, at)? else {
        return Err(Failed("a step does not begin a run".into()));
    };
    match ran(session, &update).await? {
        1 => Ok(()),
        _ => Err(Failed("a run is not at the version of its events".into())),
    }
}
