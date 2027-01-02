//! A new sync by hand, of the changes that wait for TCGplayer: `compose` of `manual-sync/api/runtime.ts` over
//! `composeTcgplayerSyncRun` of `tcgplayer-csv/api/runtime.ts`.

use super::{
    ACTION, INVALID, Said, Stop, TCGPLAYER, UNPROVEN, authorized,
    composition::{self, Basis, Links},
    end::is_empty,
    panel::Shown,
    run::Run,
    snapshot::{LOCK, pinned},
    step,
};
use crate::{NAME, Row, column, count, read_on, safe, text, told};
use chase_sets_api_mounts::{
    Answer, Body, Failed,
    rows::{self, Bind},
};
use chase_sets_channels_outbound_operations_runner::postgres::reserve::{
    Asked, Reservation, reserve,
};
use chase_sets_channels_sync_run_runner::COMPOSED;
use chase_sets_event_store::{
    Append, Client, Expected, NewEvent, Session, append, create_id, now,
    room::{self, changes_only_databases},
};
use chase_sets_projection_runner::js;
use chase_sets_projection_runner::postgres::Handler;
use http::StatusCode;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// `ChannelSyncRunError`
const RUNNING: Stop = Stop::Refused(StatusCode::CONFLICT, "run-outstanding");
const OLD: Stop = Stop::Refused(StatusCode::CONFLICT, "staged-basis-stale");

/// What one row of a run comes to while the run is made, at most.
const MEMBER: usize = 16 * 1024;

pub const OUTSTANDING: &str = "SELECT 1 FROM channel_sync_runs WHERE connection_id=$1 AND state IN ('composed','claimed','awaiting-verification') LIMIT 1";
/// The newest Staged inventory, and whether every row of its file is stored.
const BASIS: &str = "SELECT snapshot_id,snapshot_generation,parsed_row_count=(\
    SELECT count(*) FROM channel_inventory_snapshot_rows AS stored WHERE stored.snapshot_id=snapshot.snapshot_id\
    ) AS is_whole FROM channel_inventory_snapshots AS snapshot \
    WHERE connection_id=$1 AND surface='staged' \
    ORDER BY snapshot_generation DESC,snapshot_id COLLATE \"C\" DESC LIMIT 1";
/// `assertFreshBasis`: the inventory that the last run was verified by.
pub const FRESH: &str = "SELECT verification_snapshot_generation FROM channel_sync_runs
     WHERE connection_id=$1 AND state NOT IN ('composed','claimed','awaiting-verification')
       AND verification_snapshot_generation IS NOT NULL
     ORDER BY sequence DESC LIMIT 1";
pub const LINKS: &str =
    "SELECT channel_listing_id,external_listing_id FROM channels_channel_listing_links
     WHERE connection_id=$1 AND channel_listing_id=ANY($2::text[])";
const ROWS: &str = "SELECT external_key,condition_text,total_quantity,pending_quantity_delta,\
    price_amount_minor,reference_columns FROM channel_inventory_snapshot_rows \
    WHERE snapshot_id=$1 AND external_key=ANY($2::text[]) ORDER BY row_number";
pub const SEQUENCE: &str = "SELECT coalesce(max(sequence),0)+1 AS next_sequence FROM channel_sync_runs WHERE connection_id=$1";
/// Whether the seller is still switching over to Inventory.
pub const CUTOVER: &str =
    "SELECT status FROM inventory_switch_cutover_baselines WHERE account_id=$1";
/// How many changes wait, as far as one run takes them.
pub const WAITING: &str = "SELECT count(*) AS waiting FROM (SELECT 1 FROM channel_outbound_operations \
    WHERE connection_id=$1 AND status='pending' LIMIT $2::bigint) AS waiting";
/// The documents in force at a time, whose bounds are as exact as a JavaScript date.
pub const POLICIES: &str = "SELECT DISTINCT ON (policy_key) policy_key,value,document_id,effective_from,effective_until \
    FROM platform_policy_documents WHERE policy_key=ANY($1::text[]) AND status='active' \
    AND isfinite(effective_from) AND date_trunc('milliseconds',effective_from)<=$2::timestamptz \
    AND (effective_until IS NULL OR isfinite(effective_until) \
      AND $2::timestamptz<date_trunc('milliseconds',effective_until)) \
    ORDER BY policy_key,effective_from DESC,updated_at DESC,document_id DESC";

/// A policy whose value is one whole number.
pub struct Dial {
    pub key: &'static str,
    pub name: &'static str,
    pub launch: i64,
    pub least: i64,
    pub most: i64,
}

/// `tcgplayerManualClaimLeasePolicy`
pub const LEASE: Dial = Dial {
    key: "channels.tcgplayer-manual-claim-lease",
    name: "leaseMs",
    launch: 1_800_000,
    least: 60_000,
    most: 7_200_000,
};
/// `tcgplayerStagedImportPolicy`
pub const BATCH: Dial = Dial {
    key: "channels.tcgplayer-staged-import",
    name: "maxRowsPerBatch",
    launch: 500,
    least: 1,
    most: 1_000_000,
};

impl Dial {
    /// What it is with these documents in force, and the one that says so.
    pub fn read<'r>(&self, found: &'r [Row]) -> Result<(i64, Option<&'r Row>), Failed> {
        let is_this = |row: &&Row| row.get("policy_key").is_some_and(|key| key == self.key);
        let Some(row) = found.iter().find(is_this) else {
            return Ok((self.launch, None));
        };
        let value = column(row, "value")?.as_object();
        let value = value.filter(|value| value.len() == 1);
        let number = value.and_then(|value| safe(value.get(self.name)?.as_f64()?));
        let number = number.filter(|number| (self.least..=self.most).contains(number));
        let unread = || Failed("a policy of syncs cannot be read".into());
        Ok((number.ok_or_else(unread)?, Some(row)))
    }
}

/// `freezeManualClaimLeasePolicySnapshot`: what the lease rests on, which stays with the run.
fn frozen(lease: i64, document: Option<&Row>, at: &str) -> Result<Value, Failed> {
    let of = |name| document.map_or(Ok(Value::Null), |row| told(row, name));
    let mut frozen = json!({
        "policyKey": LEASE.key,
        "value": { "leaseMs": lease },
        "source": if document.is_some() { "policy" } else { "fallback" },
        "documentId": of("document_id")?,
        "effectiveFrom": of("effective_from")?,
        "effectiveUntil": of("effective_until")?,
        "resolvedAt": at,
    });
    frozen["digest"] = digest(&js::stringify(&frozen)).into();
    Ok(frozen)
}

fn digest(text: &str) -> String {
    let digest = Sha256::digest(text.as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// How a run is to be made, which is settled before it is begun.
struct Terms {
    at: String,
    lease: i64,
    policy: Value,
    most: i64,
    is_switching: bool,
}

impl Shown<'_> {
    /// `POST /{connectionId}/manual-sync/compose`
    pub async fn compose(self, body: Body) -> Result<Answer, Failed> {
        let body = match body.read().await {
            Ok(body) => body,
            Err(refused) => return Ok(refused),
        };
        if !is_empty(&body) {
            return INVALID.answer();
        }
        match self.composed().await {
            Ok(panel) => Ok(Answer::ok(panel)),
            Err(stop) => stop.answer(),
        }
    }

    async fn composed(self) -> Result<Value, Stop> {
        changes_only_databases();
        let connection = authorized(self.db, self.which).await?;
        let terms = self.terms().await?;
        let mut session = self.db.session().await?;
        session.begin().await?;
        let basis = basis(&mut session, self.which.id).await?;
        let (mut session, reserved) = self.reserve(session, &terms).await?;
        let Some(reserved) = reserved else {
            // What the connection's health was found to be stays.
            session.commit().await?;
            return Err(ACTION);
        };
        let run = self.store(&mut session, &terms, reserved, basis).await?;
        session.commit().await?;
        drop(session);
        self.panel(connection, Some(run)).await
    }

    /// The policies in force, whether Inventory holds the seller's channels, and room for what will be made.
    async fn terms(&self) -> Result<Terms, Stop> {
        let at = now();
        let keys = [LEASE.key, BATCH.key];
        let of = [Bind::Texts(&keys), Bind::Text(&at)];
        let found = rows::all(self.db, POLICIES, &of).await?;
        let (lease, document) = LEASE.read(&found)?;
        let (most, _) = BATCH.read(&found)?;
        let policy = frozen(lease, document, &at)?;
        let of = [Bind::Text(self.which.account)];
        let switching = rows::all(self.inventory, CUTOVER, &of).await?;
        let is_switching = match switching.first() {
            Some(row) => text(row, "status")? != "active",
            None => false,
        };
        let limit = most.to_string();
        let of = [self.which.id, &limit].map(Said::from);
        let mut session = self.db.session().await?;
        let waiting = read_on(&mut session, WAITING, &Said::all(&of)).await?;
        drop(session);
        let waiting = count(waiting.first().ok_or_else(rows::unread)?, "waiting")?;
        let waiting = usize::try_from(waiting).unwrap_or(usize::MAX);
        room::makes(waiting.saturating_mul(MEMBER)).await?;
        Ok(Terms {
            at,
            lease,
            policy,
            most,
            is_switching,
        })
    }

    async fn reserve(
        &self,
        session: Session,
        terms: &Terms,
    ) -> Result<(Session, Option<Reservation>), Stop> {
        let wakes = self.db.wakes().is_some();
        let connection = self.which.id.to_owned();
        let claimant = self.context.performed_by_user_id.clone();
        let (most, lease_ms, is_switching) = (terms.most, terms.lease, terms.is_switching);
        let work = async move |client: &Client, awaited: &dyn Fn() -> bool| {
            let mut handler = Handler::for_request(client, awaited, NAME, wakes);
            let asked = Asked {
                connection: &connection,
                claimant: &claimant,
                most,
                lease_ms,
                is_switching,
            };
            reserve(&mut handler, &asked).await
        };
        let (session, done) = session.lend(work).await?;
        let failed = |error| Failed(format!("no change was taken for a run: {error:?}"));
        Ok((session, done.map_err(failed)?))
    }

    /// Makes the run of what was taken, and stores and projects it.
    async fn store(
        &self,
        session: &mut Session,
        terms: &Terms,
        reserved: Reservation,
        mut basis: Basis,
    ) -> Result<Run, Stop> {
        let connection = self.which.id;
        let links = links(session, connection, &reserved).await?;
        let keys = Said::list(composition::keys(&links));
        let of = [&basis.id, &keys].map(|text| Said::from(text.as_str()));
        for row in read_on(session, ROWS, &Said::all(&of)).await? {
            basis.add(row)?;
        }
        let pin = pinned(session, connection, false).await?.ok_or(UNPROVEN)?;
        let members = composition::members(&reserved, &links, &basis)?;
        let next = read_on(session, SEQUENCE, &Said::all(&[connection.into()])).await?;
        let sequence = count(next.first().ok_or_else(rows::unread)?, "next_sequence")?;
        let id = create_id("csr");
        let run = json!({
            "runId": id,
            "revision": 0,
            "sequence": sequence,
            "connectionId": connection,
            "providerKey": TCGPLAYER,
            "reservationId": reserved.id,
            "claimant": {
                "claimantKind": "manual",
                "claimantId": self.context.performed_by_user_id,
            },
            "leaseExpiresAt": reserved.lease_expires,
            "manualClaimLeasePolicySnapshot": terms.policy,
            "state": "composed",
            "basisKind": "snapshot",
            "basisSnapshotId": basis.id,
            "basisSnapshotGeneration": basis.generation,
            "basisDigest": null,
            "verificationSnapshotId": null,
            "verificationSnapshotGeneration": null,
            "uploadAttemptedAt": null,
            "uploadFileName": null,
            "importSummary": null,
            "stagedReadback": null,
            "createdAt": terms.at,
            "updatedAt": terms.at,
            "membershipCompleteness": { "kind": "complete", "total": members.len() },
            "members": members,
        });
        let event = NewEvent {
            kind: COMPOSED,
            payload: json!({ "run": run, "csvHeader": pin.header }),
            metadata: Value::Null,
        };
        let stream = &step::stream(&id);
        let stored = append(
            session,
            Append {
                stream,
                expected: Expected::Version(0),
                context: self.context,
                events: &[event],
            },
        )
        .await?;
        let stored = stored.into_iter().next().ok_or_else(rows::unread)?;
        step::create(session, stream, stored, &terms.at).await?;
        let run = Run::read(session, &id).await?;
        run.ok_or_else(|| Failed("a run is not there after it was made".into()).into())
    }
}

/// The inventory that a new run changes, while none is under way. Until the transaction ends nobody else begins one.
async fn basis(session: &mut Session, connection: &str) -> Result<Basis, Stop> {
    let lock = format!("tcgplayer-run:{connection}");
    let of = [lock.as_str()].map(Said::from);
    session.query(LOCK, &Said::all(&of)).await?;
    let of = [connection].map(Said::from);
    let running = session.query(OUTSTANDING, &Said::all(&of)).await?;
    if !running.is_empty() {
        return Err(RUNNING);
    }
    let found = read_on(session, BASIS, &Said::all(&of)).await?;
    let row = found.first().ok_or(UNPROVEN)?;
    if *column(row, "is_whole")? != Value::Bool(true) {
        return Err(UNPROVEN);
    }
    let generation = count(row, "snapshot_generation")?;
    let last = read_on(session, FRESH, &Said::all(&of)).await?;
    if let Some(last) = last.first()
        && generation <= count(last, "verification_snapshot_generation")?
    {
        return Err(OLD);
    }
    Ok(Basis::of(text(row, "snapshot_id")?.to_owned(), generation))
}

/// `readTcgplayerExternalListingIds`
async fn links(
    session: &mut Session,
    connection: &str,
    reserved: &Reservation,
) -> Result<Links, Failed> {
    let listings = reserved.taken.iter();
    let listings = Said::list(listings.map(|one| one.channel_listing.as_str()).collect());
    let of = [connection, &listings].map(Said::from);
    let mut links = Links::new();
    for row in read_on(session, LINKS, &Said::all(&of)).await? {
        let external = column(&row, "external_listing_id")?.as_str();
        let listing = text(&row, "channel_listing_id")?.to_owned();
        links.insert(listing, external.map(str::to_owned));
    }
    Ok(links)
}

/// The key, the name, the launch value and the bounds of each policy.
#[cfg(test)]
pub fn dials() -> [(&'static str, &'static str, [i64; 3]); 2] {
    [LEASE, BATCH].map(|dial| (dial.key, dial.name, [dial.launch, dial.least, dial.most]))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn document(value: Value) -> Vec<Row> {
        let row = json!({
            "policy_key": LEASE.key,
            "value": value,
            "document_id": "pol_1",
            "effective_from": "2026-07-01T10:00:00.000Z",
            "effective_until": null,
        });
        vec![row.as_object().unwrap().clone().into_iter().collect()]
    }

    #[test]
    fn a_policy_is_one_whole_number_in_its_bounds() {
        let read = |value: Value| LEASE.read(&document(value)).map(|(value, _)| value).ok();
        assert_eq!(read(json!({ "leaseMs": 60_000 })), Some(60_000));
        assert_eq!(read(json!({ "leaseMs": 7_200_000.0 })), Some(7_200_000));
        for wrong in [
            json!({ "leaseMs": 59_999 }),
            json!({ "leaseMs": 7_200_001 }),
            json!({ "leaseMs": 60_000.5 }),
            json!({ "leaseMs": "60000" }),
            json!({ "leaseMs": 60_000, "more": 1 }),
            json!({ "maxRowsPerBatch": 60_000 }),
            json!([60_000]),
            json!(null),
        ] {
            assert_eq!(read(wrong.clone()), None, "{wrong}");
        }
        assert_eq!(LEASE.read(&[]).unwrap().0, 1_800_000);
        assert_eq!(BATCH.read(&document(json!(1))).unwrap().0, 500);
    }

    #[test]
    fn what_a_lease_rests_on_is_kept_with_its_digest() {
        let at = "2026-07-01T10:00:00.000Z";
        let kept = frozen(60_000, None, at).unwrap();
        let text = concat!(
            r#"{"policyKey":"channels.tcgplayer-manual-claim-lease","value":{"leaseMs":60000},"#,
            r#""source":"fallback","documentId":null,"effectiveFrom":null,"effectiveUntil":null,"#,
            r#""resolvedAt":"2026-07-01T10:00:00.000Z""#
        );
        let whole = format!("{text},\"digest\":\"{}\"}}", digest(&format!("{text}}}")));
        assert_eq!(js::stringify(&kept), whole);
        let rows = document(json!({ "leaseMs": 60_000 }));
        let kept = frozen(60_000, rows.first(), at).unwrap();
        assert_eq!(kept["source"], "policy");
        assert_eq!(kept["documentId"], "pol_1");
    }
}
