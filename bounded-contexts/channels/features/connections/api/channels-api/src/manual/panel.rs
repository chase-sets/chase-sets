//! What a seller sees of a sync by hand, and the listings of ended runs that they put back on sale: `readPanel`,
//! `buildPanel` and `resumeListings`.

use super::{
    ABSENT, INVALID, Said, Stop, TCGPLAYER, UNAVAILABLE,
    end::{Theirs, is_empty},
    listings::{self, Ended},
    run::Run,
};
use crate::{
    configuration::Which, connections, count, holds, holds::Hold, inbound::Inbound, millis,
    read_on, refused, sales::PORTAL, text, told,
};
use chase_sets_api_mounts::{
    Answer, Body, Commits, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{Context, Pool, Session, now, room::changes_only_databases};
use http::StatusCode;
use serde_json::{Value, json};
use std::time::Instant;

/// `channelSyncRunTerminalStates`
pub const ENDS: [&str; 7] = [
    "applied",
    "validation-rejected",
    "application-unknown",
    "superseded",
    "stale-basis",
    "abandoned",
    "staged-applied",
];

/// `readLatestRun`
pub const LATEST: &str =
    "SELECT run_id FROM channel_sync_runs WHERE connection_id=$1 ORDER BY sequence DESC LIMIT 1";
/// `endedRunsHoldingListingsSql`: all of them, and whether there is any.
pub const HOLDING: &str = "SELECT held.run_id FROM channels_manual_sync_clamp_status AS held
           JOIN channel_sync_runs AS run ON run.run_id=held.run_id
          WHERE held.account_id=$1 AND held.connection_id=$2 AND held.state<>'released'
            AND run.state = ANY($3::text[]) ORDER BY held.run_id";
pub const ANY: &str = "SELECT 1 FROM channels_manual_sync_clamp_status AS held
           JOIN channel_sync_runs AS run ON run.run_id=held.run_id
          WHERE held.account_id=$1 AND held.connection_id=$2 AND held.state<>'released'
            AND run.state = ANY($3::text[]) LIMIT 1";
/// `readAttentionReason`
pub const PAUSE: &str = "SELECT state FROM channels_manual_sync_clamp_status WHERE run_id=$1";
/// `readVerificationCandidate`
pub const CANDIDATE: &str =
    "SELECT snapshot_id,snapshot_generation,parsed_row_count,captured_at,ingested_at
       FROM channel_inventory_snapshots
      WHERE connection_id=$1 AND surface='staged' AND snapshot_generation > $2 AND ingested_at >= $3::timestamptz
      ORDER BY snapshot_generation DESC LIMIT 1";

const ANEW: &[&str] = &["ingest-live", "ingest-staged", "compose"];

/// The syncs by hand of one connection, and who asks.
#[derive(Clone, Copy)]
pub struct Shown<'a> {
    pub db: &'a Pool,
    /// Who gave a seller's extension its access.
    pub auth: &'a Pool,
    /// Whose listings a run holds paused.
    pub marketplace: &'a Pool,
    pub which: Which<'a>,
    pub context: &'a Context,
    pub commits: &'a Commits,
}

impl Shown<'_> {
    /// `GET /{connectionId}/manual-sync`
    pub async fn read(self) -> Result<Answer, Failed> {
        let told = async { self.latest(self.connection().await?).await };
        match told.await {
            Ok(panel) => Ok(Answer::ok(panel)),
            // Here it is not that the connection cannot be synced.
            Err(UNAVAILABLE) => Ok(refused(
                StatusCode::SERVICE_UNAVAILABLE,
                "manual-sync-unavailable",
            )),
            Err(stop) => stop.answer(),
        }
    }

    /// `POST /{connectionId}/manual-sync/resume-listings`
    pub async fn resume(self, body: Body) -> Result<Answer, Failed> {
        let body = match body.read().await {
            Ok(body) => body,
            Err(refused) => return Ok(refused),
        };
        if !is_empty(&body) {
            return INVALID.answer();
        }
        match self.resumed().await {
            Ok(panel) => Ok(Answer::ok(panel)),
            Err(stop) => stop.answer(),
        }
    }

    async fn resumed(self) -> Result<Value, Stop> {
        changes_only_databases();
        let connection = self.connection().await?;
        let began = Instant::now();
        for row in rows::all(self.db, HOLDING, &self.holding()).await? {
            let id = text(&row, "run_id")?;
            let mut session = self.db.session().await?;
            let run = Run::read(&mut session, id).await?;
            drop(session);
            let Some(run) = run else { continue };
            // One that is being rebuilt may not have ended yet as its own row has it.
            if !ENDS.contains(&run.text("state")?) {
                continue;
            }
            let theirs = Theirs {
                db: self.db,
                marketplace: self.marketplace,
                which: self.which,
                run: id,
                context: self.context,
                commits: self.commits,
            };
            listings::offer_back(theirs, Ended::of(&run)?, began).await;
        }
        self.latest(connection).await
    }

    async fn connection(&self) -> Result<Value, Stop> {
        let found = connections::projected(self.db, self.which.account, self.which.id).await?;
        found.ok_or(ABSENT)
    }

    fn holding(&self) -> [Bind<'_>; 3] {
        [
            Bind::Text(self.which.account),
            Bind::Text(self.which.id),
            Bind::Texts(&ENDS),
        ]
    }

    /// The panel with the connection's last run.
    async fn latest(self, connection: Value) -> Result<Value, Stop> {
        let mut session = self.db.session().await?;
        let latest = read_on(&mut session, LATEST, &Said::all(&[self.which.id.into()])).await?;
        let run = match latest.first() {
            Some(row) => Run::read(&mut session, text(row, "run_id")?).await?,
            None => None,
        };
        drop(session);
        self.panel(connection, run).await
    }

    /// `buildPanel`
    pub(super) async fn panel(self, connection: Value, run: Option<Run>) -> Result<Value, Stop> {
        let inbound = Inbound {
            db: self.db,
            auth: self.auth,
            which: self.which,
            commits: self.commits,
        };
        let coverage = inbound.coverage().await.map_err(|_| UNAVAILABLE)?;
        let mut session = self.db.session().await?;
        let (mut attends, mut candidate) = (None, Value::Null);
        if let Some(run) = &run {
            attends = attention(&mut session, run).await?;
            candidate = candidate_of(&mut session, run).await?;
        }
        drop(session);
        let holds = holds::keeping(self.db, self.which.account, Some(self.which.id)).await?;
        let is_paused = !rows::all(self.db, ANY, &self.holding()).await?.is_empty();

        let is_open = connection["providerKey"] == TCGPLAYER && connection["status"] == "active";
        let stands = match &run {
            Some(run) => Some((run.text("claimant_kind")?, run.text("state")?)),
            None => None,
        };
        let mut actions = match stands {
            _ if !is_open => Vec::new(),
            Some((claimant, state)) => next(claimant, state, attends).to_vec(),
            None => ANEW.to_vec(),
        };
        if is_paused {
            actions.push("resume-listings");
        }
        let staged = staged(stands, &holds);
        let left = match &run {
            Some(run) => Some(left(
                millis(run.text("lease_expires_at")?)?,
                millis(&now())?,
            )),
            None => None,
        };
        let members = run.as_ref().map_or(&[][..], Run::members);
        let requested = members.len();
        let is_composed = |member: &&Value| member["memberKind"] == "composed";
        let composed = members.iter().filter(is_composed).count();
        let run = run.map(Run::told).transpose()?;
        Ok(json!({
            "connection": connection,
            "inboundCoverage": coverage.told(),
            "run": run,
            "actions": actions,
            "listingsPaused": is_paused,
            "leaseCountdownMs": left,
            "requestedListingCount": requested,
            "composedListingCount": composed,
            "attentionReason": attends,
            "verificationCandidate": candidate,
            "stagedStatus": staged,
        }))
    }
}

fn left(until: i64, now: i64) -> i64 {
    until.saturating_sub(now).max(0)
}

/// `readAttentionReason`
async fn attention(session: &mut Session, run: &Run) -> Result<Option<&'static str>, Failed> {
    match run.text("state")? {
        "application-unknown" => return Ok(Some("unknown")),
        "composed" => {}
        _ => return Ok(None),
    }
    let paused = read_on(session, PAUSE, &Said::all(&[run.text("run_id")?.into()])).await?;
    let state = paused.first().map(|row| text(row, "state")).transpose()?;
    Ok(Some(match state {
        Some("recovery") => "recovery",
        _ => "ready",
    }))
}

/// `readVerificationCandidate`: the last Staged inventory that was taken after the upload.
async fn candidate_of(session: &mut Session, run: &Run) -> Result<Value, Failed> {
    // Nothing is newer than the inventory of a run that has none.
    if run.text("state")? != "awaiting-verification"
        || run.is_null("upload_attempted_at")?
        || run.is_null("basis_snapshot_generation")?
    {
        return Ok(Value::Null);
    }
    let basis = run.count("basis_snapshot_generation")?.to_string();
    let of = [
        run.text("connection_id")?,
        &basis,
        run.text("upload_attempted_at")?,
    ];
    let found = read_on(session, CANDIDATE, &Said::all(&of.map(Said::from))).await?;
    let Some(row) = found.first() else {
        return Ok(Value::Null);
    };
    Ok(json!({
        "snapshotId": told(row, "snapshot_id")?,
        "snapshotGeneration": count(row, "snapshot_generation")?,
        "parsedRowCount": told(row, "parsed_row_count")?,
        "capturedAt": told(row, "captured_at")?,
        "ingestedAt": told(row, "ingested_at")?,
    }))
}

/// `resolveManualSyncActions`
fn next(claimant: &str, state: &str, attention: Option<&str>) -> &'static [&'static str] {
    match state {
        _ if ENDS.contains(&state) => ANEW,
        _ if claimant != "manual" => &[],
        "composed" if attention == Some("recovery") => &["retry-clamp"],
        "composed" => &["download"],
        "claimed" => &[
            "record-upload-attempt",
            "record-validation-cancellation",
            "release",
        ],
        "awaiting-verification" => &["ingest-staged", "verify"],
        _ => &[],
    }
}

/// `deriveSellerStagedStatus`, of a run's claimant and state and what holds the seller's listings.
fn staged(run: Option<(&str, &str)>, holds: &[Hold]) -> Value {
    let first = holds.iter().find(|hold| hold.is_sellers);
    let Some(first) = first.or(holds.first()) else {
        let kind = match run {
            Some(("connector", "staged-applied")) => "staged-applied",
            Some(("connector", "awaiting-live-verification")) => "moving-live",
            _ => return Value::Null,
        };
        return json!({ "kind": kind, "action": "none", "holds": [], "recoveryUrl": null });
    };
    // `primaryAction`
    let has = |name: &str| first.told.get(name).is_some();
    let action = match first.reason.as_str() {
        _ if has("reconnectId") => "reconnect",
        "signIn" => "sign-in",
        _ if has("reviewListings") => "review-listings",
        "unconfirmed" => "review-staged",
        _ => "none",
    };
    let is_there = matches!(action, "sign-in" | "review-staged");
    json!({
        "kind": "held",
        "action": action,
        "holds": holds.iter().map(Hold::named).collect::<Vec<_>>(),
        "recoveryUrl": is_there.then_some(PORTAL),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hold(reason: &str, is_sellers: bool, more: Option<(&str, Value)>) -> Hold {
        let mut told = json!({ "heldListings": 1, "summary": "s", "nextAction": "n" });
        if let Some((name, value)) = more {
            told[name] = value;
        }
        Hold {
            reason: reason.into(),
            is_sellers,
            listings: 1,
            told,
        }
    }

    #[test]
    fn a_state_says_what_can_be_done_next() {
        for state in ENDS {
            assert_eq!(next("connector", state, None), ANEW);
        }
        for (state, attention, first) in [
            ("composed", Some("ready"), Some("download")),
            ("composed", Some("recovery"), Some("retry-clamp")),
            ("claimed", None, Some("record-upload-attempt")),
            ("awaiting-verification", None, Some("ingest-staged")),
            ("awaiting-live-verification", None, None),
        ] {
            let told = next("manual", state, attention);
            assert_eq!(told.first().copied(), first, "{state}");
            assert!(next("connector", state, attention).is_empty());
        }
    }

    #[test]
    fn the_first_hold_that_is_the_sellers_says_what_they_do() {
        let of = |holds: &[Hold]| staged(None, holds);
        let told = of(&[hold("batch", false, None), hold("signIn", true, None)]);
        assert_eq!(told["action"], "sign-in");
        assert_eq!(told["recoveryUrl"], PORTAL);
        let names: Vec<&String> = told["holds"][0].as_object().unwrap().keys().collect();
        assert_eq!(names, ["reason", "heldListings", "summary", "nextAction"]);
        for (reason, more, action) in [
            (
                "session",
                Some(("reconnectId", json!("chn_1"))),
                "reconnect",
            ),
            (
                "invalid",
                Some(("reviewListings", json!(true))),
                "review-listings",
            ),
            ("unconfirmed", None, "review-staged"),
            ("pending", None, "none"),
        ] {
            assert_eq!(of(&[hold(reason, true, more)])["action"], action);
        }
        assert_eq!(
            of(&[hold("batch", false, None)])["recoveryUrl"],
            Value::Null
        );
    }

    #[test]
    fn a_run_of_the_extension_says_how_far_it_is() {
        let of = |claimant, state| staged(Some((claimant, state)), &[])["kind"].clone();
        assert_eq!(of("connector", "staged-applied"), "staged-applied");
        assert_eq!(of("connector", "awaiting-live-verification"), "moving-live");
        assert_eq!(of("connector", "claimed"), Value::Null);
        assert_eq!(of("manual", "staged-applied"), Value::Null);
        assert_eq!(staged(None, &[]), Value::Null);
    }

    #[test]
    fn no_time_is_left_after_the_end() {
        assert_eq!((left(5, 3), left(3, 5)), (2, 0));
    }
}
