//! `buildCatalogMergeCandidateProjectionHandlers`: the statements each stored
//! merge candidate fact runs, in order.
use crate::sql::*;
use crate::{Bind, CANDIDATE_STREAM_PREFIX, Statement, Stop, bind, json_bind, read, settle, text};
use chase_sets_projection_runner::Fact;
use serde_json::{Map, Value};

/// The handler's statements for the fact; `action` is its type after
/// `catalog.merge-candidate.`.
pub fn plan(
    action: &str,
    data: &Map<String, Value>,
    row: &Fact,
) -> Result<Option<Vec<Statement>>, Stop> {
    let candidate = Candidate {
        id: candidate_id(data, &row.stream),
        updated_at: &row.recorded_at,
        version: Some(row.version),
    };
    let member = |name: &'static str| bind(data.get(name), name);
    let reason = || read(data.get("audit"), "reason");
    let explained = |prefix: &str| Ok(Some(format!("{prefix}{}", text(reason()?)?)));
    let snapshot = data.get("snapshot");
    Ok(Some(match action {
        "created" => {
            let created_at = match data.get("createdAt") {
                None | Some(Value::Null) => Ok(Some(row.recorded_at.clone())),
                stored => bind(stored, "createdAt"),
            };
            candidate.snapshot(member("status"), Ok(None), snapshot, created_at)?
        }
        "refreshed" => candidate.snapshot(member("status"), Ok(None), snapshot, Ok(None))?,
        "updated" => candidate.snapshot(
            member("status"),
            explained("Candidate updated: "),
            snapshot,
            Ok(None),
        )?,
        "marked-stale" => vec![candidate.stale(member("reason"), member("staleAt"))?],
        "superseded" => settle([
            Statement::new(DELETE_MEMBERS_SQL, [candidate.id.clone()]),
            candidate.stale(member("reason"), member("supersededAt")),
        ])?,
        "observation-added" => settle([
            candidate.member(data.get("member")),
            candidate.stale(
                Ok(Some(
                    "Source Observation membership changed; refresh candidate before review."
                        .to_owned(),
                )),
                member("updatedAt"),
            ),
        ])?,
        "observation-removed" => settle([
            Statement::new(
                DELETE_MEMBER_SQL,
                [candidate.id.clone(), member("observationId")],
            ),
            candidate.stale(
                text(data.get("reason"))
                    .map(|why| Some(format!("Source Observation membership changed: {why}"))),
                member("removedAt"),
            ),
        ])?,
        "promoted" => vec![candidate.review(
            "promoted",
            explained("Candidate accepted for Catalog promotion planning: "),
        )?],
        "ignored" => vec![candidate.review("rejected", explained("Candidate ignored: "))?],
        "deferred" => {
            let reason = reason().and_then(|reason| bind(reason, "reason"));
            vec![candidate.review("deferred", reason)?]
        }
        "promotion-applied" => vec![Statement::new(
            APPLIED_SQL,
            [
                candidate.id.clone(),
                member("catalogItemId"),
                member("appliedMode"),
                member("approvalVersion"),
                member("planFingerprint"),
            ],
        )?],
        "split" => {
            // The candidate the split creates keeps no stream version: the
            // fact is the original's.
            let created = Candidate {
                id: member("splitCandidateId"),
                updated_at: &row.recorded_at,
                version: None,
            };
            let split = data.get("splitSnapshot");
            let status = blocks(split)
                .map(|blocked| if blocked { "has-conflicts" } else { "ready" })
                .map(|status| Some(status.to_owned()));
            // Never SQL NULL: a missing id comes from the stream.
            let from = candidate.id.clone().map(Option::unwrap_or_default);
            let why = from.and_then(|from| explained(&format!("Candidate split from {from}: ")));
            settle([
                candidate.snapshot(
                    member("status"),
                    explained("Candidate split: "),
                    data.get("remainingSnapshot"),
                    Ok(None),
                ),
                created.snapshot(status, why, split, member("splitAt")),
            ])?
            .concat()
        }
        _ => return Ok(None),
    }))
}

/// `candidateIdFromEvent`.
fn candidate_id(data: &Map<String, Value>, stream: &str) -> Bind {
    match data.get("candidateId") {
        None | Some(Value::Null) => stream
            .strip_prefix(CANDIDATE_STREAM_PREFIX)
            .map(|id| Some(id.to_owned()))
            .ok_or(Stop::Poison),
        stored => bind(stored, "candidateId"),
    }
}

/// `splitSnapshot.conflicts.some((conflict) => conflict.severity === "blocking")`.
fn blocks(snapshot: Option<&Value>) -> Result<bool, Stop> {
    let Some(Value::Array(conflicts)) = read(snapshot, "conflicts")? else {
        return Err(Stop::Poison);
    };
    for conflict in conflicts {
        if read(Some(conflict), "severity")?.and_then(Value::as_str) == Some("blocking") {
            return Ok(true);
        }
    }
    Ok(false)
}

/// What every statement of a candidate binds.
struct Candidate<'a> {
    id: Bind,
    updated_at: &'a str,
    /// The version the fact brings it to, or `None` to keep the row's.
    version: Option<i64>,
}

impl Candidate<'_> {
    fn updated_at(&self) -> Bind {
        Ok(Some(self.updated_at.to_owned()))
    }

    fn version(&self) -> Bind {
        Ok(self.version.map(|version| version.to_string()))
    }

    /// `upsertCandidate` and then `replaceCandidateMembership`.
    fn snapshot(
        &self,
        status: Bind,
        reason: Bind,
        snapshot: Option<&Value>,
        created_at: Bind,
    ) -> Result<Vec<Statement>, Stop> {
        let identity = read(snapshot, "identity")?;
        let matches = read(snapshot, "matches")?;
        let direct = |name: &'static str| bind(read(snapshot, name)?, name);
        let json = |name: &str| read(snapshot, name).map(json_bind);
        let upsert = Statement::new(
            CANDIDATE_SQL,
            [
                self.id.clone(),
                read(identity, "scopeRecordId").and_then(|id| bind(id, "scopeRecordId")),
                direct("identityFingerprint"),
                json("syncRunIds"),
                status,
                reason,
                Ok(json_bind(identity)),
                read(matches, "catalogItemId").and_then(|id| bind(id, "catalogItemId")),
                read(matches, "productIds").map(json_bind),
                json("proposedCatalogItemFacts"),
                json("proposedExternalCatalogItemReferences"),
                json("proposedExternalProductReferences"),
                json("conflicts"),
                json("warnings"),
                json("fieldProvenance"),
                direct("promotionIntent"),
                created_at,
                self.updated_at(),
                Ok(None),
                self.version(),
            ],
        );
        let emptied = Statement::new(DELETE_MEMBERS_SQL, [self.id.clone()]);
        let members = match read(snapshot, "membership")? {
            Some(Value::Array(members)) => members.as_slice(),
            // Iterates no member. Any other text iterates characters, whose
            // missing observation id PostgreSQL rejects.
            Some(Value::String(empty)) if empty.is_empty() => &[],
            _ => return Err(Stop::Poison),
        };
        settle(
            [upsert, emptied]
                .into_iter()
                .chain(members.iter().map(|member| self.member(Some(member)))),
        )
    }

    /// `upsertCandidateMember`.
    fn member(&self, member: Option<&Value>) -> Result<Statement, Stop> {
        let field = |name: &'static str| bind(read(member, name)?, name);
        Statement::new(
            MEMBER_SQL,
            [
                self.id.clone(),
                field("observationId"),
                field("syncRunId"),
                field("providerKey"),
                field("externalKey"),
                field("sourceRecordHash"),
                field("sourceProfileKey"),
                field("sourceProfileVersion"),
                field("sourceMappingFingerprint"),
                field("observedAt"),
                field("addedAt"),
            ],
        )
    }

    fn stale(&self, reason: Bind, at: Bind) -> Result<Statement, Stop> {
        let (updated_at, version) = (self.updated_at(), self.version());
        Statement::new(
            STALE_SQL,
            [self.id.clone(), reason, at, updated_at, version],
        )
    }

    fn review(&self, status: &str, reason: Bind) -> Result<Statement, Stop> {
        let status = Ok(Some(status.to_owned()));
        let (updated_at, version) = (self.updated_at(), self.version());
        Statement::new(
            REVIEW_SQL,
            [self.id.clone(), status, reason, updated_at, version],
        )
    }
}
