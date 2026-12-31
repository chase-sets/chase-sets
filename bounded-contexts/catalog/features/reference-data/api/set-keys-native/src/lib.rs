//! Which set or expansion holds a key. Search makes one page address from the key of every record
//! of either type and refuses a second one with the same address, so nobody may write one: the
//! rules of `set-keys.ts`, for whoever creates such a record natively.
use chase_sets_catalog_scope_registry_runner::{explicit_domain, product_line_domain};
use chase_sets_projection_runner::js;
use serde_json::Value;
use std::collections::VecDeque;
use unicode_normalization::UnicodeNormalization;

#[cfg(test)]
mod tests;

/// The stream of a record, before its id.
pub const RECORDS: &str = "catalog.reference-record-";
const PART: &str = "part-of";
const LINE: &str = "product-line";

/// Those whose keys share one address space.
const TYPES: [&str; 2] = ["expansion", "set"];
const GAMES: [(&str, &str); 5] = [
    ("pokemon", "Pokemon"),
    ("magic", "Magic: The Gathering"),
    ("yugioh", "Yu-Gi-Oh!"),
    ("one-piece", "One Piece"),
    ("lorcana", "Disney Lorcana"),
];

/// What the rules ask of Catalog's database, in an open READ COMMITTED transaction.
#[expect(async_fn_in_trait, reason = "one task checks a key")]
pub trait Reads {
    type Error;

    /// The one column of `jsonb` a statement has. It takes texts only.
    async fn rows(&mut self, sql: &'static str, binds: &[&str]) -> Result<Vec<Value>, Self::Error>;

    /// Sends several statements as one message. Nothing they answer is used.
    async fn batch(&mut self, sql: &'static str) -> Result<(), Self::Error>;

    /// The type and the payload of each event of a record, in their order.
    async fn history(&mut self, record: &str) -> Result<Vec<(String, Value)>, Self::Error>;
}

/// `SetKeyHolder`
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Holder {
    pub id: String,
    pub of: String,
    pub key: String,
    pub name: String,
    /// The game it belongs to, if that is known.
    pub domain: Option<&'static str>,
}

/// The games whose sets Catalog knows: `catalogScopeProductDomains`.
pub fn domains() -> [&'static str; 5] {
    GAMES.map(|(domain, _)| domain)
}

/// `isSetTypeKey`
pub fn is_set(of: &str) -> bool {
    TYPES.contains(&of)
}

/// The page address Discovery makes from a key. Empty if it has none, and then no other key has the
/// same.
pub fn search_address(key: &str) -> String {
    let plain = key.nfkd().filter(|c| !('\u{300}'..='\u{36f}').contains(c));
    let plain = plain.collect::<String>().replace('&', " and ");
    let small = plain.to_lowercase();
    let parts = small.split(|c: char| !(c.is_ascii_lowercase() || c.is_ascii_digit()));
    let parts: Vec<&str> = parts.filter(|part| !part.is_empty()).collect();
    parts.join("-")
}

/// `searchAddressSql` of an expression.
macro_rules! address {
    ($key:literal) => {
        concat!(
            "trim(BOTH '-' FROM regexp_replace(
             lower(replace(regexp_replace(normalize(",
            $key,
            ", NFKD), '[\\u0300-\\u036f]', '', 'g'), '&', ' and ')),
             '[^a-z0-9]+', '-', 'g'))"
        )
    };
}

/// Waits for every append in progress and holds up none after it: `readTransactionalHead` without the
/// position. Whoever appends shares this lock until its transaction ends. One message, so that the
/// lock is free again without another round trip.
const FENCE: &str = "SAVEPOINT set_key_horizon;
     SELECT pg_advisory_xact_lock('-8041932795057830931'::bigint);
     ROLLBACK TO SAVEPOINT set_key_horizon;
     RELEASE SAVEPOINT set_key_horizon";

/// `findSetKeyHolders` of an address but for one record: what the read models show, then what was
/// created or revised after the position they surely show, as its latest event has it. That is what
/// the projection has applied, before the first event of a stream that waits for a repair, and 0
/// while rows can be missing: before the first replay ends, during a rebuild and after a crash.
/// One statement sees all of it as it is at one moment.
const HOLDERS: &str = concat!(
    "WITH since AS (
         SELECT CASE WHEN NOT EXISTS (
             SELECT FROM event_projection_group_generations AS generation
             WHERE generation.target_context_name = 'catalog'
               AND generation.projection_name = 'catalog-reference-data-projection'
               AND generation.state = 'active'
         ) THEN 0 ELSE COALESCE((
             SELECT LEAST(checkpoint.last_global_position, (
                 SELECT min(blocked.first_blocked_global_position) - 1
                 FROM event_projection_blocked_streams AS blocked
                 WHERE blocked.projection_key = checkpoint.checkpoint_key
                   AND blocked.state IN ('blocked', 'retrying')
             ))
             FROM event_subscription_checkpoints AS checkpoint
             JOIN event_projection_recovery_markers AS recovery
               ON recovery.projection_kind = 'subscription'
              AND recovery.projection_key = checkpoint.checkpoint_key
              AND recovery.last_global_position >= checkpoint.last_global_position
             WHERE checkpoint.checkpoint_key = 'catalog-reference-data-projection:catalog:v1'
         ), 0) END AS position
     ), unprojected AS MATERIALIZED (
         SELECT DISTINCT ON (event.stream_id)
                substr(event.stream_id, length('catalog.reference-record-') + 1) AS id,
                event.payload,
                min(event.global_position) OVER (PARTITION BY event.stream_id) AS first
         FROM event_store_events AS event, since
         WHERE event.global_position > since.position
           AND event.event_type IN (
               'catalog.reference-record.created', 'catalog.reference-record.revised')
           AND event.stream_id LIKE 'catalog.reference-record-%'
         ORDER BY event.stream_id, event.global_position DESC
     )
     SELECT to_jsonb(holder) FROM (
         SELECT record.reference_record_id AS id, record.type_key AS \"typeKey\", record.key,
                to_jsonb(record.name) AS name, record.attributes, record.relationships,
                scope.product_domain AS domain, 0 AS first
         FROM catalog_reference_records AS record
         LEFT JOIN catalog_scope_records AS scope
           ON scope.reference_record_id = record.reference_record_id
         WHERE record.type_key IN ('expansion', 'set')
           AND ",
    address!("record.key"),
    " = $1
           AND NOT EXISTS (
               SELECT FROM unprojected WHERE unprojected.id = record.reference_record_id)
         UNION ALL
         SELECT id, payload->>'typeKey', payload->>'key', payload->'name',
                payload->'attributes', payload->'relationships', NULL, first
         FROM unprojected
         WHERE payload->>'typeKey' IN ('expansion', 'set')
           AND ",
    address!("payload->>'key'"),
    " = $1
     ) AS holder
     WHERE holder.id <> $2
     ORDER BY holder.first, holder.id"
);

/// The same of what the read models show alone: `projectedOnly`.
const SHOWN: &str = concat!(
    "SELECT to_jsonb(holder) FROM (
         SELECT record.reference_record_id AS id, record.type_key AS \"typeKey\", record.key,
                to_jsonb(record.name) AS name, record.attributes, record.relationships,
                scope.product_domain AS domain
         FROM catalog_reference_records AS record
         LEFT JOIN catalog_scope_records AS scope
           ON scope.reference_record_id = record.reference_record_id
         WHERE record.type_key IN ('expansion', 'set')
           AND ",
    address!("record.key"),
    " = $1
     ) AS holder
     WHERE holder.id <> $2
     ORDER BY holder.id"
);

const DOMAIN: &str = "SELECT to_jsonb(product_domain)
     FROM catalog_scope_records
     WHERE reference_record_id = $1";

/// `findSetKeyHolders`: every other set or expansion whose key gives the same page address. That
/// none does holds only while the caller has the lease of `hold`. It waits for the appends in
/// progress, as one of them may write such a record without the lease. How long is the caller's
/// `lock_timeout`.
pub async fn holders<R: Reads>(
    reads: &mut R,
    key: &str,
    except: &str,
) -> Result<Vec<Holder>, R::Error> {
    let address = search_address(key);
    if address.is_empty() {
        return Ok(Vec::new());
    }
    reads.batch(FENCE).await?;
    let rows = reads.rows(HOLDERS, &[&address, except]).await?;
    told(reads, rows).await
}

/// The same for whoever writes nothing, so that no append waits: a set that the read models do not
/// show yet is left out.
pub async fn shown_holders<R: Reads>(
    reads: &mut R,
    key: &str,
    except: &str,
) -> Result<Vec<Holder>, R::Error> {
    let address = search_address(key);
    if address.is_empty() {
        return Ok(Vec::new());
    }
    let rows = reads.rows(SHOWN, &[&address, except]).await?;
    told(reads, rows).await
}

async fn told<R: Reads>(reads: &mut R, rows: Vec<Value>) -> Result<Vec<Holder>, R::Error> {
    let mut holders = Vec::new();
    for row in rows {
        let text = |member: &str| row[member].as_str().unwrap_or_default().to_owned();
        let domain = match explicit_domain(row["domain"].as_str()) {
            Some(domain) => Some(domain),
            None => walk(reads, Record::of(&row)).await?,
        };
        holders.push(Holder {
            id: text("id"),
            of: text("typeKey"),
            key: text("key"),
            name: named(&row["name"]),
            domain,
        });
    }
    Ok(holders)
}

/// The English name of a record. The first events have it as plain text, as the read model does.
fn named(name: &Value) -> String {
    let english = name.as_str().or_else(|| name["values"]["en"].as_str());
    js::trim(english.unwrap_or_default()).to_owned()
}

/// `readProductDomains` of one record: the game it belongs to.
pub async fn domain<R: Reads>(
    reads: &mut R,
    record: &str,
) -> Result<Option<&'static str>, R::Error> {
    let registered = reads.rows(DOMAIN, &[record]).await?;
    let registered = registered.first().and_then(Value::as_str);
    if let Some(domain) = explicit_domain(registered) {
        return Ok(Some(domain));
    }
    let record = read(reads, record).await?;
    walk(reads, record).await
}

/// What a record says of its game.
#[derive(Default)]
struct Record {
    id: String,
    /// The game it is of if no record it is part of says one.
    own: Option<&'static str>,
    parents: VecDeque<String>,
}

impl Record {
    /// `RecordFacts` of a payload or a row.
    fn of(facts: &Value) -> Self {
        let text = |of: &Value, member: &str| of[member].as_str().map(str::to_owned);
        let own = explicit_domain(facts["attributes"]["product-domain"].as_str());
        if facts["typeKey"] == LINE {
            let key = facts["key"].as_str().unwrap_or_default();
            return Self {
                own: product_line_domain(key).or(own),
                ..Self::default()
            };
        }
        let relationships = facts["relationships"].as_array().into_iter().flatten();
        let parts = relationships.filter(|of| of["relationshipType"] == PART);
        Self {
            own,
            parents: parts.filter_map(|of| text(of, "referenceId")).collect(),
            ..Self::default()
        }
    }
}

/// `readRecord`
async fn read<R: Reads>(reads: &mut R, id: &str) -> Result<Record, R::Error> {
    let history = reads.history(id).await?;
    let facts = history.iter().rev().find(|(kind, _)| {
        let change = kind.strip_prefix("catalog.reference-record.");
        matches!(change, Some("created" | "revised"))
    });
    Ok(facts.map_or_else(Record::default, |(_, facts)| Record::of(facts)))
}

/// `productDomainOf`: the first game that a record it is part of leads to, and only then its own.
async fn walk<R: Reads>(reads: &mut R, record: Record) -> Result<Option<&'static str>, R::Error> {
    let mut path = vec![record];
    while let Some(last) = path.last_mut() {
        let Some(id) = last.parents.pop_front() else {
            if last.own.is_some() {
                return Ok(last.own);
            }
            path.pop();
            continue;
        };
        // The first of them has no id here, so it can be come by once more, as in the incumbent.
        if path.iter().any(|record| record.id == id) {
            continue;
        }
        let parent = read(reads, &id).await?;
        path.push(Record { id, ..parent });
    }
    Ok(None)
}

/// The key a command newly gives a set or an expansion, as it will be stored, or none if there is
/// nothing to check: `claimedSetKey`. `current` has the type and the key of the record that is revised.
pub fn claimed(of: &str, key: &str, current: Option<(&str, &str)>) -> Option<String> {
    let small = |text: &str| js::trim(text).to_lowercase();
    let key = small(key);
    let address = search_address(&key);
    if !is_set(&small(of)) || address.is_empty() {
        return None;
    }
    let is_kept = |(of, key): (&str, &str)| is_set(of) && search_address(key) == address;
    (!current.is_some_and(is_kept)).then_some(key)
}

/// `heldKeyMessage`: what an operator reads who asked for a key that another record holds.
pub fn held(key: &str, holder: &Holder) -> String {
    let Holder {
        id,
        of,
        key: theirs,
        name,
        domain,
    } = holder;
    let game = GAMES
        .iter()
        .find(|(domain, _)| holder.domain == Some(domain));
    debug_assert_eq!(game.is_some(), domain.is_some());
    let game = game.map_or_else(String::new, |(_, name)| format!("{name} "));
    format!(
        "The key \"{key}\" is taken. \"{name}\" ({game}{of} {id}) has the key \"{theirs}\", and each set or expansion needs its own page address. Choose another key."
    )
}

/// What an operator reads who had to wait too long for the lease.
pub const BUSY: &str =
    "Other sets are being created right now, so nothing was changed. Try again shortly.";
/// The same for a promotion, which its job tries again.
pub const BUSY_PROMOTION: &str = "Other sets are being created right now. Try again shortly.";

/// `withScopeCreationLease`: for 30 seconds unless it is confirmed. $1 names who holds it. It returns
/// a row if it was free.
pub const TAKE: &str = "WITH swept AS (
         DELETE FROM catalog_sync_fanout_leases
         WHERE lease_key <> 'catalog-scope-creation'
           AND expires_at <= clock_timestamp() - interval '1 hour'
     )
     INSERT INTO catalog_sync_fanout_leases AS lease (lease_key, holder_id, expires_at)
     VALUES ('catalog-scope-creation', $1, clock_timestamp() + interval '30 seconds')
     ON CONFLICT (lease_key) DO UPDATE
     SET holder_id = EXCLUDED.holder_id, expires_at = EXCLUDED.expires_at
     WHERE lease.expires_at <= clock_timestamp()
     RETURNING to_jsonb(true)";
/// For another 30 seconds. It returns a row if $1 still had it.
pub const CONFIRM: &str = "UPDATE catalog_sync_fanout_leases
     SET expires_at = clock_timestamp() + interval '30 seconds'
     WHERE lease_key = 'catalog-scope-creation' AND holder_id = $1
       AND expires_at > clock_timestamp()
     RETURNING to_jsonb(true)";
pub const RELEASE: &str = "DELETE FROM catalog_sync_fanout_leases
     WHERE lease_key = 'catalog-scope-creation' AND holder_id = $1
     RETURNING to_jsonb(true)";

/// Has the lease until the open transaction ends, or false at once if someone else has it. Whoever
/// asks for it meanwhile waits for that end, as the row is locked, and a worker that dies leaves
/// nothing behind. Take it before the transaction locks a stream: another that has the lease
/// may wait for that stream.
pub async fn hold<R: Reads>(reads: &mut R, holder: &str) -> Result<bool, R::Error> {
    let is_free = !reads.rows(TAKE, &[holder]).await?.is_empty();
    if is_free {
        reads.rows(RELEASE, &[holder]).await?;
    }
    Ok(is_free)
}
