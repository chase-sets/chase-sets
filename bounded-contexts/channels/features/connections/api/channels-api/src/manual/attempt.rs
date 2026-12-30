//! What a seller says of a run whose file they gave to TCGplayer: `recordUploadAttempt`.

use super::{
    ACTION, INVALID, STALE, Stop, authorized, instant, required, revision,
    run::Run,
    step::{self, Step},
};
use crate::{configuration::Which, millis, sent};
use chase_sets_api_mounts::{Answer, Body, Failed};
use chase_sets_event_store::{Context, Pool, room::changes_only_databases};
use chase_sets_projection_runner::js;
use serde_json::Value;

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
    let step = Step::Uploaded {
        at: attempt.at,
        file: attempt.file,
    };
    let run = step::take(&mut session, run, step, context).await?;
    Ok(run.told()?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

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
