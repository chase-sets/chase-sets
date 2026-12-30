//! What a seller shows for the import of a run's file: TCGplayer's own summary, and a Staged inventory that they took
//! after it. `verifyRun`, `applicationMatchesSnapshot` and `applicationMatchesImportSummary`.

use super::{INVALID, Said, Stop, instant, required, revision, run::Run};
use crate::{count, read_on, safe};
use chase_sets_event_store::Session;
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Map, Value};

/// `ChannelSyncRunError`
const UNPROVEN: Stop = Stop::Refused(StatusCode::CONFLICT, "staged-basis-unavailable");

/// The Staged inventory of a connection, when every row of its file is stored.
pub const SHOWN: &str = "SELECT snapshot_generation FROM channel_inventory_snapshots AS snapshot \
    WHERE snapshot_id=$1 AND connection_id=$2 AND surface='staged' AND parsed_row_count=(\
    SELECT count(*) FROM channel_inventory_snapshot_rows AS stored WHERE stored.snapshot_id=snapshot.snapshot_id)";
/// The first row a run changed that the inventory does not have as the run left it. An inventory has a card in a
/// condition once.
pub const MISSED: &str = "SELECT 1 FROM channel_sync_run_rows AS member \
    WHERE member.run_id=$1 AND member.member_kind='composed' AND NOT EXISTS (\
    SELECT 1 FROM channel_inventory_snapshot_rows AS stored WHERE stored.snapshot_id=$2 \
    AND stored.external_key=member.external_key AND stored.condition_identity=coalesce(member.condition_text,'') \
    AND stored.total_quantity=member.target_quantity AND stored.price_amount_minor=member.target_price_amount_minor) \
    LIMIT 1";

const NAMES: [&str; 3] = [
    "expectedRevision",
    "verificationSnapshotId",
    "importSummary",
];
/// `assertTcgplayerImportSummary`
const SUMMARY: [&str; 4] = [
    "fileName",
    "dateImportedText",
    "numberOfProducts",
    "recordedAt",
];

/// What a caller says of the import.
#[derive(Debug)]
pub struct Proof {
    pub revision: i64,
    pub snapshot: String,
    /// TCGplayer's words, its number whole.
    pub summary: Value,
    file: String,
    products: i64,
}

/// `readClosedJson` and `assertClosedRecord`: what has these members and no others.
fn closed<'a>(value: &'a Value, names: &[&str]) -> Result<&'a Map<String, Value>, Stop> {
    let value = value.as_object().ok_or(INVALID)?;
    let is_closed =
        value.len() == names.len() && names.iter().all(|name| value.contains_key(*name));
    is_closed.then_some(value).ok_or(INVALID)
}

/// `assertBoundedText` of 256 characters.
fn short(value: &Value) -> Result<&str, Stop> {
    let text = required(value.as_str())?;
    (js::length(text) <= 256).then_some(text).ok_or(INVALID)
}

impl Proof {
    pub fn read(sent: &Value) -> Result<Self, Stop> {
        let sent = closed(sent, &NAMES)?;
        let revision = revision(&sent["expectedRevision"])?;
        let snapshot = required(sent["verificationSnapshotId"].as_str())?.to_owned();
        let summary = closed(&sent["importSummary"], &SUMMARY)?;
        let file = short(&summary["fileName"])?.to_owned();
        short(&summary["dateImportedText"])?;
        let products = summary["numberOfProducts"].as_f64().and_then(safe);
        let products = products.filter(|products| (0..=1_000_000).contains(products));
        let products = products.ok_or(INVALID)?;
        let recorded = summary["recordedAt"].as_str().ok_or(INVALID)?;
        // Whether some texts are times is the TypeScript's to say.
        instant(recorded).map_err(|stop| match stop {
            Stop::Left => stop,
            _ => INVALID,
        })?;
        let mut summary = summary.clone();
        summary["numberOfProducts"] = products.into();
        Ok(Self {
            revision,
            snapshot,
            summary: summary.into(),
            file,
            products,
        })
    }

    /// The generation of the inventory that was taken after the import.
    pub async fn generation(&self, session: &mut Session, connection: &str) -> Result<i64, Stop> {
        let of = [self.snapshot.as_str(), connection].map(Said::from);
        let found = read_on(session, SHOWN, &Said::all(&of)).await?;
        Ok(count(
            found.first().ok_or(UNPROVEN)?,
            "snapshot_generation",
        )?)
    }

    /// Whether the import did all that the run was to do, and TCGplayer says the same of it.
    pub async fn shows(
        &self,
        session: &mut Session,
        run: &Run,
        generation: i64,
    ) -> Result<bool, Stop> {
        let is_newer = match run.is_null("basis_snapshot_generation")? {
            true => false,
            false => generation > run.count("basis_snapshot_generation")?,
        };
        let composed = run.members().iter();
        let composed = composed.filter(|member| member["memberKind"] == "composed");
        let is_said = !run.is_null("upload_file_name")?
            && run.text("upload_file_name")? == self.file
            && composed.count() as i64 == self.products;
        if !is_newer || !is_said {
            return Ok(false);
        }
        let of = [run.text("run_id")?, &self.snapshot].map(Said::from);
        Ok(read_on(session, MISSED, &Said::all(&of)).await?.is_empty())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn right() -> Value {
        json!({
            "expectedRevision": 2,
            "verificationSnapshotId": "cis_1",
            "importSummary": {
                "fileName": "import.csv",
                "dateImportedText": "July 1",
                "numberOfProducts": 3.0,
                "recordedAt": "2026-07-01T10:00:00Z",
            },
        })
    }

    #[test]
    fn a_proof_is_read_whole() {
        let proof = Proof::read(&right()).unwrap();
        assert_eq!((proof.revision, proof.snapshot.as_str()), (2, "cis_1"));
        assert_eq!((proof.file.as_str(), proof.products), ("import.csv", 3));
        assert_eq!(proof.summary["numberOfProducts"].to_string(), "3");
    }

    #[test]
    fn a_proof_says_these_and_nothing_else() {
        for (name, value) in [
            ("expectedRevision", json!(-1)),
            ("verificationSnapshotId", json!("")),
            ("verificationSnapshotId", json!("a".repeat(513))),
            ("importSummary", json!(null)),
            ("importSummary", json!([])),
            ("more", json!(1)),
        ] {
            let mut wrong = right();
            wrong[name] = value;
            assert_eq!(Proof::read(&wrong).err(), Some(INVALID), "{name}");
        }
        for (name, value) in [
            ("fileName", json!("a".repeat(257))),
            ("dateImportedText", json!("")),
            ("numberOfProducts", json!("3")),
            ("numberOfProducts", json!(1.5)),
            ("numberOfProducts", json!(1_000_001)),
            ("recordedAt", json!("2026-07-01T10:00:00")),
            ("recordedAt", json!(1)),
            ("more", json!(1)),
        ] {
            let mut wrong = right();
            wrong["importSummary"][name] = value;
            assert_eq!(Proof::read(&wrong).err(), Some(INVALID), "{name}");
        }
        let mut unsure = right();
        unsure["importSummary"]["recordedAt"] = "2026-13-01T10:00:00Z".into();
        assert_eq!(Proof::read(&unsure).err(), Some(Stop::Left));
    }
}
