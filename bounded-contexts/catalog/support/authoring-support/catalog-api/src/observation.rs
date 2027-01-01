//! What the stream of a Source Observation says of its review, and the decision that rejects one:
//! `source-observations/domain/domain.ts`.

use crate::{
    Refused, Stop,
    command::{Commands, Event},
    must, reviews, sent,
};
use chase_sets_api_mounts::{Answer, Body, Failed};
use chase_sets_event_store::{DbError, Param, Row, Session, Type, column};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

pub const REJECT: &str = "/api/catalog/source-observations/{id}/reject";
const STREAM: &str = "catalog.source-observation-";
/// The next events of an observation without what a provider sent for it and what an import made of that, which
/// can be megabytes each time. A review asks only whether a record was stored with them.
const HISTORY: &str = "SELECT stream_version, event_type, CASE WHEN jsonb_typeof(payload) = 'object' THEN \
    payload - '{sourcePayload,normalized,encodedPayload,encodedNormalizedEvidence}'::text[] \
      || CASE WHEN payload ? 'sourcePayload' THEN '{\"sourcePayload\": true}'::jsonb ELSE '{}'::jsonb END \
      || CASE WHEN payload ? 'normalized' THEN '{\"normalized\": true}'::jsonb ELSE '{}'::jsonb END \
    ELSE payload END AS payload \
  FROM event_store_events WHERE stream_id = $1 AND stream_version > $2 ORDER BY stream_version LIMIT 500";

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
    let (now, version) = read(&mut db, &stream).await?;
    let event = reject(now.as_deref(), &reason)?;
    let stored = commands.append_on(&mut db, &stream, version, [event]);
    let stored = stored.await?;
    commands.commits.record(crate::NAME, &stored);
    Ok(Answer::ok(
        json!({ "observationId": id, "status": "rejected" }),
    ))
}

/// The status an observation has by its stream, and the version of the last event.
async fn read(db: &mut Session, stream: &str) -> Result<(Option<String>, i64), Stop> {
    let (mut review, mut version) = (Review::default(), 0_i64);
    loop {
        let after = version;
        let params: [Param<'_>; 2] = [(&stream, Type::TEXT), (&after, Type::INT8)];
        let take = |rows: Vec<Row>| -> Result<Result<i64, Unread>, DbError> {
            let mut version = after;
            for row in &rows {
                version += 1;
                // None may be missing between them.
                if column::<i64>(row, 0)? != version {
                    return Ok(Err(Unread(None)));
                }
                let (kind, payload): (&str, Value) = (column(row, 1)?, column(row, 2)?);
                if let Err(unread) = review.take(kind, &payload) {
                    return Ok(Err(unread));
                }
            }
            Ok(Ok(version))
        };
        version = db.query_into(HISTORY, &params, take).await???;
        if version == after {
            return Ok((review.status(), version));
        }
    }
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
    let mut review = Review::default();
    for (kind, payload) in history {
        review.take(kind, payload)?;
    }
    Ok(review.status())
}

/// What the events of an observation come to, one after another.
#[derive(Default)]
struct Review {
    status: Option<String>,
    /// The observation and the source revision that the last record names.
    record: Option<[Option<Value>; 2]>,
    source: Option<Parts>,
    facts: Option<Parts>,
}

/// What a part of a large record names its record by.
const RECORD: [&str; 2] = ["observationId", "sourceRecordHash"];

impl Review {
    fn take(&mut self, kind: &str, payload: &Value) -> Result<(), Unread> {
        let kind = kind.strip_prefix("catalog.source-observation.");
        let next = match kind.ok_or(Unread(None))? {
            "recorded" => "observed",
            "changed" => "changed",
            "refreshed" => text(payload, "status")?,
            "promoted" | "reference-promoted" => "promoted",
            "rejected" => "rejected",
            "deferred" => text(payload, "reviewStatus")?,
            "promotion-plan-recorded" | "reference-promotion-plan-recorded" => return Ok(()),
            "source-payload-chunk-recorded" => {
                let parts = self.source.take().ok_or(UNASKED_SOURCE);
                self.source = parts.and_then(Parts::next)?;
                return Ok(());
            }
            "normalized-evidence-chunk-recorded" => {
                self.facts = Parts::fact(self.facts.take(), self.record.as_ref(), payload)?;
                return Ok(());
            }
            _ => return Err(Unread(None)),
        };
        match kind {
            Some("recorded" | "changed" | "refreshed") => {
                marked(payload, SOURCE)?;
                self.record = Some(RECORD.map(|member| payload.get(member).cloned()));
                self.source = Parts::announced(payload, "sourcePayload", "sourcePayload")?;
                self.facts = Parts::announced(payload, "normalized", "normalizedEvidence")?;
            }
            Some("promoted" | "reference-promoted") => marked(payload, PROMOTION)?,
            _ => {}
        }
        self.status = Some(next.to_owned());
        Ok(())
    }

    fn status(self) -> Option<String> {
        self.status.filter(|_| self.record.is_some())
    }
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
        record: Option<&[Option<Value>; 2]>,
        part: &Value,
    ) -> Result<Option<Self>, Unread> {
        let refused = |words: &str| {
            Unread(Some(format!(
                "Source Observation normalized evidence chunk{words}"
            )))
        };
        let same =
            |at: usize| record.is_some_and(|record| record[at].as_ref() == part.get(RECORD[at]));
        let is = |member, value| part.get(member).and_then(Value::as_u64) == Some(value);
        if !same(0) {
            return Err(refused(" targets the active observation."));
        }
        if !same(1) {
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
