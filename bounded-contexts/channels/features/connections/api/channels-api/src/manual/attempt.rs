//! What a seller says of a run whose file they gave to TCGplayer: `recordUploadAttempt`.

use super::{
    ACTION, INVALID, STALE, Said, Stop, authorized, instant, required, revision, run::Run,
};
use crate::{configuration::Which, millis, read_on, sent, text};
use chase_sets_api_mounts::{Answer, Body, Failed, rows};
use chase_sets_channels_sync_run_runner::{Plan, TRANSITIONED, plan};
use chase_sets_event_store::{
    Append, Context, Expected, NewEvent, Pool, Session, Stored, append,
    room::changes_only_databases,
};
use chase_sets_projection_runner::{Fact, js};
use serde_json::{Value, json};

const WRITTEN: &str = "SELECT recorded_at FROM event_store_events WHERE event_id=$1";

/// What a caller says of their upload.
struct Attempt<'a> {
    revision: i64,
    at: &'a str,
    file: &'a str,
}

impl<'a> Attempt<'a> {
    /// `readClosedJson`, with what is asked of each of them.
    fn read(sent: &'a Value) -> Result<Self, Stop> {
        const NAMES: [&str; 3] = ["expectedRevision", "uploadAttemptedAt", "fileName"];
        let sent = sent.as_object().ok_or(INVALID)?;
        if sent.len() != NAMES.len() || !NAMES.iter().all(|name| sent.contains_key(*name)) {
            return Err(INVALID);
        }
        let [revised, at, file] = NAMES.map(|name| &sent[name]);
        Ok(Self {
            revision: revision(revised)?,
            at: required(at.as_str())?,
            file: required(file.as_str())?,
        })
    }
}

/// `POST /{connectionId}/manual-sync/runs/{runId}/upload-attempt`
pub async fn attempted(
    db: &Pool,
    which: Which<'_>,
    run: &str,
    body: Body,
    context: &Context,
) -> Result<Answer, Failed> {
    let sent = match sent(body).await {
        Ok(sent) => sent.unwrap_or_default(),
        Err(refused) => return Ok(refused),
    };
    match recorded(db, which, run, &sent, context).await {
        Ok(told) => Ok(Answer::ok(told)),
        Err(stop) => stop.answer(),
    }
}

async fn recorded(
    db: &Pool,
    which: Which<'_>,
    id: &str,
    sent: &Value,
    context: &Context,
) -> Result<Value, Stop> {
    let attempt = Attempt::read(sent)?;
    changes_only_databases();
    authorized(db, which).await?;
    let mut session = db.session().await?;
    let run = Run::read(&mut session, id).await?.ok_or(ACTION)?;
    // `assertManualRunAction`
    let is_theirs = run.text("connection_id")? == which.id
        && run.text("claimant_kind")? == "manual"
        && run.revision()? == attempt.revision
        && run.text("state")? == "claimed"
        && run.is_whole()?;
    if !is_theirs {
        return Err(ACTION);
    }
    let at = instant(attempt.at)?;
    if js::length(attempt.file) > 256 {
        return Err(Failed("the name of a file is too long".into()).into());
    }
    if at > millis(run.text("lease_expires_at")?)? {
        return Err(STALE);
    }
    let event = NewEvent {
        kind: TRANSITIONED,
        payload: json!({
            "runId": id,
            "reservationId": run.text("reservation_id")?,
            "expectedRevision": attempt.revision,
            "fromState": "claimed",
            "toState": "awaiting-verification",
            "verificationSnapshotId": null,
            "verificationSnapshotGeneration": null,
            "uploadAttemptedAt": attempt.at,
            "uploadFileName": attempt.file,
            "importSummary": null,
            "stagedReadback": null,
        }),
        metadata: Value::Null,
    };
    let stream = &format!("channels.tcgplayer-sync-run-{id}");
    session.begin().await?;
    let stored = append(
        &mut session,
        Append {
            stream,
            // A run begins with its first event, and each other is a revision of it.
            expected: Expected::Version(attempt.revision + 1),
            context,
            events: &[event],
        },
    )
    .await?;
    let stored = stored.into_iter().next().ok_or_else(rows::unread)?;
    project(&mut session, stream, stored).await?;
    let run = run.again(&mut session).await?;
    session.commit().await?;
    Ok(run.told()?)
}

/// `projectChannelSyncRunTransitioned`, as the projection does it.
async fn project(session: &mut Session, stream: &str, stored: Stored) -> Result<(), Failed> {
    let of = [stored.id.as_str()].map(Said::from);
    let written = read_on(session, WRITTEN, &Said::all(&of)).await?;
    let at = text(written.first().ok_or_else(rows::unread)?, "recorded_at")?;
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
    let Ok(Some(Plan::Change { update, .. })) = plan(&fact) else {
        return Err(Failed("an upload is none the projection takes".into()));
    };
    let values = update.values.iter();
    let said: Vec<Said<'_>> = values.map(|value| Said(value.as_deref())).collect();
    match session.execute(update.sql, &Said::all(&said)).await? {
        1 => Ok(()),
        _ => Err(Failed("a run is not at the version of its events".into())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_upload_says_these_three_and_nothing_else() {
        let right = json!({ "expectedRevision": "2", "uploadAttemptedAt": "now", "fileName": "a" });
        let read = Attempt::read(&right).unwrap();
        assert_eq!((read.revision, read.at, read.file), (2, "now", "a"));
        for (name, value) in [
            ("expectedRevision", json!(null)),
            ("uploadAttemptedAt", json!("")),
            ("uploadAttemptedAt", json!(1)),
            ("fileName", json!("a".repeat(513))),
            ("more", json!(1)),
        ] {
            let mut wrong = right.clone();
            wrong[name] = value;
            assert_eq!(Attempt::read(&wrong).err(), Some(INVALID), "{name}");
        }
        for wrong in [json!(null), json!([]), json!({}), json!("a")] {
            assert_eq!(Attempt::read(&wrong).err(), Some(INVALID), "{wrong}");
        }
    }
}
