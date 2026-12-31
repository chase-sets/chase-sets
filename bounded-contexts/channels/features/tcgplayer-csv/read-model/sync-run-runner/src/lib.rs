//! The leased Channels TCGplayer Sync Run projection replay pass, its
//! truncating recovery and the operator's blocked-stream retry. No bootstrap,
//! wake, readiness or serving change. Each stored fact passes the incumbent's
//! `channelSyncRunEventCodec` and becomes the statements of
//! `buildTcgplayerCsvProjectionHandlers` with node-postgres's binds. See the
//! README for what it does not cover.
use chase_sets_projection_runner::{
    Cascades, Fact, Replay, js,
    time::{self, Parsed},
};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "channels.tcgplayer-csv-projection";
pub const PROJECTION: &str = "tcgplayer-csv-projection";
pub const CHECKPOINT: &str = "tcgplayer-csv-projection:channels:v1";
pub const LEASE: &str = "projection-group:channels.tcgplayer-csv-projection";
pub const COMPOSED: &str = "channels.tcgplayer-sync-run.composed";
pub const CONNECTOR_BOUND: &str = "channels.tcgplayer-sync-run.connector-bound";
pub const MOVE_ADMITTED: &str = "channels.tcgplayer-sync-run.move-admitted";
pub const TRANSITIONED: &str = "channels.tcgplayer-sync-run.transitioned";
/// The worker graph's order (the handler set's sorted names), which the event
/// page binds.
pub const EVENT_TYPES: [&str; 4] = [COMPOSED, CONNECTOR_BOUND, MOVE_ADMITTED, TRANSITIONED];
/// The subscription's `streamPrefixes`, narrower than the context's own.
pub const STREAM_PREFIXES: &[&str] = &["channels.tcgplayer-sync-run-"];
/// The group's `ownedTables`, which its reset truncates.
pub const OWNED_TABLES: &[&str] = &["channel_sync_runs", "channel_sync_run_rows"];
pub const TRUNCATE: &str = "TRUNCATE TABLE channel_sync_runs, channel_sync_run_rows";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "channels",
    target: "channels",
    version: 1,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "channel sync run mutation rejected",
    interrupted: "channel sync run transaction interrupted",
};

// The incumbent's statements, byte for byte.
/// A run's creation, server-composed or bound to a connector's readback.
pub const CREATE_SQL: &str = r#"INSERT INTO channel_sync_runs
     (run_id,revision,sequence,connection_id,provider_key,reservation_id,claimant_kind,claimant_id,lease_expires_at,
      manual_claim_lease_policy_snapshot,state,basis_snapshot_id,basis_snapshot_generation,verification_snapshot_id,
      verification_snapshot_generation,upload_attempted_at,upload_file_name,import_summary,csv_header,member_count,
      member_digest,created_at,updated_at,last_stream_version,basis_kind,basis_digest,staged_readback)
     VALUES ($1,0,$2,$3,'tcgplayer',$4,$5,$6,$7,$8::jsonb,$16,$9,$10,NULL,NULL,$17::timestamptz,$18,NULL,$11::jsonb,$12,$13,
      $14,$14,$15,$19,$20,NULL)
     ON CONFLICT (run_id) DO NOTHING"#;
/// The stored run a creation that wrote nothing must match.
pub const HELD_SQL: &str = "SELECT reservation_id,member_count,member_digest,last_stream_version FROM channel_sync_runs WHERE run_id=$1";
/// A new run's members.
pub const MEMBERS_SQL: &str = r#"INSERT INTO channel_sync_run_rows
     (run_id,operation_id,ordinal,reservation_id,attempt_id,claim_generation,channel_listing_id,listing_id,
      desired_state_sequence,listing_revision,payload_digest,member_kind,external_key,condition_text,basis_snapshot_id,
      basis_snapshot_generation,basis_total_quantity,basis_price_amount_minor,target_quantity,target_price_amount_minor,
      csv_row_json,refusal_reason,mapping_dimension,mapping_source_key,provider_action)
     SELECT $1,row.operation_id,row.ordinal,row.reservation_id,row.attempt_id,row.claim_generation,row.channel_listing_id,
            row.listing_id,row.desired_state_sequence,row.listing_revision,row.payload_digest,row.member_kind,row.external_key,
            row.condition_text,row.basis_snapshot_id,row.basis_snapshot_generation,row.basis_total_quantity,
            row.basis_price_amount_minor,row.target_quantity,row.target_price_amount_minor,row.csv_row_json,
            row.refusal_reason,row.mapping_dimension,row.mapping_source_key,row.provider_action
     FROM jsonb_to_recordset($2::jsonb) AS row(
       operation_id text,ordinal integer,reservation_id text,attempt_id text,claim_generation bigint,
       channel_listing_id text,listing_id text,desired_state_sequence bigint,listing_revision bigint,payload_digest text,
       member_kind text,external_key text,condition_text text,basis_snapshot_id text,basis_snapshot_generation bigint,
       basis_total_quantity integer,basis_price_amount_minor bigint,target_quantity integer,target_price_amount_minor bigint,
       csv_row_json jsonb,refusal_reason text,mapping_dimension text,mapping_source_key text,provider_action text
     )"#;
/// A run's next state and the evidence that decided it.
pub const TRANSITION_SQL: &str = r#"UPDATE channel_sync_runs SET state=$5,revision=revision+1,updated_at=$6,
     upload_attempted_at=coalesce($7::timestamptz,upload_attempted_at),
     verification_snapshot_id=coalesce($8,verification_snapshot_id),
     verification_snapshot_generation=coalesce($9,verification_snapshot_generation),
     upload_file_name=coalesce($10,upload_file_name),
     import_summary=coalesce($11::jsonb,import_summary),last_stream_version=$12,
     staged_readback=coalesce($13::jsonb,staged_readback),
     live_readback=coalesce($14::jsonb,live_readback)
     WHERE run_id=$1 AND reservation_id=$2 AND revision=$3 AND state=$4 AND last_stream_version<$12"#;
/// A run's one admitted Live move.
pub const MOVE_SQL: &str = r#"UPDATE channel_sync_runs SET state='awaiting-live-verification',revision=revision+1,updated_at=$4,
     staged_readback=$5::jsonb,move_attempted_at=$6::timestamptz,last_stream_version=$7
     WHERE run_id=$1 AND reservation_id=$2 AND revision=$3 AND state='awaiting-verification'
       AND basis_kind='connector-readback' AND move_attempted_at IS NULL AND last_stream_version<$7"#;
/// The stored version a change that wrote nothing must already have reached.
pub const VERSION_SQL: &str = "SELECT last_stream_version FROM channel_sync_runs WHERE run_id=$1";

/// A stored run's members as `mapMember` reads them, a page at a time in the
/// order of their ordinals (`readRun`).
pub const READ_MEMBERS_SQL: &str = "SELECT jsonb_build_object('operationId',operation_id,'attemptId',attempt_id,
       'claimGeneration',claim_generation,'reservationId',reservation_id,'channelListingId',channel_listing_id,
       'listingId',listing_id,'desiredStateSequence',desired_state_sequence,'listingRevision',listing_revision,
       'payloadDigest',payload_digest,'ordinal',ordinal,'memberKind',member_kind,'externalKey',external_key,
       'conditionText',condition_text,'basisSnapshotId',basis_snapshot_id,
       'basisSnapshotGeneration',basis_snapshot_generation,'basisTotalQuantity',basis_total_quantity,
       'basisPriceAmountMinor',basis_price_amount_minor,'targetQuantity',target_quantity,
       'targetPriceAmountMinor',target_price_amount_minor,'csvRow',csv_row_json,'refusalReason',refusal_reason,
       'mappingDimension',CASE WHEN member_kind='refused' THEN mapping_dimension END,
       'mappingSourceKey',CASE WHEN member_kind='refused' THEN mapping_source_key END)
       || CASE WHEN member_kind='already-satisfied'
          THEN jsonb_build_object('providerAction',provider_action) ELSE '{}'::jsonb END
     FROM channel_sync_run_rows WHERE run_id=$1 AND ordinal>$2 ORDER BY ordinal LIMIT $3";

/// Whether `mapMember` accepts a stored member, beyond what its table lets in.
pub fn member_reads(member: &Value) -> bool {
    let text = |key: &str| member[key].as_str();
    let refused = text("memberKind") == Some("refused");
    match (text("refusalReason"), member["csvRow"].as_object()) {
        (Some(reason), None) => refused && REFUSAL_REASONS.contains(&reason),
        (None, Some(cells)) => !refused && cells.values().all(Value::is_string),
        (None, None) => text("memberKind") == Some("already-satisfied"),
        _ => false,
    }
}

/// The statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// What the incumbent's handler does with a decoded fact.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Plan {
    /// Insert the run, then its members when that wrote a row. Otherwise the
    /// stored run must be this one, at this version or later.
    Create {
        insert: Statement,
        members: Statement,
        run: String,
        reservation: String,
        count: i32,
        digest: String,
    },
    /// Update the run. When that writes nothing, the stored run must already
    /// be at this version or later.
    Change { update: Statement, run: String },
}

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's codec throws, which quarantines the stream.
    Poison,
    /// An otherwise accepted fact holds a zoned time outside the forms the
    /// shared `Date.parse` evaluates. The group stalls rather than guess.
    Time,
}

/// The incumbent's writes for a handled fact, `None` for another type. The
/// revision, state and version fences are in the SQL.
pub fn plan(row: &Fact) -> Result<Option<Plan>, Stop> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let mut times = Times::default();
    let plan = match kind {
        COMPOSED => create(data, false, row, &mut times),
        CONNECTOR_BOUND => create(data, true, row, &mut times),
        MOVE_ADMITTED => admit_move(data, row, &mut times),
        _ => transition(data, row, &mut times),
    }
    .ok_or(Stop::Poison)?;
    if times.unread {
        return Err(Stop::Time);
    }
    Ok(Some(plan))
}

/// `Number.MAX_SAFE_INTEGER`.
const MAX_SAFE: i64 = 9_007_199_254_740_991;

/// `legacyRunKeys`, then the three `runKeys` adds to them.
const RUN_KEYS: [&str; 24] = [
    "runId",
    "revision",
    "sequence",
    "connectionId",
    "providerKey",
    "reservationId",
    "claimant",
    "leaseExpiresAt",
    "manualClaimLeasePolicySnapshot",
    "state",
    "basisSnapshotId",
    "basisSnapshotGeneration",
    "verificationSnapshotId",
    "verificationSnapshotGeneration",
    "uploadAttemptedAt",
    "uploadFileName",
    "importSummary",
    "createdAt",
    "updatedAt",
    "membershipCompleteness",
    "members",
    "basisKind",
    "basisDigest",
    "stagedReadback",
];
const LEGACY_RUN_KEYS: usize = 21;

/// Each member field and the column `insertMembers` gives it. Every kind of
/// member holds all of them; an already-satisfied one adds `providerAction`.
const MEMBER_COLUMNS: [(&str, &str); 23] = [
    ("operationId", "operation_id"),
    ("ordinal", "ordinal"),
    ("reservationId", "reservation_id"),
    ("attemptId", "attempt_id"),
    ("claimGeneration", "claim_generation"),
    ("channelListingId", "channel_listing_id"),
    ("listingId", "listing_id"),
    ("desiredStateSequence", "desired_state_sequence"),
    ("listingRevision", "listing_revision"),
    ("payloadDigest", "payload_digest"),
    ("memberKind", "member_kind"),
    ("externalKey", "external_key"),
    ("conditionText", "condition_text"),
    ("basisSnapshotId", "basis_snapshot_id"),
    ("basisSnapshotGeneration", "basis_snapshot_generation"),
    ("basisTotalQuantity", "basis_total_quantity"),
    ("basisPriceAmountMinor", "basis_price_amount_minor"),
    ("targetQuantity", "target_quantity"),
    ("targetPriceAmountMinor", "target_price_amount_minor"),
    ("csvRow", "csv_row_json"),
    ("refusalReason", "refusal_reason"),
    ("mappingDimension", "mapping_dimension"),
    ("mappingSourceKey", "mapping_source_key"),
];

/// `tcgplayerLocalRefusalReasons`.
pub const REFUSAL_REASONS: [&str; 11] = [
    "provider-catalog-item-reference-unlinked",
    "provider-catalog-item-reference-ambiguous",
    "provider-product-reference-unlinked",
    "provider-product-reference-ambiguous",
    "provider-reference-wrong-family",
    "staged-basis-row-absent",
    "staged-pending-delta-unknown",
    "price-unresolvable",
    "price-not-cents-exact",
    "currency-not-usd",
    "condition-identity-ambiguous",
];
/// A Staged readback's `outcomeUnknownReasons`.
const STAGED_REASONS: [&str; 7] = [
    "missing-completeness-discriminator",
    "incomplete-readback",
    "overflow-readback",
    "authority-unavailable",
    "id-set-changed",
    "member-projection-mismatch",
    "non-member-drift",
];
/// A Live readback's `liveMoveUnknownReasons`.
const LIVE_REASONS: [&str; 7] = [
    "authority-unavailable",
    "unreadable-readback",
    "overflow-readback",
    "member-absent",
    "price-mismatch",
    "quantity-mismatch",
    "sales-unaccounted",
];

/// Whether an accepted time was one the shared `Date.parse` does not read.
#[derive(Default)]
struct Times {
    unread: bool,
}

impl Times {
    /// `assertTimezoneInstant`: a zoned text `Date.parse` reads. The inner
    /// `None` is a time left unread, which stalls the fact unless another rule
    /// refuses it.
    fn instant(&mut self, value: &Value) -> Option<Option<i64>> {
        let text = value.as_str().filter(|text| zoned(text))?;
        match time::parse(text) {
            Parsed::Ms(ms) => Some(Some(ms)),
            Parsed::NaN => None,
            Parsed::Unknown => {
                self.unread = true;
                Some(None)
            }
        }
    }
}

/// `/(?:Z|[+-]\d{2}:\d{2})$/`.
fn zoned(text: &str) -> bool {
    text.ends_with('Z')
        || matches!(
            text.as_bytes(),
            [.., b'+' | b'-', a, b, b':', c, d]
                if [a, b, c, d].iter().all(|digit| digit.is_ascii_digit())
        )
}

/// `assertClosedRecord`: exactly these fields.
fn closed(data: &Map<String, Value>, keys: &[&str]) -> Option<()> {
    check(data.len() == keys.len() && keys.iter().all(|key| data.contains_key(*key)))
}

fn check(holds: bool) -> Option<()> {
    holds.then_some(())
}

fn null(data: &Map<String, Value>, key: &str) -> bool {
    data.get(key).is_some_and(Value::is_null)
}

/// `assertSafeInteger`.
fn int(value: &Value, min: i64, max: i64) -> Option<i64> {
    let number = value.as_f64().filter(|n| n.fract() == 0.0)?;
    // Every range here is a safe one, where the conversions are exact.
    (min as f64..=max as f64)
        .contains(&number)
        .then_some(number as i64)
}

/// `assertBoundedText`: 1 to `max` UTF-16 units.
fn bounded(value: &Value, max: usize) -> Option<&str> {
    value
        .as_str()
        .filter(|text| (1..=max).contains(&js::length(text)))
}

/// `/^[0-9a-f]{64}$/`.
fn hex64(text: &str) -> bool {
    text.len() == 64 && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn sha256(text: &str) -> String {
    hex(Sha256::digest(text.as_bytes()).as_slice())
}

fn hex(digest: &[u8]) -> String {
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn text(value: &str) -> Option<String> {
    Some(value.to_owned())
}

/// `value === null ? null : JSON.stringify(value)`.
fn json(value: &Value) -> Option<String> {
    (!value.is_null()).then(|| js::stringify(value))
}

/// `decodeSnapshotRun` with the composed event's own rules, or
/// `assertConnectorReadbackRun` with `assertConnectorReadbackHeader`, then
/// `projectChannelSyncRunComposed`. `None` is a throw.
fn create(
    data: &Map<String, Value>,
    connector: bool,
    row: &Fact,
    times: &mut Times,
) -> Option<Plan> {
    closed(data, &["run", "csvHeader"])?;
    let run = data.get("run")?.as_object()?;
    let header = data.get("csvHeader")?;
    // A composed run recorded before connector-readback runs existed names no basis kind.
    let legacy = !connector && !run.contains_key("basisKind");
    let keys = if legacy {
        &RUN_KEYS[..LEGACY_RUN_KEYS]
    } else {
        &RUN_KEYS[..]
    };
    closed(run, keys)?;
    let (members, lease) = common(run, !connector, times)?;
    let field = |key: &str| run.get(key);
    let is = |key: &str, expected: &str| run.get(key).and_then(Value::as_str) == Some(expected);
    check(
        int(field("revision")?, 0, 0).is_some()
            && null(run, "verificationSnapshotId")
            && null(run, "verificationSnapshotGeneration")
            && null(run, "importSummary"),
    )?;
    let claimant = field("claimant")?;
    let (basis, state, generation) = if connector {
        let digest = field("basisDigest")?.as_str().filter(|d| hex64(d))?;
        check(
            is("basisKind", "connector-readback")
                && null(run, "basisSnapshotId")
                && null(run, "basisSnapshotGeneration")
                && null(run, "stagedReadback")
                && claimant["claimantKind"] == "connector"
                && is(
                    "uploadFileName",
                    &format!("chase-sets-staged-{}.csv", &digest[..16]),
                ),
        )?;
        let uploaded = times.instant(field("uploadAttemptedAt")?)?;
        if let (Some(uploaded), Some(lease)) = (uploaded, lease) {
            check(uploaded <= lease)?;
        }
        check(
            members.iter().all(|m| kind_of(m) != "refused")
                && members.iter().any(|m| kind_of(m) == "composed"),
        )?;
        connector_header(header.as_array()?, &members)?;
        ("connector-readback", "awaiting-verification", None)
    } else {
        check(
            (legacy
                || (is("basisKind", "snapshot")
                    && null(run, "basisDigest")
                    && null(run, "stagedReadback")))
                && null(run, "uploadAttemptedAt")
                && null(run, "uploadFileName"),
        )?;
        let snapshot = bounded(field("basisSnapshotId")?, 512)?;
        let generation = int(field("basisSnapshotGeneration")?, 1, MAX_SAFE)?;
        check(members.iter().all(|member| {
            kind_of(member) == "refused"
                || (member["basisSnapshotId"] == snapshot
                    && int(&member["basisSnapshotGeneration"], 1, MAX_SAFE) == Some(generation))
        }))?;
        check(header.as_array()?.iter().all(Value::is_string))?;
        ("snapshot", "composed", Some(generation))
    };
    check(is("state", state))?;
    let id = field("runId")?.as_str()?;
    let reservation = field("reservationId")?.as_str()?;
    let digest = member_digest(field("members")?);
    let count = i32::try_from(members.len()).ok()?;
    let bind = |value: Option<&Value>| value.and_then(Value::as_str).map(str::to_owned);
    Some(Plan::Create {
        insert: Statement {
            sql: CREATE_SQL,
            values: vec![
                text(id),
                Some(int(field("sequence")?, 1, MAX_SAFE)?.to_string()),
                bind(field("connectionId")),
                text(reservation),
                bind(claimant.get("claimantKind")),
                bind(claimant.get("claimantId")),
                bind(field("leaseExpiresAt")),
                json(field("manualClaimLeasePolicySnapshot")?),
                bind(field("basisSnapshotId")),
                generation.map(|n| n.to_string()),
                Some(js::stringify(header)),
                Some(count.to_string()),
                text(&digest),
                bind(field("createdAt")),
                Some(row.version.to_string()),
                text(state),
                bind(field("uploadAttemptedAt")),
                bind(field("uploadFileName")),
                text(basis),
                bind(field("basisDigest")),
            ],
        },
        members: Statement {
            sql: MEMBERS_SQL,
            values: vec![text(id), Some(js::stringify(&member_rows(&members)))],
        },
        run: id.to_owned(),
        reservation: reservation.to_owned(),
        count,
        digest,
    })
}

type Members<'a> = Vec<&'a Map<String, Value>>;

/// `assertRunCommon`: the run's members and when its lease expires.
fn common<'a>(
    run: &'a Map<String, Value>,
    snapshot: bool,
    times: &mut Times,
) -> Option<(Members<'a>, Option<i64>)> {
    let field = |key: &str| run.get(key);
    for key in ["runId", "connectionId", "reservationId"] {
        bounded(field(key)?, 512)?;
    }
    int(field("sequence")?, 1, MAX_SAFE)?;
    check(field("providerKey")?.as_str() == Some("tcgplayer"))?;
    let claimant = field("claimant")?.as_object()?;
    closed(claimant, &["claimantKind", "claimantId"])?;
    bounded(claimant.get("claimantId")?, 512)?;
    let lease = times.instant(field("leaseExpiresAt")?)?;
    times.instant(field("createdAt")?)?;
    times.instant(field("updatedAt")?)?;
    let policy = field("manualClaimLeasePolicySnapshot")?;
    match claimant.get("claimantKind")?.as_str()? {
        "manual" => lease_policy(policy.as_object()?, times)?,
        "connector" => check(policy.is_null())?,
        _ => return None,
    }
    let completeness = field("membershipCompleteness")?.as_object()?;
    closed(completeness, &["kind", "total"])?;
    check(completeness.get("kind")?.as_str() == Some("complete"))?;
    let total = int(completeness.get("total")?, 1, 1_000_000)?;
    let stored = field("members")?.as_array()?;
    check(i64::try_from(stored.len()).ok()? == total)?;
    let mut operations = BTreeSet::new();
    let mut members = Vec::with_capacity(stored.len());
    for (value, ordinal) in stored.iter().zip(0..) {
        let fields = value.as_object()?;
        member(fields, ordinal, snapshot)?;
        check(
            operations.insert(fields.get("operationId")?.as_str()?)
                && fields.get("reservationId") == field("reservationId"),
        )?;
        members.push(fields);
    }
    Some((members, lease))
}

/// `assertManualClaimLeasePolicySnapshot`, with its digest over the tuple in
/// the incumbent's field order.
fn lease_policy(policy: &Map<String, Value>, times: &mut Times) -> Option<()> {
    closed(
        policy,
        &[
            "policyKey",
            "value",
            "source",
            "documentId",
            "effectiveFrom",
            "effectiveUntil",
            "resolvedAt",
            "digest",
        ],
    )?;
    let field = |key: &str| policy.get(key);
    check(field("policyKey")?.as_str() == Some("channels.tcgplayer-manual-claim-lease"))?;
    let value = field("value")?.as_object()?;
    closed(value, &["leaseMs"])?;
    int(value.get("leaseMs")?, 60_000, 7_200_000)?;
    let resolved = times.instant(field("resolvedAt")?)?;
    let until = match field("effectiveUntil")? {
        Value::Null => None,
        until => times.instant(until)?,
    };
    match field("source")?.as_str()? {
        "policy" => {
            check(
                field("documentId")?
                    .as_str()
                    .is_some_and(|id| !id.is_empty()),
            )?;
            let from = times.instant(field("effectiveFrom")?)?;
            if let Some(resolved) = resolved {
                check(from.is_none_or(|from| resolved >= from))?;
                check(until.is_none_or(|until| resolved < until))?;
            }
        }
        "fallback" => check(
            ["documentId", "effectiveFrom", "effectiveUntil"]
                .iter()
                .all(|key| null(policy, key)),
        )?,
        _ => return None,
    }
    let member = |key: &str| Some(format!("\"{key}\":{}", js::stringify(field(key)?)));
    let canonical = [
        "policyKey",
        "value",
        "source",
        "documentId",
        "effectiveFrom",
        "effectiveUntil",
        "resolvedAt",
    ]
    .into_iter()
    .map(member)
    .collect::<Option<Vec<_>>>()?
    .join(",");
    check(field("digest")?.as_str() == Some(&sha256(&format!("{{{canonical}}}"))))
}

fn kind_of(member: &Map<String, Value>) -> &str {
    member
        .get("memberKind")
        .and_then(Value::as_str)
        .unwrap_or_default()
}

/// `assertChannelSyncRunMember`. As there, a refused member's listing, basis
/// and target fields and every member's condition are not checked: PostgreSQL
/// reads whatever they hold.
fn member(fields: &Map<String, Value>, ordinal: i64, snapshot: bool) -> Option<()> {
    let field = |key: &str| fields.get(key);
    let kind = kind_of(fields);
    let satisfied = kind == "already-satisfied";
    check(satisfied || matches!(kind, "composed" | "refused"))?;
    check(
        fields.len() == MEMBER_COLUMNS.len() + usize::from(satisfied)
            && MEMBER_COLUMNS
                .iter()
                .all(|(key, _)| fields.contains_key(*key)),
    )?;
    for key in [
        "operationId",
        "attemptId",
        "reservationId",
        "channelListingId",
        "listingId",
    ] {
        bounded(field(key)?, 512)?;
    }
    int(field("claimGeneration")?, 1, MAX_SAFE)?;
    int(field("desiredStateSequence")?, 0, MAX_SAFE)?;
    int(field("listingRevision")?, 0, MAX_SAFE)?;
    check(int(field("ordinal")?, 0, 999_999) == Some(ordinal))?;
    check(field("payloadDigest")?.as_str().is_some_and(hex64))?;
    let unmapped = null(fields, "mappingDimension") && null(fields, "mappingSourceKey");
    if kind == "refused" {
        return check(
            field("refusalReason")?
                .as_str()
                .is_some_and(|reason| REFUSAL_REASONS.contains(&reason))
                && null(fields, "csvRow")
                && (unmapped
                    || (dimension(field("mappingDimension")?)
                        && !null(fields, "mappingSourceKey"))),
        );
    }
    bounded(field("externalKey")?, 512)?;
    if snapshot {
        bounded(field("basisSnapshotId")?, 512)?;
        int(field("basisSnapshotGeneration")?, 1, MAX_SAFE)?;
    } else {
        check(null(fields, "basisSnapshotId") && null(fields, "basisSnapshotGeneration"))?;
    }
    let amount = |key: &str| int(field(key)?, 0, MAX_SAFE);
    let kept_quantity = amount("basisTotalQuantity")? == amount("targetQuantity")?;
    let kept_price = amount("basisPriceAmountMinor")? == amount("targetPriceAmountMinor")?;
    check(null(fields, "refusalReason") && unmapped)?;
    check(if satisfied {
        null(fields, "csvRow")
            && field("providerAction")?.as_str() == Some("not-attempted-already-satisfied")
            && kept_quantity
            && kept_price
    } else {
        field("csvRow")?.as_object()?.values().all(Value::is_string)
    })
}

/// `["category","condition","attribute"].includes(String(value))`: JavaScript
/// renders an array of one element as that element.
fn dimension(value: &Value) -> bool {
    match value {
        Value::String(text) => matches!(text.as_str(), "category" | "condition" | "attribute"),
        Value::Array(items) => matches!(items.as_slice(), [item] if dimension(item)),
        _ => false,
    }
}

/// `assertConnectorReadbackHeader`: 1 to 64 distinct columns of 1 to 256
/// UTF-16 units, the two the upload writes, and every composed row holding
/// exactly them.
fn connector_header(header: &[Value], members: &[&Map<String, Value>]) -> Option<()> {
    check(header.len() <= 64)?;
    let mut columns = BTreeSet::new();
    for column in header {
        check(columns.insert(bounded(column, 256)?))?;
    }
    check(columns.contains("Add to Quantity") && columns.contains("TCG Marketplace Price"))?;
    check(
        members
            .iter()
            .filter(|member| kind_of(member) == "composed")
            .all(|member| {
                member["csvRow"].as_object().is_some_and(|row| {
                    row.len() == columns.len()
                        && row.keys().all(|key| columns.contains(key.as_str()))
                })
            }),
    )
}

/// The recordset `insertMembers` sends.
fn member_rows(members: &[&Map<String, Value>]) -> Value {
    members
        .iter()
        .map(|member| {
            let mut row: Map<String, Value> = MEMBER_COLUMNS
                .iter()
                .map(|(key, column)| ((*column).to_owned(), member[*key].clone()))
                .collect();
            let action = member.get("providerAction").cloned().unwrap_or(Value::Null);
            row.insert("provider_action".to_owned(), action);
            Value::Object(row)
        })
        .collect()
}

/// `digestChannelSyncRunMembers`.
pub fn member_digest(members: &Value) -> String {
    let mut out = String::new();
    canonical(members, &mut out);
    sha256(&out)
}

/// `member_digest` of members given one at a time, in the order of their
/// ordinals, so that a run need not be held whole.
#[derive(Default)]
pub struct MemberDigest {
    given: Sha256,
    members: usize,
}

impl MemberDigest {
    pub fn push(&mut self, member: &Value) {
        let mut out = String::from(if self.members == 0 { "[" } else { "," });
        canonical(member, &mut out);
        self.given.update(out);
        self.members += 1;
    }

    /// How many members there were, and their digest.
    pub fn finish(mut self) -> (usize, String) {
        self.given
            .update(if self.members == 0 { "[]" } else { "]" });
        (self.members, hex(self.given.finalize().as_slice()))
    }
}

/// `JSON.stringify(canonicalize(value))`. The incumbent adds keys in code point
/// order, which is UTF-8 byte order. JavaScript then lists array-index keys
/// first, in ascending order, whatever order they were added.
fn canonical(value: &Value, out: &mut String) {
    match value {
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                canonical(item, out);
            }
            out.push(']');
        }
        Value::Object(fields) => {
            let mut entries: Vec<_> = fields.iter().collect();
            entries.sort_by_key(|&(key, _)| {
                let index = array_index(key);
                (index.is_none(), index, key)
            });
            out.push('{');
            for (i, (key, item)) in entries.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&js::stringify(&Value::String(key.clone())));
                out.push(':');
                canonical(item, out);
            }
            out.push('}');
        }
        scalar => out.push_str(&js::stringify(scalar)),
    }
}

/// A canonical array index: 0 to 2^32 - 2, without a sign or leading zero.
fn array_index(key: &str) -> Option<u32> {
    key.parse::<u32>()
        .ok()
        .filter(|index| *index != u32::MAX && index.to_string() == key)
}

/// What a recorded transition claims happened, as `transitionTrigger` reads
/// it. Every pair it accepts decides its own `toState` in the lifecycle, so
/// `decideChannelSyncRunTransition` refuses nothing more.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Trigger {
    /// A claim, release, cancellation, newer basis, supersession or lapsed lease.
    Plain,
    Upload,
    Verify,
    VerifyStaged,
    VerifyLive,
}

fn trigger(from: &str, to: &str) -> Option<Trigger> {
    Some(match (from, to) {
        ("composed", "claimed" | "stale-basis" | "superseded" | "abandoned")
        | ("claimed", "validation-rejected" | "stale-basis" | "abandoned") => Trigger::Plain,
        ("claimed", "awaiting-verification") => Trigger::Upload,
        ("awaiting-verification", "applied" | "application-unknown") => Trigger::Verify,
        ("awaiting-verification", "staged-applied") => Trigger::VerifyStaged,
        ("awaiting-live-verification", "applied" | "application-unknown") => Trigger::VerifyLive,
        _ => return None,
    })
}

/// The transitioned event's codec, then `projectChannelSyncRunTransitioned`.
fn transition(data: &Map<String, Value>, row: &Fact, times: &mut Times) -> Option<Plan> {
    let mut keys = vec![
        "runId",
        "reservationId",
        "expectedRevision",
        "fromState",
        "toState",
        "verificationSnapshotId",
        "verificationSnapshotGeneration",
        "uploadAttemptedAt",
        "uploadFileName",
        "importSummary",
    ];
    // Transitions recorded before connector-readback runs existed carry no
    // Staged key, and only an admitted move's settlement carries a Live one.
    for key in ["stagedReadback", "liveReadback"] {
        if data.contains_key(key) {
            keys.push(key);
        }
    }
    closed(data, &keys)?;
    let field = |key: &str| data.get(key);
    let run = bounded(field("runId")?, 512)?;
    let reservation = bounded(field("reservationId")?, 512)?;
    let revision = int(field("expectedRevision")?, 0, MAX_SAFE)?;
    let (from, to) = (field("fromState")?.as_str()?, field("toState")?.as_str()?);
    let trigger = trigger(from, to)?;
    let applied = to == "applied";

    let snapshot = match field("verificationSnapshotId")? {
        Value::Null => None,
        value => Some(bounded(value, 512)?),
    };
    let generation = match field("verificationSnapshotGeneration")? {
        Value::Null => None,
        value => Some(int(value, 1, MAX_SAFE)?),
    };
    check(snapshot.is_none() == generation.is_none())?;
    let uploaded = field("uploadAttemptedAt")?;
    if !uploaded.is_null() {
        times.instant(uploaded)?;
    }
    let file = match field("uploadFileName")? {
        Value::Null => None,
        value => Some(bounded(value, 256)?),
    };
    check(uploaded.is_null() == file.is_none())?;
    let summary = field("importSummary")?;
    if !summary.is_null() {
        import_summary(summary.as_object()?, times)?;
    }

    let staged = field("stagedReadback").unwrap_or(&Value::Null);
    if staged.is_null() {
        check(trigger != Trigger::VerifyStaged)?;
    } else {
        // A diverged basis never settles a run.
        let proven = match staged_verdict(staged)? {
            "applied" => true,
            "outcome-unknown" => false,
            _ => return None,
        };
        check(match trigger {
            Trigger::Verify => proven || !applied,
            Trigger::VerifyStaged => proven,
            _ => false,
        })?;
        check(snapshot.is_none() && uploaded.is_null())?;
    }
    let live = field("liveReadback");
    match live {
        Some(verdict) => check(
            live_verdict(verdict)? == applied && trigger == Trigger::VerifyLive && staged.is_null(),
        )?,
        None => check(trigger != Trigger::VerifyLive || !applied)?,
    }
    check(match trigger {
        Trigger::Upload => !uploaded.is_null() && snapshot.is_none() && summary.is_null(),
        Trigger::Verify => snapshot.is_none() || (!summary.is_null() && uploaded.is_null()),
        _ => snapshot.is_none() && uploaded.is_null() && summary.is_null(),
    })?;

    Some(Plan::Change {
        update: Statement {
            sql: TRANSITION_SQL,
            values: vec![
                text(run),
                text(reservation),
                Some(revision.to_string()),
                text(from),
                text(to),
                text(&row.recorded_at),
                uploaded.as_str().map(str::to_owned),
                snapshot.map(str::to_owned),
                generation.map(|n| n.to_string()),
                file.map(str::to_owned),
                json(summary),
                Some(row.version.to_string()),
                json(staged),
                live.map(js::stringify),
            ],
        },
        run: run.to_owned(),
    })
}

/// `assertTcgplayerImportSummary`.
fn import_summary(summary: &Map<String, Value>, times: &mut Times) -> Option<()> {
    closed(
        summary,
        &[
            "fileName",
            "dateImportedText",
            "numberOfProducts",
            "recordedAt",
        ],
    )?;
    bounded(summary.get("fileName")?, 256)?;
    bounded(summary.get("dateImportedText")?, 256)?;
    int(summary.get("numberOfProducts")?, 0, 1_000_000)?;
    times.instant(summary.get("recordedAt")?).map(drop)
}

/// The move-admitted event's codec, then `projectChannelSyncRunMoveAdmitted`.
fn admit_move(data: &Map<String, Value>, row: &Fact, times: &mut Times) -> Option<Plan> {
    closed(
        data,
        &[
            "runId",
            "reservationId",
            "expectedRevision",
            "stagedReadback",
            "moveAttemptedAt",
        ],
    )?;
    let field = |key: &str| data.get(key);
    let run = bounded(field("runId")?, 512)?;
    let reservation = bounded(field("reservationId")?, 512)?;
    let revision = int(field("expectedRevision")?, 0, MAX_SAFE)?;
    let moved = field("moveAttemptedAt")?;
    times.instant(moved)?;
    let staged = field("stagedReadback")?;
    check(staged_verdict(staged)? == "applied")?;
    Some(Plan::Change {
        update: Statement {
            sql: MOVE_SQL,
            values: vec![
                text(run),
                text(reservation),
                Some(revision.to_string()),
                text(&row.recorded_at),
                Some(js::stringify(staged)),
                moved.as_str().map(str::to_owned),
                Some(row.version.to_string()),
            ],
        },
        run: run.to_owned(),
    })
}

/// `isTcgplayerStagedImportReadbackVerdict`: a well-formed verdict's kind.
pub fn staged_verdict(verdict: &Value) -> Option<&str> {
    let verdict = verdict.as_object()?;
    let kind = verdict_kind(verdict, &STAGED_REASONS, &["applied", "basis-diverged"])?;
    let counts = verdict.get("counts")?.as_object()?;
    closed(counts, &["preRows", "postRows", "members"])?;
    int(counts.get("preRows")?, 0, 100_000)?;
    int(counts.get("postRows")?, 0, 100_000)?;
    int(counts.get("members")?, 0, 500)?;
    Some(kind)
}

/// `isTcgplayerLiveMoveReadbackVerdict`: whether a well-formed verdict is applied.
pub fn live_verdict(verdict: &Value) -> Option<bool> {
    let verdict = verdict.as_object()?;
    let kind = verdict_kind(verdict, &LIVE_REASONS, &["applied"])?;
    let counts = verdict.get("counts")?.as_object()?;
    closed(counts, &["postRows", "members", "soldUnits"])?;
    int(counts.get("postRows")?, 0, 200_000)?;
    int(counts.get("members")?, 1, 500)?;
    int(counts.get("soldUnits")?, 0, 500_000_000)?;
    Some(kind == "applied")
}

/// A closed verdict's kind: unknown with one of its reasons, or a settled one.
fn verdict_kind<'a>(
    verdict: &'a Map<String, Value>,
    reasons: &[&str],
    settled: &[&str],
) -> Option<&'a str> {
    let kind = verdict.get("kind")?.as_str()?;
    if kind == "outcome-unknown" {
        closed(verdict, &["kind", "reason", "counts"])?;
        check(reasons.contains(&verdict.get("reason")?.as_str()?))?;
    } else {
        closed(verdict, &["kind", "counts"])?;
        check(settled.contains(&kind))?;
    }
    Some(kind)
}
