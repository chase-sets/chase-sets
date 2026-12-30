//! What the stream of a Source Observation says of its review, and the decision that rejects one:
//! `source-observations/domain/domain.ts`.

use crate::{
    Refused, Stop,
    command::{Commands, Event},
    must, reviews, sent,
};
use chase_sets_api_mounts::{Answer, Body, Failed};
use chase_sets_event_store::read_stream;
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

pub const REJECT: &str = "/api/catalog/source-observations/{id}/reject";
const STREAM: &str = "catalog.source-observation-";

/// Why a stored stream cannot be followed, in the words of the incumbent's own check. None for a
/// shape or an event that no Catalog command writes.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Unread(pub Option<String>);

impl From<&str> for Unread {
    fn from(words: &str) -> Self {
        Self(Some(words.to_owned()))
    }
}

impl From<Unread> for Stop {
    fn from(Unread(words): Unread) -> Self {
        match words {
            Some(words) => Refused(words).into(),
            None => Failed("a stored review cannot be read".into()).into(),
        }
    }
}

/// `RejectSourceObservation`
fn reject(status: Option<&str>, reason: &str) -> Result<Event, Refused> {
    let status =
        status.ok_or_else(|| Refused("Source observation must be recorded first.".into()))?;
    must(
        status == "observed",
        "Only observed source observations can transition.",
    )?;
    let payload = json!({ "reason": reason });
    Ok(("catalog.source-observation.rejected", payload))
}

/// `POST /{id}/reject`
pub async fn rejected(commands: &Commands<'_>, id: &str, body: Body) -> Result<Answer, Stop> {
    let sent = sent::any(body).await?.unwrap_or_default();
    let reason = reviews::said(&sent, "reason")?;
    if reason.is_empty() {
        let told = "Rejection requires a reason.";
        let told = Answer::error(StatusCode::BAD_REQUEST, "reason_required", told);
        return Err(Stop::Told(told));
    }
    let stream = format!("{STREAM}{id}");
    let mut db = commands.db.session().await?;
    let history = read_stream(&mut db, &stream, usize::MAX).await?;
    let now = status(
        history
            .iter()
            .map(|event| (event.kind.as_str(), &event.payload)),
    )?;
    let event = reject(now.as_deref(), &reason)?;
    let version = history.last().map_or(0, |event| event.version);
    let stored = commands.append_on(&mut db, &stream, version, [event]);
    let stored = stored.await?;
    commands.commits.record(crate::NAME, &stored);
    Ok(Answer::ok(
        json!({ "observationId": id, "status": "rejected" }),
    ))
}

/// The markers of the profile a record was read with, as the incumbent asks for
/// them of every event that replaces the record.
const SOURCE: [(&str, &str); 3] = [
    ("sourceProfileKey", "Source observation source profile key"),
    (
        "sourceProfileVersion",
        "Source observation source profile version",
    ),
    (
        "sourceMappingFingerprint",
        "Source observation source mapping fingerprint",
    ),
];
const PROMOTION: [(&str, &str); 3] = [
    ("promotionProfileKey", "Promotion profile key"),
    ("promotionProfileVersion", "Promotion profile version"),
    ("promotionPlanFingerprint", "Promotion plan fingerprint"),
];

/// `evolveSourceObservationWithoutSourcePayload`, as far as a review needs it: the
/// status an observation has, or None for a stream that never recorded one. The parts
/// of a large record are counted, not looked into.
pub fn status<'a>(
    history: impl IntoIterator<Item = (&'a str, &'a Value)>,
) -> Result<Option<String>, Unread> {
    let mut status: Option<String> = None;
    let mut record = None;
    let [mut source, mut facts] = [None, None];
    for (kind, payload) in history {
        let kind = kind.strip_prefix("catalog.source-observation.");
        let next = match kind.ok_or(Unread(None))? {
            "recorded" => "observed",
            "changed" => "changed",
            "refreshed" => text(payload, "status")?,
            "promoted" | "reference-promoted" => "promoted",
            "rejected" => "rejected",
            "deferred" => text(payload, "reviewStatus")?,
            "promotion-plan-recorded" | "reference-promotion-plan-recorded" => continue,
            "source-payload-chunk-recorded" => {
                source = source.ok_or(UNASKED_SOURCE).and_then(Parts::next)?;
                continue;
            }
            "normalized-evidence-chunk-recorded" => {
                facts = Parts::fact(facts, record, payload)?;
                continue;
            }
            _ => return Err(Unread(None)),
        };
        match kind {
            Some("recorded" | "changed" | "refreshed") => {
                marked(payload, SOURCE)?;
                record = Some(payload);
                source = Parts::announced(payload, "sourcePayload", "sourcePayload")?;
                facts = Parts::announced(payload, "normalized", "normalizedEvidence")?;
            }
            Some("promoted" | "reference-promoted") => marked(payload, PROMOTION)?,
            _ => {}
        }
        status = Some(next.to_owned());
    }
    Ok(status.filter(|_| record.is_some()))
}

const UNASKED_SOURCE: &str = "Source Observation payload chunk requires an active assembly.";

/// The parts of a large record that its stream has had so far.
struct Parts {
    of: u64,
    seen: u64,
}

impl Parts {
    /// What a record announces of a member it was stored without.
    fn announced(record: &Value, member: &str, named: &str) -> Result<Option<Self>, Unread> {
        let of = |suffix: &str| record.get(format!("{named}{suffix}"));
        if record.get(member).is_some() || of("Encoding").is_none() {
            return Ok(None);
        }
        let count = of("ChunkCount").filter(|count| !count.is_null());
        let parts = |count: &Value| {
            let of = count.as_u64().ok_or(Unread(None))?;
            Ok(Self { of, seen: 0 })
        };
        count.map(parts).transpose()
    }

    /// One more came. None once it was the last.
    fn next(self) -> Result<Option<Self>, &'static str> {
        let seen = self.seen + 1;
        Ok(Some(Self { seen, ..self }).filter(|parts| parts.seen < parts.of))
    }

    /// One more part of what the import made of the record, which says where it
    /// belongs.
    fn fact(
        parts: Option<Self>,
        record: Option<&Value>,
        part: &Value,
    ) -> Result<Option<Self>, Unread> {
        let refused = |words: &str| {
            Unread(Some(format!(
                "Source Observation normalized evidence chunk{words}"
            )))
        };
        let same = |member| record.is_some_and(|record| record.get(member) == part.get(member));
        let is = |member, value| part.get(member).and_then(Value::as_u64) == Some(value);
        if !same("observationId") {
            return Err(refused(" targets the active observation."));
        }
        if !same("sourceRecordHash") {
            return Err(refused(" targets the active source revision."));
        }
        let parts = parts.ok_or_else(|| refused(" requires an active assembly."))?;
        if !is("chunkCount", parts.of) {
            return Err(refused(" count must match its header."));
        }
        if !is("chunkIndex", parts.seen) {
            return Err(refused("s must replay in order."));
        }
        Ok(parts.next()?)
    }
}

fn text<'a>(payload: &'a Value, member: &str) -> Result<&'a str, Unread> {
    let text = payload.get(member).and_then(Value::as_str);
    text.ok_or(Unread(None))
}

/// `requireLaunchProfileMarker` of each.
fn marked(payload: &Value, markers: [(&str, &str); 3]) -> Result<(), Unread> {
    for (member, label) in markers {
        let marker = match payload.get(member) {
            None | Some(Value::Null) => "",
            Some(Value::String(marker)) => js::trim(marker),
            Some(_) => return Err(Unread(None)),
        };
        if marker.is_empty() {
            return Err(Unread(Some(format!("{label} is required."))));
        }
        if marker.to_lowercase() == "legacy" {
            let words = format!("{label} cannot use the retired legacy marker.");
            return Err(Unread(Some(words)));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_an_observation_nobody_decided_about_is_rejected() {
        assert_eq!(
            reject(Some("observed"), "why").unwrap(),
            (
                "catalog.source-observation.rejected",
                json!({ "reason": "why" })
            )
        );
        for (status, told) in [
            (None, "Source observation must be recorded first."),
            (
                Some("changed"),
                "Only observed source observations can transition.",
            ),
            (
                Some("rejected"),
                "Only observed source observations can transition.",
            ),
        ] {
            assert_eq!(reject(status, "why").unwrap_err().0, told, "{status:?}");
        }
    }
}
