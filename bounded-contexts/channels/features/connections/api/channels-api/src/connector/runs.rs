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
