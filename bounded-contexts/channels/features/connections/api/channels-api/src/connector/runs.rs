//! One upload of what an extension took: it says what it is about to write before it writes anything, and asks once
//! before it puts that on sale. `connector-readback-run.ts` of `tcgplayer-csv` over the `bindConnectorReadbackRun` and
//! `admitConnectorReadbackMove` of its `api/runtime.ts`, and `held-raises.ts` of `outbound-sync`.
//!
//! What is wanted of each listing is read here. Of what the extension says only how TCGplayer shows it counts.

use super::{
    Refusal, basis,
    policy::SELLER,
    report::{Done, Stop, exactly, invalid, stale},
    skus::{is_digest, whole},
};
use crate::{
    Row, column, count,
    holds::Held,
    manual::{
        bind::Said,
        compose::SEQUENCE,
        run::Run,
        snapshot::LOCK,
        step::{self, stream},
    },
    millis, read_on, text,
};
use chase_sets_api_mounts::{Failed, rows};
use chase_sets_channels_desired_state_runner::awaiting::{external, parse};
use chase_sets_channels_observation_retry_runner::observation::sha256;
use chase_sets_channels_outbound_operations_runner::bound::RECHECK;
use chase_sets_channels_sync_run_runner::{CONNECTOR_BOUND, MOVE_ADMITTED, staged_verdict};
use chase_sets_event_store::{Append, Context, Expected, NewEvent, Session, append, now};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};

/// `readConnectorPairingContext`: who paired the extension, and whose the connection is.
pub const MAKER: &str = "SELECT pairing.user_id,opening.tenant_id,opening.for_account_id
       FROM channel_connector_pairings AS pairing
       JOIN LATERAL (
         SELECT event.tenant_id,event.for_account_id FROM event_store_events AS event
          WHERE event.stream_id='channels.connection-' || pairing.connection_id
          ORDER BY event.stream_version LIMIT 1
       ) AS opening ON true
      WHERE pairing.pairing_id=$1 AND pairing.connection_id=$2 AND pairing.state='paired'
        AND opening.for_account_id=pairing.account_id";
pub const BEGUN: &str = "SELECT 1 FROM channel_sync_runs WHERE reservation_id=$1";
/// The changes that were taken while a higher quantity had to wait.
pub const WAITED: &str = "SELECT operation_id FROM channel_outbound_operations
         WHERE reservation_id=$1 AND operation_id=ANY($2::text[]) AND no_raise_claim_generation=claim_generation";
/// Keeps what TCGplayer showed of each listing, for the next claim to go by.
pub const SHOWN: &str = "UPDATE channel_outbound_operations o SET last_rejection_code=$5,shown_quantity=seen.quantity,
       shown_price_amount_minor=seen.price,shown_at=$6
     FROM jsonb_to_recordset($4::jsonb) AS seen(operation_id text,attempt_id text,quantity integer,price bigint)
     WHERE o.operation_id=seen.operation_id AND o.attempt_id=seen.attempt_id AND o.reservation_id=$1
       AND o.connection_id=$2 AND o.claimant_kind='connector' AND o.claim_owner_id=$3 AND o.status='in-flight'";
pub const RAISED: &str = "SELECT r.external_key,r.condition_text FROM channel_sync_run_rows r JOIN channel_sync_runs s ON s.run_id=r.run_id
       WHERE s.reservation_id=$1 AND s.connection_id=$2 AND r.member_kind='composed'
         AND r.target_quantity>r.basis_total_quantity";
pub const OUTSTANDING: &str = "SELECT 1 FROM channel_sync_runs WHERE connection_id=$1 AND state IN ('composed','claimed','awaiting-verification','awaiting-live-verification') LIMIT 1";
/// Holds the listings before the changes of them are read, so what is wanted of them is not changed meanwhile.
pub const LINKS: &str = "SELECT 1
       FROM channels_channel_listing_links l
      WHERE (l.connection_id,l.channel_listing_id,l.listing_id) IN (
              SELECT o.connection_id,o.channel_listing_id,o.listing_id
                FROM channel_outbound_operations o
               WHERE o.reservation_id=$1)
      ORDER BY l.connection_id,l.channel_listing_id,l.listing_id
      FOR SHARE OF l";
/// The changes of a reservation, each with the listing at TCGplayer where it is still the one that is wanted.
pub const TAKEN: &str = "SELECT o.operation_id,o.attempt_id,o.claim_generation,o.source_desired_state_sequence,
            CASE WHEN o.sent_claim_generation=o.claim_generation THEN o.sent_payload_digest ELSE o.payload_digest END AS payload_digest,
            CASE WHEN o.sent_claim_generation=o.claim_generation THEN o.sent_payload ELSE o.payload END AS payload,
            o.channel_listing_id,o.listing_id,o.listing_revision,o.claimed_until,
            (o.connection_id=$2 AND o.claimant_kind='connector' AND o.claim_owner_id=$3 AND o.status='in-flight'
              AND o.claimed_until > $4) AS held,
            l.external_listing_id
       FROM channel_outbound_operations o
       LEFT JOIN channels_channel_listing_links l
         ON l.connection_id=o.connection_id AND l.channel_listing_id=o.channel_listing_id
        AND l.listing_id=o.listing_id AND l.last_desired_state_sequence=o.source_desired_state_sequence
        AND l.last_desired_listing_revision=o.listing_revision AND l.last_desired_intent=o.operation_kind
        AND l.last_desired_state_hash=o.source_desired_state_hash AND l.publish_state <> 'blocked'
      WHERE o.reservation_id=$1
      ORDER BY o.operation_id
      FOR UPDATE OF o";

/// `connectorReadbackRunMaxMembers`
pub const MOST: usize = 500;
const COLUMNS: usize = 64;
/// The most units and the longest cell an upload has.
pub const UNITS: i64 = 1_000_000;
const CELL: usize = 1024;
/// The two columns of a row that are written here. The others are as TCGplayer exported them.
const ADDS: &str = "Add to Quantity";
const PRICE: &str = "TCG Marketplace Price";
/// `memberKeys`
pub const MEMBER: [&str; 12] = [
    "operationId",
    "attemptId",
    "claimGeneration",
    "desiredStateSequence",
    "payloadDigest",
    "externalListingId",
    "targetQuantity",
    "targetPriceAmountMinor",
    "externalKey",
    "basisTotalQuantity",
    "basisPriceAmountMinor",
    "csvRow",
];

/// Whose work it is.
#[derive(Clone, Copy)]
pub struct By<'a> {
    pub connection: &'a str,
    pub pairing: &'a str,
}

/// What is about to be written, and who is signed in to TCGplayer there.
#[derive(Debug, PartialEq)]
pub struct Begin {
    pub reservation: String,
    pub seller: String,
    pub run: Value,
}

/// What was written is to be put on sale, after it was found as it should be.
#[derive(Debug, PartialEq)]
pub struct Move {
    pub reservation: String,
    pub run: String,
    pub staged: Value,
}

/// One listing of an upload, as the extension tells it.
struct Member<'a> {
    operation: &'a str,
    attempt: &'a str,
    generation: i64,
    sequence: i64,
    digest: &'a str,
    external: &'a str,
    key: &'a str,
    /// How many at what price: as it is wanted, and as TCGplayer shows it.
    wanted: (i64, i64),
    shown: (i64, i64),
    /// Its line of the file, where it needs one.
    row: Option<&'a Map<String, Value>>,
}

impl<'a> Member<'a> {
    fn of(value: &'a Value) -> Option<Self> {
        let fields = exactly(value, &MEMBER)?;
        let named = |name: &str| {
            let text = fields[name].as_str()?;
            (1..=512).contains(&js::length(text)).then_some(text)
        };
        let number = |name: &str, least: i64| whole(&fields[name]).filter(|it| *it >= least);
        let units = |name: &str| number(name, 0).filter(|units| *units <= UNITS);
        let price = |name: &str| number(name, 0);
        let row = match &fields["csvRow"] {
            Value::Null => None,
            row => Some(row.as_object().filter(|row| is_line(row))?),
        };
        Some(Self {
            operation: named("operationId")?,
            attempt: named("attemptId")?,
            generation: number("claimGeneration", 1)?,
            sequence: number("desiredStateSequence", 0)?,
            digest: fields["payloadDigest"]
                .as_str()
                .filter(|it| is_digest(it))?,
            external: named("externalListingId")?,
            key: named("externalKey")?,
            wanted: (units("targetQuantity")?, price("targetPriceAmountMinor")?),
            shown: (
                units("basisTotalQuantity")?,
                price("basisPriceAmountMinor")?,
            ),
            row,
        })
    }
}

fn is_line(row: &Map<String, Value>) -> bool {
    let is_odd = |c: char| matches!(c, '\0'..='\x08' | '\x0b' | '\x0c' | '\x0e'..='\x1f');
    let is_cell = |cell: &str| js::length(cell) <= CELL && !cell.contains(is_odd);
    row.len() <= COLUMNS
        && row.iter().all(|(column, cell)| {
            (1..=512).contains(&js::length(column)) && cell.as_str().is_some_and(is_cell)
        })
}

/// `ConnectorReadbackRunBinding`
struct Upload<'a> {
    digest: &'a str,
    header: &'a Value,
    said: &'a Value,
    members: Vec<Member<'a>>,
}

impl<'a> Upload<'a> {
    /// `decodeConnectorReadbackRunBinding`
    fn of(value: &'a Value) -> Option<Self> {
        let fields = exactly(value, &["batchDigest", "csvHeader", "members"])?;
        let digest = fields["batchDigest"].as_str();
        let header = &fields["csvHeader"];
        let is_header = header.as_array()?.iter().all(Value::is_string);
        let said = &fields["members"];
        let members = said.as_array();
        let members = members.filter(|members| (1..=MOST).contains(&members.len()))?;
        let members = members.iter().map(Member::of).collect::<Option<_>>()?;
        let digest = digest.filter(|digest| is_digest(digest))?;
        is_header.then_some(Self {
            digest,
            header,
            said,
            members,
        })
    }

    /// `connectorReadbackRunDigest`: what its digest has to be.
    fn digest(&self, by: By<'_>, reservation: &str) -> String {
        let rows = self.members.iter().filter_map(|member| member.row);
        sha256(&js::identity(&json!({
            "connectionId": by.connection,
            "reservationId": reservation,
            "pairingId": by.pairing,
            "members": self.said,
            "composedRows": rows.collect::<Vec<_>>(),
        })))
    }

    fn id(&self) -> String {
        format!("tcgplayer-staged-{}", self.digest)
    }
}

/// A change that was taken, as it is stored.
struct Taken {
    operation: String,
    attempt: String,
    generation: i64,
    sequence: i64,
    digest: String,
    listing: String,
    of: String,
    revision: i64,
    payload: Value,
    external: Option<String>,
    until: String,
}

impl Taken {
    fn read(row: &Row) -> Result<Self, Failed> {
        let word = |name| text(row, name).map(str::to_owned);
        let external = column(row, "external_listing_id")?.as_str();
        Ok(Self {
            operation: word("operation_id")?,
            attempt: word("attempt_id")?,
            generation: count(row, "claim_generation")?,
            sequence: count(row, "source_desired_state_sequence")?,
            digest: word("payload_digest")?,
            listing: word("channel_listing_id")?,
            of: word("listing_id")?,
            revision: count(row, "listing_revision")?,
            payload: column(row, "payload")?.clone(),
            external: external.map(str::to_owned),
            until: word("claimed_until")?,
        })
    }

    /// `targetOf`: how many are wanted, and at what price.
    fn wanted(&self) -> Result<(i64, i64), Unfit> {
        let listing = match self.payload["kind"].as_str() {
            Some("draft") => &self.payload["draft"],
            Some("delist") => &self.payload["delist"],
            _ => return Err(Unfit::Wrong),
        };
        let listing = listing.as_object().ok_or(Unfit::Wrong)?;
        let of = |name: &str| listing.get(name).unwrap_or(&Value::Null);
        let is_it = of("channelListingId") == &self.listing
            && whole(of("listingRevision")) == Some(self.revision);
        if !is_it {
            return Err(Unfit::Stale);
        }
        let price = listing.get("price").unwrap_or(of("lastPublishedPrice"));
        let amount = whole(&price["amountMinor"]).filter(|amount| *amount >= 0);
        let amount = amount.filter(|_| price["currency"] == "USD");
        let quantity = listing.get("quantity").map_or(Some(0), whole);
        let quantity = quantity.filter(|quantity| (0..=UNITS).contains(quantity));
        quantity.zip(amount).ok_or(Unfit::Wrong)
    }
}

/// Why an upload is not begun.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Unfit {
    /// It is not about what was taken, or no longer.
    Stale,
    Wrong,
}

impl From<Unfit> for Stop {
    fn from(unfit: Unfit) -> Self {
        match unfit {
            Unfit::Stale => stale(),
            Unfit::Wrong => invalid(),
        }
    }
}

/// How a price is written in a file (`formatTcgplayerMinorUnits`).
fn priced(amount: i64) -> String {
    format!("{}.{:02}", amount / 100, amount % 100)
}

/// `/^(?:0|-?[1-9]\d{0,6})$/`
fn adds(text: &str) -> Option<i64> {
    let digits = text.strip_prefix('-').unwrap_or(text);
    let is_plain = text == "0"
        || ((1..=7).contains(&digits.len())
            && !digits.starts_with('0')
            && digits.bytes().all(|byte| byte.is_ascii_digit()));
    text.parse().ok().filter(|_| is_plain)
}

/// What of an upload is stored of each listing (`bindConnectorReadbackRun` of the domain). Everything but how
/// TCGplayer shows it is as it was taken.
fn members(
    reservation: &str,
    upload: &Upload<'_>,
    taken: &[Taken],
    left: &HashMap<String, Vec<Value>>,
) -> Result<Vec<Value>, Unfit> {
    let by_id = by_id(taken);
    let mut members = Vec::with_capacity(taken.len());
    for (ordinal, member) in upload.members.iter().enumerate() {
        let taken = by_id.get(member.operation).filter(|taken| {
            taken.attempt == member.attempt
                && taken.generation == member.generation
                && taken.sequence == member.sequence
                && taken.digest == member.digest
                && taken.external.as_deref() == Some(member.external)
        });
        let taken = taken.ok_or(Unfit::Stale)?;
        let named = parse(member.external).filter(|(key, _)| *key == member.key);
        let (_, condition) = named.ok_or(Unfit::Wrong)?;
        if taken.wanted()? != member.wanted {
            return Err(Unfit::Stale);
        }
        let ((wanted, price), (shown, shown_price)) = (member.wanted, member.shown);
        let mut stored = json!({
            "operationId": taken.operation,
            "attemptId": taken.attempt,
            "claimGeneration": taken.generation,
            "reservationId": reservation,
            "channelListingId": taken.listing,
            "listingId": taken.of,
            "desiredStateSequence": taken.sequence,
            "listingRevision": taken.revision,
            "payloadDigest": taken.digest,
            "ordinal": ordinal,
            "externalKey": member.key,
            "conditionText": condition,
            "basisSnapshotId": null,
            "basisSnapshotGeneration": null,
            "basisTotalQuantity": shown,
            "basisPriceAmountMinor": shown_price,
            "targetQuantity": wanted,
            "targetPriceAmountMinor": price,
            "refusalReason": null,
            "mappingDimension": null,
            "mappingSourceKey": null,
        });
        let Some(row) = member.row else {
            if member.wanted != member.shown {
                return Err(Unfit::Wrong);
            }
            stored["memberKind"] = "already-satisfied".into();
            stored["csvRow"] = Value::Null;
            stored["providerAction"] = "not-attempted-already-satisfied".into();
            members.push(stored);
            continue;
        };
        let cell = |name: &str| row.get(name).and_then(Value::as_str).unwrap_or_default();
        // It may add less than is missing only by what an upload of ours left waiting there.
        let waiting = wanted - shown - adds(cell(ADDS)).ok_or(Unfit::Wrong)?;
        let one = json!({ "addToQuantity": waiting, "priceAmountMinor": shown_price });
        let is_ours = |left: &Vec<Value>| left.contains(&one);
        let fits = (waiting == 0 || left.get(&taken.listing).is_some_and(is_ours))
            && cell(PRICE) == priced(price)
            && cell("Condition") == condition.unwrap_or_default();
        if !fits {
            return Err(Unfit::Wrong);
        }
        stored["memberKind"] = "composed".into();
        stored["csvRow"] = Value::Object(row.clone());
        members.push(stored);
    }
    Ok(members)
}

fn by_id(taken: &[Taken]) -> HashMap<&str, &Taken> {
    let taken = taken.iter();
    taken
        .map(|taken| (taken.operation.as_str(), taken))
        .collect()
}

/// Whether the file has one column for each name, and each line has just those (`assertConnectorReadbackHeader`).
fn is_header(upload: &Upload<'_>) -> bool {
    let names = upload.header.as_array().into_iter().flatten();
    let names: Vec<&str> = names.filter_map(Value::as_str).collect();
    let unique: HashSet<&str> = names.iter().copied().collect();
    let mut lines = upload.members.iter().filter_map(|member| member.row);
    (1..=COLUMNS).contains(&names.len())
        && unique.len() == names.len()
        && names
            .iter()
            .all(|name| (1..=256).contains(&js::length(name)))
        && [ADDS, PRICE].iter().all(|name| unique.contains(name))
        && lines.all(|line| {
            line.len() == names.len() && line.keys().all(|name| unique.contains(name.as_str()))
        })
}

async fn maker(db: &mut Session, by: By<'_>) -> Result<Context, Refusal> {
    let of = [by.pairing, by.connection].map(Said::from);
    let found = read_on(db, MAKER, &Said::all(&of)).await?;
    let [row] = &found[..] else {
        return Err(Refusal::InvalidCredential);
    };
    let word = |name| text(row, name).map(str::to_owned);
    let user = word("user_id")?;
    if !user.starts_with("usr_") {
        return Err(rows::unread().into());
    }
    Ok(Context {
        tenant_id: word("tenant_id")?,
        performed_by_user_id: user,
        for_account_id: word("for_account_id")?,
        trace: None,
    })
}

/// Nobody else begins or moves an upload of the connection until the transaction ends.
async fn lock(db: &mut Session, by: By<'_>) -> Result<(), Stop> {
    let lock = format!("tcgplayer-run:{}", by.connection);
    let of = [Said::from(lock.as_str())];
    db.query(LOCK, &Said::all(&of)).await?;
    Ok(())
}

/// `lockConnectorReadbackRunOperations`. It is refused unless the extension has all of it still.
async fn taken(
    db: &mut Session,
    reservation: &str,
    by: By<'_>,
    at: &str,
) -> Result<Vec<Taken>, Stop> {
    let of = [reservation, by.connection, by.pairing, at].map(Said::from);
    db.query(LINKS, &Said::all(&of[..1])).await?;
    let found = read_on(db, TAKEN, &Said::all(&of)).await?;
    let is_held = |row: &Row| row.get("held") == Some(&Value::Bool(true));
    if found.is_empty() || !found.iter().all(is_held) {
        return Err(stale());
    }
    Ok(found.iter().map(Taken::read).collect::<Result<_, _>>()?)
}

/// `refuseHeldRaises`: whether a quantity would go up that may not, by what TCGplayer shows. That is kept then.
async fn is_held_back(
    db: &mut Session,
    by: By<'_>,
    reservation: &str,
    members: &[Member<'_>],
) -> Result<bool, Failed> {
    let raised = || members.iter().filter(|it| it.wanted.0 > it.shown.0);
    if raised().next().is_none() {
        return Ok(false);
    }
    // One that was begun was let through then.
    let of = [Said::from(reservation)];
    if !db.query(BEGUN, &Said::all(&of)).await?.is_empty() {
        return Ok(false);
    }
    let hold = Held::of(db, by.connection).await?;
    let ids = Said::list(raised().map(|member| member.operation).collect());
    let of = [reservation, &ids].map(Said::from);
    let waited = read_on(db, WAITED, &Said::all(&of)).await?;
    let waited = waited.iter().map(|row| text(row, "operation_id"));
    let waited: HashSet<&str> = waited.collect::<Result<_, _>>()?;
    let is_held = |member: &Member<'_>| {
        let hold = hold.as_ref();
        waited.contains(member.operation) || hold.is_some_and(|hold| hold.is_of(member.external))
    };
    if !raised().any(is_held) {
        return Ok(false);
    }
    let shown = members.iter().map(|member| {
        json!({
            "operation_id": member.operation,
            "attempt_id": member.attempt,
            "quantity": member.shown.0,
            "price": member.shown.1,
        })
    });
    let (shown, at) = (js::stringify(&shown.collect()), now());
    let (connection, pairing) = (by.connection, by.pairing);
    let of = [reservation, connection, pairing, &shown, RECHECK, &at].map(Said::from);
    Ok(db.execute(SHOWN, &Said::all(&of)).await? > 0)
}

/// Makes the run of an upload before any of it is written. Whether a higher quantity has to wait is found first, and
/// what was seen of it stays although nothing is begun then.
pub async fn begin(db: &mut Session, by: By<'_>, said: &Begin) -> Result<Done, Stop> {
    let of = [Said::from(by.connection)];
    let seller = read_on(db, SELLER, &Said::all(&of)).await?;
    let seller = seller.first().map(|row| text(row, "seller_digest"));
    if seller.transpose()? != Some(&said.seller) {
        return Err(invalid());
    }
    let context = maker(db, by).await?;
    let reservation = said.reservation.as_str();
    let upload = Upload::of(&said.run).ok_or_else(invalid)?;
    if is_held_back(db, by, reservation, &upload.members).await? {
        return Ok(Done::invalid());
    }
    let at = now();
    lock(db, by).await?;
    let (id, digest) = (upload.id(), upload.digest(by, reservation));
    if let Some(run) = Run::of(db, reservation).await? {
        // Only what was begun just so is told again that it was.
        let is_same = run.text("state")? == "awaiting-verification"
            && run.text("run_id")? == id
            && run.text("basis_kind")? == "connector-readback"
            && run.text("basis_digest")? == upload.digest
            && run.text("connection_id")? == by.connection
            && run.text("claimant_id")? == by.pairing
            && digest == upload.digest;
        return is_same.then_some(Done::Settled).ok_or_else(stale);
    }
    if !db.query(OUTSTANDING, &Said::all(&of)).await?.is_empty() {
        return Err(stale());
    }
    let taken = taken(db, reservation, by, &at).await?;
    let now_at = taken
        .iter()
        .map(|it| (it.listing.clone(), it.external.clone()));
    let left = basis::left(db, by.connection, &now_at.collect()).await?;
    let next = read_on(db, SEQUENCE, &Said::all(&of)).await?;
    let sequence = count(next.first().ok_or_else(rows::unread)?, "next_sequence")?;

    let named: HashSet<&str> = upload.members.iter().map(|it| it.operation).collect();
    if named.len() != upload.members.len() || named.len() != taken.len() {
        return Err(stale());
    }
    if digest != upload.digest {
        return Err(invalid());
    }
    let members = members(reservation, &upload, &taken, &left)?;
    let mut until: Option<(i64, &str)> = None;
    for taken in &taken {
        let ends = millis(&taken.until)?;
        if until.is_none_or(|(first, _)| ends < first) {
            until = Some((ends, &taken.until));
        }
    }
    let (ends, until) = until.ok_or_else(stale)?;
    if millis(&at)? >= ends {
        return Err(stale());
    }
    let run = json!({
        "runId": id,
        "revision": 0,
        "sequence": sequence,
        "connectionId": by.connection,
        "providerKey": "tcgplayer",
        "reservationId": reservation,
        "claimant": { "claimantKind": "connector", "claimantId": by.pairing },
        "leaseExpiresAt": until,
        "manualClaimLeasePolicySnapshot": null,
        // It may have been written from here on, also where this answer is lost.
        "state": "awaiting-verification",
        "basisKind": "connector-readback",
        "basisSnapshotId": null,
        "basisSnapshotGeneration": null,
        "basisDigest": upload.digest,
        "verificationSnapshotId": null,
        "verificationSnapshotGeneration": null,
        "uploadAttemptedAt": at,
        "uploadFileName": format!("chase-sets-staged-{}.csv", &upload.digest[..16]),
        "importSummary": null,
        "stagedReadback": null,
        "createdAt": at,
        "updatedAt": at,
        "membershipCompleteness": { "kind": "complete", "total": members.len() },
        "members": members,
    });
    let event = NewEvent {
        kind: CONNECTOR_BOUND,
        payload: json!({ "run": run, "csvHeader": upload.header }),
        metadata: Value::Null,
    };
    let stream = &stream(&id);
    if !is_header(&upload) || !step::begins(stream, &event, &at) {
        return Err(invalid());
    }
    let telling = Append {
        stream,
        expected: Expected::Version(0),
        context: &context,
        events: &[event],
    };
    let stored = append(db, telling).await?.into_iter().next();
    step::create(db, stream, stored.ok_or_else(rows::unread)?, &at).await?;
    Ok(Done::Settled)
}

/// `runRaisesHeldQuantity`: whether it raises a quantity that may not go up by now.
async fn raises(db: &mut Session, by: By<'_>, reservation: &str) -> Result<bool, Failed> {
    let of = [reservation, by.connection].map(Said::from);
    let raised = read_on(db, RAISED, &Said::all(&of)).await?;
    if raised.is_empty() {
        return Ok(false);
    }
    let Some(hold) = Held::of(db, by.connection).await? else {
        return Ok(false);
    };
    for row in &raised {
        let condition = column(row, "condition_text")?.as_str();
        if hold.is_of(&external(text(row, "external_key")?, condition)) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Whether what was found lets a run be moved at `at` (`assertChannelSyncRunMoveAdmission`).
fn may_move(run: &Run, staged: &Value, at: i64) -> Result<bool, Failed> {
    let composed = run.members().iter();
    let composed = composed.filter(|member| member["memberKind"] == "composed");
    let is_found = staged_verdict(staged) == Some("applied")
        && whole(&staged["counts"]["members"]) == Some(composed.count() as i64);
    Ok(run.text("basis_kind")? == "connector-readback"
        && run.is_whole()?
        && run.is_null("move_attempted_at")?
        && !run.is_null("upload_attempted_at")?
        && is_found
        && at >= millis(run.text("upload_attempted_at")?)?
        && at < millis(run.text("lease_expires_at")?)?)
}

/// Lets what was written be put on sale, once, and only while all of it is still wanted so.
pub async fn admit(db: &mut Session, by: By<'_>, said: &Move) -> Result<Done, Stop> {
    let context = maker(db, by).await?;
    let reservation = said.reservation.as_str();
    if raises(db, by, reservation).await? {
        return Err(stale());
    }
    let at = now();
    lock(db, by).await?;
    let run = Run::of(db, reservation).await?.ok_or_else(stale)?;
    let is_it = run.text("run_id")? == said.run
        && run.text("connection_id")? == by.connection
        && run.text("claimant_kind")? == "connector"
        && run.text("claimant_id")? == by.pairing
        && run.text("state")? == "awaiting-verification";
    if !is_it {
        return Err(stale());
    }
    if !may_move(&run, &said.staged, millis(&at)?)? {
        // What was found may be right and only come too late, or be of something else.
        return Err(match staged_verdict(&said.staged) {
            Some("applied") => stale(),
            _ => invalid(),
        });
    }
    let taken = taken(db, reservation, by, &at).await?;
    if !are_still_wanted(run.members(), &taken) {
        return Err(stale());
    }
    let (id, revision) = (run.text("run_id")?, run.revision()?);
    let event = NewEvent {
        kind: MOVE_ADMITTED,
        payload: json!({
            "runId": id,
            "reservationId": reservation,
            "expectedRevision": revision,
            "stagedReadback": said.staged,
            "moveAttemptedAt": at,
        }),
        metadata: Value::Null,
    };
    let stream = &stream(id);
    let telling = Append {
        stream,
        // A run begins with its first event, and each other is a revision of it.
        expected: Expected::Version(revision + 1),
        context: &context,
        events: &[event],
    };
    let stored = append(db, telling).await?.into_iter().next();
    step::project(db, stream, stored.ok_or_else(rows::unread)?).await?;
    Ok(Done::Settled)
}

/// Whether each listing of a run is still taken for what was uploaded.
fn are_still_wanted(members: &[Value], taken: &[Taken]) -> bool {
    let by_id = by_id(taken);
    let is_wanted = |member: &Value| {
        let taken = member["operationId"].as_str().and_then(|id| by_id.get(id));
        let key = member["externalKey"].as_str();
        taken.zip(key).is_some_and(|(taken, key)| {
            member["memberKind"] != "refused"
                && member["attemptId"] == taken.attempt
                && member["claimGeneration"] == taken.generation
                && member["desiredStateSequence"] == taken.sequence
                && member["payloadDigest"] == taken.digest
                && member["listingRevision"] == taken.revision
                && taken.external == Some(external(key, member["conditionText"].as_str()))
        })
    };
    by_id.len() == members.len() && members.iter().all(is_wanted)
}

#[cfg(test)]
mod tests {
    use super::*;

    const EXTERNAL: &str = "tcgplayer:3:501:9:Near Mint";

    fn row(adds: &str) -> Value {
        json!({ "TCGplayer Id": "501", "Condition": "Near Mint", ADDS: adds, PRICE: "1.05" })
    }

    fn header() -> Value {
        json!(["TCGplayer Id", "Condition", ADDS, PRICE])
    }

    /// Five are wanted at 1.05, and TCGplayer shows two.
    fn said() -> Value {
        json!({
            "operationId": "op_1",
            "attemptId": "at_1",
            "claimGeneration": 2,
            "desiredStateSequence": 7,
            "payloadDigest": "a".repeat(64),
            "externalListingId": EXTERNAL,
            "targetQuantity": 5,
            "targetPriceAmountMinor": 105,
            "externalKey": "501",
            "basisTotalQuantity": 2,
            "basisPriceAmountMinor": 99,
            "csvRow": row("3"),
        })
    }

    fn with(mut value: Value, name: &str, is: Value) -> Value {
        value[name] = is;
        value
    }

    fn binding(member: Value) -> Value {
        json!({ "batchDigest": "b".repeat(64), "csvHeader": header(), "members": [member] })
    }

    fn taken() -> Taken {
        Taken {
            operation: "op_1".into(),
            attempt: "at_1".into(),
            generation: 2,
            sequence: 7,
            digest: "a".repeat(64),
            listing: "chl_1".into(),
            of: "lst_1".into(),
            revision: 4,
            payload: json!({ "kind": "draft", "draft": {
                "channelListingId": "chl_1",
                "listingRevision": 4,
                "quantity": 5,
                "price": { "currency": "USD", "amountMinor": 105 },
            } }),
            external: Some(EXTERNAL.into()),
            until: "2027-01-01T00:10:00.000Z".into(),
        }
    }

    fn stored(member: Value, taken: Taken, left: &[Value]) -> Result<Value, Unfit> {
        let binding = binding(member);
        let upload = Upload::of(&binding).unwrap();
        let left = HashMap::from([("chl_1".to_owned(), left.to_vec())]);
        members("cor_1", &upload, &[taken], &left).map(|mut all| all.remove(0))
    }

    #[test]
    fn an_upload_is_told_just_so() {
        assert!(Upload::of(&binding(said())).is_some());
        assert!(Upload::of(&binding(with(said(), "csvRow", Value::Null))).is_some());
        for (name, is) in [
            ("operationId", json!("")),
            ("attemptId", json!("a".repeat(513))),
            ("claimGeneration", json!(0)),
            ("desiredStateSequence", json!(-1)),
            ("payloadDigest", json!("A".repeat(64))),
            ("targetQuantity", json!(1_000_001)),
            ("basisTotalQuantity", json!(1.5)),
            ("targetPriceAmountMinor", json!("105")),
            ("basisPriceAmountMinor", Value::Null),
            ("csvRow", json!([])),
            ("csvRow", json!({ "Condition": 1 })),
            ("csvRow", json!({ "": "x" })),
            ("csvRow", json!({ "Condition": "\u{1}" })),
            ("csvRow", json!({ "Condition": "x".repeat(1025) })),
            ("more", json!(1)),
        ] {
            let upload = binding(with(said(), name, is));
            assert!(Upload::of(&upload).is_none(), "{upload}");
        }
        for (name, is) in [
            ("batchDigest", json!("b")),
            ("csvHeader", json!([1])),
            ("csvHeader", json!("x")),
            ("members", json!([])),
            ("members", json!(vec![said(); MOST + 1])),
            ("more", json!(1)),
        ] {
            assert!(
                Upload::of(&with(binding(said()), name, is)).is_none(),
                "{name}"
            );
        }
        // A tab and the end of a line are of a cell.
        let lines = with(row("3"), "Condition", json!("Near\tMint\r\n"));
        assert!(Upload::of(&binding(with(said(), "csvRow", lines))).is_some());
    }

    #[test]
    fn what_is_wanted_is_as_it_was_taken() {
        let kept = stored(said(), taken(), &[]).unwrap();
        assert_eq!(kept["memberKind"], "composed");
        assert_eq!(kept["csvRow"], row("3"));
        assert_eq!(kept["conditionText"], "Near Mint");
        assert!(kept.get("providerAction").is_none());

        for (name, is, why) in [
            ("operationId", json!("op_2"), Unfit::Stale),
            ("attemptId", json!("at_2"), Unfit::Stale),
            ("claimGeneration", json!(3), Unfit::Stale),
            ("desiredStateSequence", json!(8), Unfit::Stale),
            ("payloadDigest", json!("c".repeat(64)), Unfit::Stale),
            (
                "externalListingId",
                json!("tcgplayer:3:501:0:"),
                Unfit::Stale,
            ),
            ("targetQuantity", json!(6), Unfit::Stale),
            ("targetPriceAmountMinor", json!(106), Unfit::Stale),
            ("externalKey", json!("502"), Unfit::Wrong),
            ("csvRow", row("4"), Unfit::Wrong),
            ("csvRow", row("03"), Unfit::Wrong),
            ("csvRow", with(row("3"), PRICE, json!("1.5")), Unfit::Wrong),
            (
                "csvRow",
                with(row("3"), "Condition", json!("Near")),
                Unfit::Wrong,
            ),
            ("csvRow", Value::Null, Unfit::Wrong),
        ] {
            let found = stored(with(said(), name, is), taken(), &[]);
            assert_eq!(found, Err(why), "{name}");
        }
        let moved = Taken {
            external: None,
            ..taken()
        };
        assert_eq!(stored(said(), moved, &[]), Err(Unfit::Stale));
    }

    #[test]
    fn what_is_there_already_needs_no_line() {
        let same = with(
            with(said(), "basisTotalQuantity", json!(5)),
            "basisPriceAmountMinor",
            json!(105),
        );
        let kept = stored(with(same.clone(), "csvRow", Value::Null), taken(), &[]).unwrap();
        assert_eq!(kept["memberKind"], "already-satisfied");
        assert_eq!(kept["providerAction"], "not-attempted-already-satisfied");
        assert_eq!(kept["csvRow"], Value::Null);
        // It may be written all the same.
        assert!(stored(with(same, "csvRow", row("0")), taken(), &[]).is_ok());
    }

    #[test]
    fn only_what_an_upload_of_ours_left_may_be_waiting() {
        let one = with(said(), "csvRow", row("1"));
        let left =
            |units: i64, price: i64| json!({ "addToQuantity": units, "priceAmountMinor": price });
        assert!(stored(one.clone(), taken(), &[left(3, 99), left(2, 99)]).is_ok());
        for left in [left(2, 105), left(3, 99)] {
            assert_eq!(stored(one.clone(), taken(), &[left]), Err(Unfit::Wrong));
        }
    }

    #[test]
    fn a_wanted_quantity_is_of_the_listing_that_was_taken() {
        let of = |payload: Value| Taken { payload, ..taken() };
        let price = json!({ "currency": "USD", "amountMinor": 105 });
        let ended = json!({ "channelListingId": "chl_1", "listingRevision": 4, "lastPublishedPrice": price });
        let delist = |of_it: Value| json!({ "kind": "delist", "delist": of_it });
        assert_eq!(of(delist(ended.clone())).wanted(), Ok((0, 105)));
        for (payload, why) in [
            (
                delist(with(ended.clone(), "listingRevision", json!(5))),
                Unfit::Stale,
            ),
            (
                delist(with(ended.clone(), "channelListingId", json!("chl_2"))),
                Unfit::Stale,
            ),
            (
                delist(with(ended.clone(), "price", Value::Null)),
                Unfit::Wrong,
            ),
            (
                delist(with(ended.clone(), "quantity", Value::Null)),
                Unfit::Wrong,
            ),
            (
                delist(with(ended.clone(), "quantity", json!(UNITS + 1))),
                Unfit::Wrong,
            ),
            (json!({ "kind": "draft", "delist": ended }), Unfit::Wrong),
            (json!({ "kind": "hold" }), Unfit::Wrong),
            (Value::Null, Unfit::Wrong),
        ] {
            assert_eq!(of(payload.clone()).wanted(), Err(why), "{payload}");
        }
    }

    #[test]
    fn numbers_are_written_as_in_a_file() {
        for (text, is) in [("0", 0), ("7", 7), ("-12", -12), ("9999999", 9_999_999)] {
            assert_eq!(adds(text), Some(is));
        }
        for text in ["", "-", "-0", "00", "+1", "1.0", " 1", "10000000", "--1"] {
            assert_eq!(adds(text), None, "{text}");
        }
        for (amount, is) in [
            (0, "0.00"),
            (5, "0.05"),
            (105, "1.05"),
            (123_456, "1234.56"),
        ] {
            assert_eq!(priced(amount), is);
        }
    }

    #[test]
    fn a_file_has_one_column_for_each_name() {
        let fits = |header: Value, line: Value| {
            let binding = with(binding(with(said(), "csvRow", line)), "csvHeader", header);
            is_header(&Upload::of(&binding).unwrap())
        };
        assert!(fits(header(), row("3")));
        for other in [
            json!([]),
            json!(["TCGplayer Id", "Condition", ADDS, "Price"]),
            json!(["TCGplayer Id", "Condition", ADDS, PRICE, PRICE]),
            json!(["TCGplayer Id", "Condition", ADDS, PRICE, "Rarity"]),
            json!(["TCGplayer Id", "", ADDS, PRICE]),
            json!(["x".repeat(257), "Condition", ADDS, PRICE]),
        ] {
            assert!(!fits(other.clone(), row("3")), "{other}");
        }
        let other = json!({ "TCGplayer Id": "501", "Rarity": "Rare", ADDS: "3", PRICE: "1.05" });
        assert!(!fits(header(), other));
    }

    #[test]
    fn nothing_is_moved_that_is_wanted_otherwise_by_now() {
        let member = stored(said(), taken(), &[]).unwrap();
        let members = [member.clone()];
        assert!(are_still_wanted(&members, &[taken()]));
        assert!(!are_still_wanted(&members, &[]));
        let more = Taken {
            operation: "op_2".into(),
            ..taken()
        };
        assert!(!are_still_wanted(&members, &[taken(), more]));
        let sequence = Taken {
            sequence: 8,
            ..taken()
        };
        let external = Taken {
            external: Some("tcgplayer:3:501:0:".into()),
            ..taken()
        };
        for other in [sequence, external] {
            assert!(!are_still_wanted(&members, &[other]));
        }
        let refused = [with(member, "memberKind", json!("refused"))];
        assert!(!are_still_wanted(&refused, &[taken()]));
    }

    #[test]
    fn an_upload_is_named_by_its_digest() {
        let binding = binding(said());
        let upload = Upload::of(&binding).unwrap();
        let by = By {
            connection: "chc_1",
            pairing: "ccp_1",
        };
        assert_eq!(upload.id(), format!("tcgplayer-staged-{}", "b".repeat(64)));
        assert_eq!(
            upload.digest(by, "cor_1"),
            "8de4c802e46a0251fdeee5a2576c8ae4c2483dfc619185c591cef8f35f12efdf"
        );
    }
}
