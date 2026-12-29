//! Source Observations: what their streams say of them, and the two decisions that
//! only settle a review (`planObservationReview`).
use crate::{Decision, Event, Outcome, Unread, required};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

pub const STREAM: &str = "catalog.source-observation-";
/// The kind of a job whose observations are each promoted by itself.
pub const PROMOTE: &str = "promote";
/// The kind of a job whose promoted observations are each brought up to date.
pub const REAPPLY: &str = "reapply";
/// How a job says which version of its profile an observation is brought up to date with.
pub const NOW: &str = "current-active-profile";
pub const ORIGINAL: &str = "original-source-profile";
/// `maxReviewAttempts`: on this attempt and any later one a review fails of an error that might
/// have passed. With the pauses between them that is nine minutes after the first, and the rest of
/// its job waits as long. While the database is away no unit is claimed, so none spends one.
pub const ATTEMPTS: i32 = 15;
pub const NOT_FOUND: &str = "Source observation was not found.";
/// Of a job that asked for units and has none.
pub const LOST: &str = "Source Observation bulk job is missing enumerated work units.";
pub const UNRECORDED: &str = "Source observation must be recorded first.";

/// What the review of an observation that nobody promotes ends in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Review {
    Reject,
    Defer,
}

impl Review {
    pub fn of(kind: &str) -> Option<Self> {
        match kind {
            "reject" => Some(Self::Reject),
            "defer" => Some(Self::Defer),
            _ => None,
        }
    }

    /// The reason of a job that was given none.
    pub const fn reason(self) -> &'static str {
        match self {
            Self::Reject => "Rejected during review.",
            Self::Defer => "Deferred during review.",
        }
    }

    /// What the asker reads of an observation that failed for a reason there are no
    /// other words for.
    pub const fn failed(self) -> &'static str {
        match self {
            Self::Reject => "Rejection failed.",
            Self::Defer => "Deferral failed.",
        }
    }

    fn takes(self, status: &str) -> bool {
        status == "observed" || (self == Self::Defer && status == "changed")
    }

    /// How the unit ends whose row says that there is nothing left to review.
    pub fn settled(self, row: &Row) -> Option<Outcome> {
        if self.takes(&row.status) {
            return None;
        }
        let already = if self == Self::Reject { "already " } else { "" };
        let words = format!("Source observation is {already}{}.", row.status);
        Some(Outcome {
            item: row.item.clone(),
            ..Outcome::told("skipped", words)
        })
    }

    /// `RejectSourceObservation` or `DeferSourceObservation` on what the stream says.
    pub fn decide(self, history: &[Event], row: &Row, reason: &str, now: &str) -> Decision {
        let refused = |words: String| Decision::End(Outcome::failed(words));
        let status = match status(history) {
            Ok(Some(status)) => status,
            Ok(None) => return refused(UNRECORDED.into()),
            Err(Unread(words)) => return refused(words.unwrap_or_else(|| self.failed().into())),
        };
        if !self.takes(&status) {
            return refused(self.refusal().into());
        }
        let reason = match required(reason, self.unreasoned()) {
            Ok(reason) => reason,
            Err(words) => return refused(words),
        };
        match self {
            Self::Reject => Decision::Write(
                "catalog.source-observation.rejected",
                json!({ "reason": reason }),
                Outcome::done("rejected"),
            ),
            Self::Defer => Decision::Write(
                "catalog.source-observation.deferred",
                json!({ "reason": reason, "deferredAt": now, "reviewStatus": status }),
                Outcome {
                    item: row.item.clone(),
                    ..Outcome::done("deferred")
                },
            ),
        }
    }

    /// What the stream's own check says where the row was behind it.
    pub(crate) const fn refusal(self) -> &'static str {
        match self {
            Self::Reject => "Only observed source observations can transition.",
            Self::Defer => "Only observed or changed source observations can be deferred.",
        }
    }

    pub(crate) const fn unreasoned(self) -> &'static str {
        match self {
            Self::Reject => "Rejection requires a reason.",
            Self::Defer => "Deferral requires a reason.",
        }
    }
}

/// What the review reads of an observation's row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Row {
    pub status: String,
    /// The Catalog Item it was promoted to, or its promotion was planned for.
    pub item: Option<String>,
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
pub fn status(history: &[Event]) -> Result<Option<String>, Unread> {
    let mut status: Option<String> = None;
    let mut record = None;
    let [mut source, mut facts] = [None, None];
    for Event { kind, payload } in history {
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
