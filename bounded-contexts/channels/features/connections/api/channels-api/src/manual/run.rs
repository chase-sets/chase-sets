//! One run of a sync, as `readRun` of `tcgplayer-csv/read-model/queries.ts` tells it.

use super::{ACTION, Said, Stop};
use crate::{Row, count, read_on, text, told};
use chase_sets_api_mounts::{Failed, rows};
use chase_sets_channels_sync_run_runner::{
    MemberDigest, READ_MEMBERS_SQL, live_verdict, member_reads, staged_verdict,
};
use chase_sets_event_store::Session;
use serde_json::{Map, Value, json};

pub const RUN: &str = "SELECT * FROM channel_sync_runs WHERE run_id=$1";
/// The one of a reservation, which nobody else changes meanwhile.
pub const OF: &str = "SELECT * FROM channel_sync_runs WHERE reservation_id=$1 FOR UPDATE";

/// What an answer says of each row of a run, in its order.
const MEMBER: [&str; 23] = [
    "operationId",
    "attemptId",
    "claimGeneration",
    "reservationId",
    "channelListingId",
    "listingId",
    "desiredStateSequence",
    "listingRevision",
    "payloadDigest",
    "ordinal",
    "externalKey",
    "conditionText",
    "basisSnapshotId",
    "basisSnapshotGeneration",
    "basisTotalQuantity",
    "basisPriceAmountMinor",
    "targetQuantity",
    "targetPriceAmountMinor",
    "refusalReason",
    "mappingDimension",
    "mappingSourceKey",
    "memberKind",
    "csvRow",
];
/// The same of a refused one, after the first ten.
const REFUSED: [&str; 13] = [
    "memberKind",
    "externalKey",
    "conditionText",
    "basisSnapshotId",
    "basisSnapshotGeneration",
    "basisTotalQuantity",
    "basisPriceAmountMinor",
    "targetQuantity",
    "targetPriceAmountMinor",
    "csvRow",
    "refusalReason",
    "mappingDimension",
    "mappingSourceKey",
];

pub struct Run {
    row: Row,
    members: Vec<Value>,
    digest: String,
}

/// `mapMember`
fn member(mut stored: Value) -> Result<Value, Failed> {
    if !member_reads(&stored) {
        return Err(rows::unread());
    }
    let is_refused = stored["memberKind"] == "refused";
    let is_met = stored["memberKind"] == "already-satisfied";
    let (first, rest) = MEMBER.split_at(10);
    let rest = if is_refused { &REFUSED } else { rest };
    let named = first.iter().chain(rest);
    let mut member: Map<String, Value> = named
        .map(|name| ((*name).to_owned(), stored[*name].take()))
        .collect();
    if is_met {
        let action = "not-attempted-already-satisfied".into();
        member.insert("providerAction".into(), action);
    }
    Ok(member.into())
}

impl Run {
    pub async fn read(session: &mut Session, id: &str) -> Result<Option<Self>, Failed> {
        match one(session, RUN, id).await? {
            Some(row) => Self::whole(session, row).await.map(Some),
            None => Ok(None),
        }
    }

    /// `readChannelSyncRunByReservation`
    pub async fn of(session: &mut Session, reservation: &str) -> Result<Option<Self>, Failed> {
        match one(session, OF, reservation).await? {
            Some(row) => Self::whole(session, row).await.map(Some),
            None => Ok(None),
        }
    }

    async fn whole(session: &mut Session, row: Row) -> Result<Self, Failed> {
        // Every row of it: the statement tells them in parts.
        let most = i32::MAX.to_string();
        let said = [text(&row, "run_id")?, "-1", &most].map(Said::from);
        let stored = read_on(session, READ_MEMBERS_SQL, &Said::all(&said)).await?;
        let (mut digest, mut members) = (MemberDigest::default(), Vec::new());
        for row in stored {
            let (_, stored) = row.into_iter().next().ok_or_else(rows::unread)?;
            let member = member(stored)?;
            digest.push(&member);
            members.push(member);
        }
        let (_, digest) = digest.finish();
        Ok(Self {
            row,
            members,
            digest,
        })
    }

    /// The same run with what was stored of it since. Its rows never change.
    pub async fn again(self, session: &mut Session) -> Result<Self, Failed> {
        let row = one(session, RUN, self.text("run_id")?).await?;
        let row = row.ok_or_else(|| Failed("a run is gone".into()))?;
        Ok(Self { row, ..self })
    }

    pub fn text(&self, column: &str) -> Result<&str, Failed> {
        text(&self.row, column)
    }

    pub fn count(&self, column: &str) -> Result<i64, Failed> {
        count(&self.row, column)
    }

    pub fn is_null(&self, column: &str) -> Result<bool, Failed> {
        Ok(told(&self.row, column)?.is_null())
    }

    pub fn revision(&self) -> Result<i64, Failed> {
        self.count("revision")
    }

    /// Its rows, as an answer tells them.
    pub fn members(&self) -> &[Value] {
        &self.members
    }

    /// `readRunHeader`
    pub fn header(&self) -> Result<Vec<&str>, Stop> {
        let header = self.row.get("csv_header").and_then(Value::as_array);
        let names = header.and_then(|header| header.iter().map(Value::as_str).collect());
        names
            .filter(|names: &Vec<&str>| !names.is_empty())
            .ok_or(ACTION)
    }

    /// `membershipCompleteness`
    pub fn is_whole(&self) -> Result<bool, Failed> {
        Ok(
            self.members.len() as i64 == count(&self.row, "member_count")?
                && self.digest == self.text("member_digest")?,
        )
    }

    /// `mapRun`
    pub fn told(self) -> Result<Value, Failed> {
        let is_whole = self.is_whole()?;
        let row = &self.row;
        let plain = |column| told(row, column);
        let number = |column| count(row, column);
        let maybe = |column| match told(row, column)? {
            Value::Null => Ok(Value::Null),
            _ => number(column).map(Value::from),
        };
        let basis = text(row, "basis_kind")?;
        let staged = plain("staged_readback")?;
        let live = plain("live_readback")?;
        let moved = plain("move_attempted_at")?;
        let is_read = ["snapshot", "connector-readback"].contains(&basis)
            && (staged.is_null() || staged_verdict(&staged).is_some())
            && (live.is_null() || (!moved.is_null() && live_verdict(&live).is_some()));
        if !is_read {
            return Err(rows::unread());
        }
        let mut run = json!({
            "runId": plain("run_id")?,
            "revision": number("revision")?,
            "sequence": number("sequence")?,
            "connectionId": plain("connection_id")?,
            "providerKey": super::TCGPLAYER,
            "reservationId": plain("reservation_id")?,
            "claimant": {
                "claimantKind": plain("claimant_kind")?,
                "claimantId": plain("claimant_id")?,
            },
            "leaseExpiresAt": plain("lease_expires_at")?,
            "manualClaimLeasePolicySnapshot": plain("manual_claim_lease_policy_snapshot")?,
            "state": plain("state")?,
            "basisKind": basis,
            "basisSnapshotId": plain("basis_snapshot_id")?,
            "basisSnapshotGeneration": maybe("basis_snapshot_generation")?,
            "basisDigest": plain("basis_digest")?,
            "verificationSnapshotId": plain("verification_snapshot_id")?,
            "verificationSnapshotGeneration": maybe("verification_snapshot_generation")?,
            "uploadAttemptedAt": plain("upload_attempted_at")?,
            "uploadFileName": plain("upload_file_name")?,
            "importSummary": plain("import_summary")?,
            "stagedReadback": staged,
        });
        if !moved.is_null() {
            run["liveMove"] = json!({ "moveAttemptedAt": moved, "liveReadback": live });
        }
        run["createdAt"] = plain("created_at")?;
        run["updatedAt"] = plain("updated_at")?;
        run["membershipCompleteness"] = if is_whole {
            json!({ "kind": "complete", "total": self.members.len() })
        } else {
            json!({ "kind": "bounded-incomplete", "reason": "member-count-or-digest-mismatch" })
        };
        run["members"] = self.members.into();
        Ok(run)
    }
}

async fn one(session: &mut Session, sql: &str, id: &str) -> Result<Option<Row>, Failed> {
    let found = read_on(session, sql, &Said::all(&[id.into()])).await?;
    Ok(found.into_iter().next())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stored(kind: &str) -> Value {
        let mut stored: Map<String, Value> = MEMBER
            .iter()
            .map(|name| ((*name).to_owned(), Value::Null))
            .collect();
        stored["memberKind"] = kind.into();
        stored.into()
    }

    #[test]
    fn a_row_says_the_same_in_the_order_of_the_typescript() {
        let keys = |member: &Value| -> Vec<String> {
            let member = member.as_object().unwrap();
            member.keys().cloned().collect()
        };
        let mut composed = stored("composed");
        assert!(member(composed.clone()).is_err());
        composed["csvRow"] = json!({ "a": "b" });
        let composed = member(composed).unwrap();
        assert_eq!(keys(&composed), MEMBER);
        assert_eq!(composed["csvRow"], json!({ "a": "b" }));

        let met = member(stored("already-satisfied")).unwrap();
        assert_eq!(keys(&met)[..23], MEMBER);
        assert_eq!(keys(&met)[23..], ["providerAction"]);

        let mut refused = stored("refused");
        assert!(member(refused.clone()).is_err());
        refused["refusalReason"] = "staged-basis-row-absent".into();
        let refused = member(refused).unwrap();
        assert_eq!(keys(&refused)[..10], MEMBER[..10]);
        assert_eq!(keys(&refused)[10..], REFUSED);
    }
}
