//! What an operator decides about one Catalog Merge Candidate:
//! `route-modules/catalog-merge-candidate-routes.ts` and what
//! `source-observation-merge-candidate-runtime.ts` does for it.

use crate::{
    NAME, Refused, Stop,
    candidate::{self, Candidate, Decision, list},
    command::{Commands, Event, Seen, not_stored, told},
    revised::{Edit, Refusal, Split},
    sent,
};
use chase_sets_api_mounts::{Answer, Body, Failed};
use chase_sets_event_store::{
    Append, Expected, NewEvent, StoreError, Stored, append_all, now, read_stream,
};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

pub const ALL: &str = "/api/catalog/source-observations/admin/merge-candidates";
pub const PROMOTE: &str =
    "/api/catalog/source-observations/admin/merge-candidates/{candidateId}/promote";
pub const SPLIT: &str =
    "/api/catalog/source-observations/admin/merge-candidates/{candidateId}/split";
pub const UPDATE: &str =
    "/api/catalog/source-observations/admin/merge-candidates/{candidateId}/update";
pub const IGNORE: &str =
    "/api/catalog/source-observations/admin/merge-candidates/{candidateId}/ignore";
pub const DEFER: &str =
    "/api/catalog/source-observations/admin/merge-candidates/{candidateId}/defer";
const STREAM: &str = "catalog.merge-candidate-";

const NO_VERSION: Refusal = (
    "expected_version_required",
    "Promote, update and split require expectedVersion: the candidate version the page read.",
);
const NO_IDS: Refusal = (
    "split_observations_required",
    "Split requires splitObservationIds: the Source Observations to split off.",
);
const NO_EDIT: Refusal = (
    "edit_required",
    "Update requires an edit: promotionIntent, catalogItemId, productIds, factOverrides or dropped reference indexes.",
);

fn refused((code, told): Refusal) -> Stop {
    Stop::Told(Answer::error(StatusCode::BAD_REQUEST, code, told))
}

/// The candidate is not what its page showed any more.
fn stale() -> Stop {
    Stop::Told(Answer::error(
        StatusCode::CONFLICT,
        "stale_merge_candidate",
        "The candidate changed after this page read it. Read it again before acting on it.",
    ))
}

/// An action, and what a caller reads who gives no reason for it.
fn action(path: &str) -> Option<(&'static str, &'static str)> {
    Some(match path {
        PROMOTE => ("promote", "Promotion requires a reason."),
        SPLIT => ("split", "Split requires a reason."),
        UPDATE => ("update", "Update requires a reason."),
        IGNORE => ("ignore", "Ignore requires a reason."),
        DEFER => ("defer", "Deferral requires a reason."),
        _ => return None,
    })
}

/// What an action needs that a request says, before any candidate is looked at.
#[derive(Debug, PartialEq)]
enum Asked {
    Promote,
    Split(Vec<String>),
    Update(Edit),
    Ignore,
    Defer,
}

impl Asked {
    /// The version its caller saw, for an action that is refused on any other one.
    fn read(path: &str, sent: &Value) -> Result<(Self, Option<i64>), Refusal> {
        match path {
            IGNORE => return Ok((Self::Ignore, None)),
            DEFER => return Ok((Self::Defer, None)),
            _ => {}
        }
        let version = sent::version(&sent["expectedVersion"]).ok_or(NO_VERSION)?;
        let asked = match path {
            SPLIT => {
                let ids = list(sent, "splitObservationIds").iter();
                let ids: Option<Vec<String>> = ids
                    .map(|id| {
                        let id = js::trim(id.as_str()?);
                        (!id.is_empty()).then(|| id.to_owned())
                    })
                    .collect();
                Self::Split(ids.filter(|ids| !ids.is_empty()).ok_or(NO_IDS)?)
            }
            UPDATE => Self::Update(Edit::read(&sent["edit"]).ok_or(NO_EDIT)?),
            _ => Self::Promote,
        };
        Ok((asked, Some(version)))
    }
}

/// Each of the five. None for a path that is none of them.
pub async fn command(
    commands: &Commands<'_>,
    path: &str,
    id: &str,
    body: Body,
) -> Result<Option<Answer>, Stop> {
    let Some((action, unreasoned)) = action(path) else {
        return Ok(None);
    };
    let sent = sent::any(body).await?.unwrap_or_default();
    let reason = js::trim(sent["reason"].as_str().unwrap_or_default());
    if reason.is_empty() {
        return Err(refused(("reason_required", unreasoned)));
    }
    let (asked, version) = Asked::read(path, &sent).map_err(refused)?;
    let decision = Decision {
        reason,
        by: &commands.context,
        at: &now(),
        resolutions: list(&sent, "conflictResolutions"),
    };
    let stream = format!("{STREAM}{id}");
    let seen: Seen<Candidate> = commands.look(&stream).await?;
    let of = seen.now.as_ref();
    let of = of.ok_or_else(|| Refused(candidate::UNCREATED.into()))?;
    if version.is_some_and(|version| version != seen.version) {
        return Err(stale());
    }
    let event = match &asked {
        Asked::Promote => of.promote(&decision)?,
        Asked::Ignore => of.ignore(&decision)?,
        Asked::Defer => of.defer(&decision)?,
        Asked::Update(edit) => {
            let snapshot = edit.on(&of.snapshot).map_err(refused)?;
            of.update(&snapshot, &decision)?
        }
        Asked::Split(ids) => {
            let split = Split::of(id, &of.snapshot, ids).map_err(refused)?;
            let answer = part(commands, (&stream, id), seen, &split, &decision).await?;
            return Ok(Some(answer));
        }
    };
    let stored = commands.append(&stream, seen.version, [event]).await;
    let stored = stored.map_err(|stop| match stop {
        Stop::Told(answer)
            if version.is_some()
                && answer.status == StatusCode::CONFLICT
                && !answer.is_unconfirmed() =>
        {
            stale()
        }
        stop => stop,
    })?;
    commands.commits.record(NAME, &stored);
    let mut answer = after(id, seen.now, &stored)?;
    answer["action"] = action.into();
    Ok(Some(Answer::ok(answer)))
}

/// Splits a candidate in two. Both are stored, or neither is.
async fn part(
    commands: &Commands<'_>,
    (stream, id): (&str, &str),
    seen: Seen<Candidate>,
    split: &Split,
    decision: &Decision<'_>,
) -> Result<Answer, Stop> {
    let of = seen.now.as_ref().ok_or(StoreError::History)?;
    let event = of.split(&split.remaining, (&split.id, &split.parted), decision)?;
    let other = format!("{STREAM}{}", split.id);
    let mut db = commands.db.session().await?;
    if !read_stream(&mut db, &other, 1).await?.is_empty() {
        // Someone else may have split it in the same way since it was looked at.
        let now: Seen<Candidate> = Seen::on(&mut db, stream).await?;
        if now.version != seen.version {
            return Err(stale());
        }
        return Err(Refused("Split Catalog Merge Candidate already exists.".into()).into());
    }
    let created = candidate::created(&split.id, &split.parted, decision.at)?;
    let (changed, created) = ([new(event)], [new(created)]);
    let write = |stream, version, events| Append {
        stream,
        expected: Expected::Version(version),
        context: &commands.context,
        events,
    };
    let writes = [
        write(stream, seen.version, &changed[..]),
        write(&other, 0, &created[..]),
    ];
    let stored = match append_all(&mut db, &writes).await {
        Err(StoreError::Conflict) => return Err(stale()),
        stored => stored.map_err(not_stored)?,
    };
    let [changed, created] = &stored[..] else {
        return Err(Failed("a split was stored in part".into()).into());
    };
    commands.commits.record(NAME, changed);
    commands.commits.record(NAME, created);
    let mut answer = after(id, seen.now, changed)?;
    answer["action"] = "split".into();
    answer["splitCandidate"] = after(&split.id, None, created)?;
    Ok(Answer::ok(answer))
}

fn new((kind, payload): Event) -> NewEvent {
    NewEvent {
        kind,
        payload,
        metadata: Value::Null,
    }
}

/// `actionResult`: the candidate once this is stored too.
fn after(id: &str, now: Option<Candidate>, stored: &[Stored]) -> Result<Value, Stop> {
    let version = stored.last().map(|event| event.version);
    let now = told(now, stored)?.zip(version);
    let (now, version) = now.ok_or(StoreError::History)?;
    Ok(json!({
        "candidateId": id,
        "version": version,
        "status": now.status,
        "statusReason": now.status_reason,
        "snapshot": now.snapshot,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn three_of_the_five_name_the_version_their_caller_saw() {
        let sent = json!({ "expectedVersion": 3, "splitObservationIds": [" obs_1 "], "edit": {} });
        let read = |path| Asked::read(path, &sent);
        assert_eq!(read(PROMOTE), Ok((Asked::Promote, Some(3))));
        let ids = vec!["obs_1".to_owned()];
        assert_eq!(read(SPLIT), Ok((Asked::Split(ids), Some(3))));
        let edit = Asked::Update(Edit::default());
        assert_eq!(read(UPDATE), Ok((edit, Some(3))));
        assert_eq!(read(IGNORE), Ok((Asked::Ignore, None)));
        assert_eq!(read(DEFER), Ok((Asked::Defer, None)));
        let one = json!({ "expectedVersion": 3, "splitObservationIds": ["obs_1", 2] });
        assert_eq!(Asked::read(SPLIT, &one), Err(NO_IDS));
    }
}
