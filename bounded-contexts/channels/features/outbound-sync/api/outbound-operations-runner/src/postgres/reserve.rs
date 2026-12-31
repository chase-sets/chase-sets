//! What a seller takes for a sync by hand: `reserveClaimedOutboundOperationsInTransaction` of
//! `api/store.ts` for a claimant who is no extension.
use super::held::{self, Cutover};
use super::writers::ConnectionHealth;
use super::{Bind, number, required, rows, time};
use crate::bound::{RAISE_HELD, RECHECK};
use chase_sets_projection_runner::postgres::{Error, Handler};
use serde_json::Value;
use std::collections::HashMap;

/// `readConnection`: the connection, locked against an end.
const CONNECTION: &str =
    "SELECT provider_key, status FROM channel_connections WHERE connection_id = $1 FOR SHARE";
/// `readCandidates` of a seller's own claim, of which it needs only which they are. No raise is held back from
/// a file the seller uploads, and nothing that keeps an extension from sending does either.
pub(crate) const CANDIDATES: &str = "SELECT operation.operation_id, operation.revision
     FROM channel_outbound_operations AS operation
     JOIN channel_outbound_lanes AS lane
       ON lane.connection_id = operation.connection_id
      AND lane.channel_listing_id = operation.channel_listing_id
     WHERE operation.connection_id = $1
       AND operation.operation_kind = ANY('{publish,update,delist}'::text[])
       AND operation.status = 'pending'
       AND (operation.next_attempt_at <= $2 OR operation.staged_hold_count > 0
         OR operation.last_rejection_code = $4
         OR (operation.last_rejection_code = 'staged-liveSnapshot'
           AND operation.staged_hold_revision = operation.revision
           AND EXISTS (SELECT 1 FROM channel_inventory_snapshots AS live
             WHERE live.connection_id = operation.connection_id AND live.provider_key = 'tcgplayer'
               AND live.surface = 'live' AND live.captured_at > operation.staged_hold_at)))
       AND lane.blocked_operation_id IS NULL
       AND operation.operation_id = (
         SELECT earliest.operation_id FROM channel_outbound_operations AS earliest
         WHERE earliest.connection_id=operation.connection_id
           AND earliest.channel_listing_id=operation.channel_listing_id
           AND earliest.status='pending'
         ORDER BY earliest.enqueued_at,
                  CASE earliest.operation_origin WHEN 'reconciliation-repair' THEN 1 ELSE 0 END,
                  earliest.operation_id
         LIMIT 1
       )
       AND NOT EXISTS (
         SELECT 1 FROM channel_outbound_operations AS active
         WHERE active.connection_id = operation.connection_id
           AND active.channel_listing_id = operation.channel_listing_id
           AND active.status = 'in-flight'
       )
     ORDER BY operation.enqueued_at, operation.operation_id
     LIMIT $3
     FOR UPDATE OF operation SKIP LOCKED";
/// The claim of them all, each with an attempt of its own. Of a draft it tells only the price and the quantity,
/// which is all that a file says of one.
pub(crate) const CLAIM: &str = "UPDATE channel_outbound_operations AS operation
     SET status = 'in-flight', revision = operation.revision + 1, attempt_id = 'coa_' || gen_random_uuid()::text,
         claim_generation = operation.claim_generation + 1, claimant_kind = 'manual',
         claim_owner_id = $3, reservation_id = $4, claimed_until = $5,
         attempt_count = operation.attempt_count + 1, first_claimed_at = COALESCE(operation.first_claimed_at, $6),
         last_rejection_code = CASE WHEN operation.last_rejection_code = ANY($7::text[]) THEN NULL
                                    ELSE operation.last_rejection_code END,
         sent_payload = NULL, sent_payload_digest = NULL, sent_claim_generation = NULL,
         no_raise_claim_generation = NULL
     FROM unnest($1::text[], $2::text[]) AS taken(operation_id, revision)
     WHERE operation.operation_id = taken.operation_id AND operation.status = 'pending'
       AND operation.revision = taken.revision::bigint
     RETURNING operation.operation_id, operation.attempt_id, operation.claim_generation,
       operation.channel_listing_id, operation.listing_id, operation.source_desired_state_sequence,
       operation.listing_revision, operation.payload_digest,
       CASE WHEN operation.payload->>'kind' = 'draft' THEN jsonb_build_object('kind', 'draft', 'draft',
         jsonb_build_object('quantity', operation.payload#>'{draft,quantity}',
           'price', operation.payload#>'{draft,price}'))
       ELSE operation.payload END AS payload";
const RESERVATION_ID: &str = "SELECT 'cor_' || gen_random_uuid()::text AS id";

/// Who takes the changes of which connection, how many at most and for how long.
pub struct Asked<'a> {
    pub connection: &'a str,
    pub claimant: &'a str,
    pub most: i64,
    pub lease_ms: i64,
    /// Whether Inventory holds the account's channels while the seller switches over.
    pub is_switching: bool,
}

/// `ClaimedOperationReservation`
#[derive(Debug)]
pub struct Reservation {
    pub id: String,
    pub lease_expires: String,
    /// In the order they waited in.
    pub taken: Vec<Taken>,
}

/// `ClaimedOutboundOperation`
#[derive(Debug, PartialEq)]
pub struct Taken {
    pub operation: String,
    pub attempt: String,
    pub generation: i64,
    pub channel_listing: String,
    pub listing: String,
    pub sequence: i64,
    pub revision: i64,
    pub digest: String,
    pub payload: Value,
}

/// None where nothing waits, or where the connection's changes are held. What the connection's health was found to
/// be is stored either way, so the caller commits also then.
pub async fn reserve(
    handler: &mut Handler<'_>,
    asked: &Asked<'_>,
) -> Result<Option<Reservation>, Error> {
    let connection = [Bind::text(asked.connection)];
    let found = rows(handler, CONNECTION, &connection).await?;
    let row = found.first().ok_or(Error::State)?;
    let provider = required(row, "provider_key")?;
    if provider != "tcgplayer" || required(row, "status")? != "active" {
        return Err(Error::State);
    }
    let at = time::now()?;
    let kill_switch = held::kill_switch(handler, &at).await?;
    let held = held::sources(
        handler,
        &mut ConnectionHealth,
        Cutover::Unbound,
        kill_switch.as_ref(),
        (asked.connection, &provider),
        &at,
    )
    .await?;
    if asked.is_switching || !held.is_empty() {
        return Ok(None);
    }
    let binds = [
        Bind::text(asked.connection),
        Bind::text(&at),
        Bind::int(asked.most),
        Bind::text(RAISE_HELD),
    ];
    let waiting = rows(handler, CANDIDATES, &binds).await?;
    if waiting.is_empty() {
        return Ok(None);
    }
    let mut place = HashMap::with_capacity(waiting.len());
    let mut revisions = Vec::with_capacity(waiting.len());
    for (at, row) in waiting.iter().enumerate() {
        place.insert(required(row, "operation_id")?, at);
        revisions.push(number(row, "revision")?.to_string());
    }
    let ids = waiting
        .iter()
        .filter_map(|row| row["operation_id"].as_str());
    let found = rows(handler, RESERVATION_ID, &[]).await?;
    let id = required(found.first().ok_or(Error::State)?, "id")?;
    let lease_expires = time::iso(time::millis(&at)? + asked.lease_ms)?;
    let binds = [
        Bind::texts(ids),
        Bind::texts(revisions.iter().map(String::as_str)),
        Bind::text(asked.claimant),
        Bind::text(&id),
        Bind::text(&lease_expires),
        Bind::text(&at),
        Bind::texts([RAISE_HELD, RECHECK]),
    ];
    let claimed = rows(handler, CLAIM, &binds).await?;
    if claimed.len() != waiting.len() {
        return Err(Error::State);
    }
    let mut taken = Vec::with_capacity(claimed.len());
    for mut row in claimed {
        let payload = row.remove("payload").ok_or(Error::State)?;
        taken.push(Taken {
            operation: required(&row, "operation_id")?,
            attempt: required(&row, "attempt_id")?,
            generation: number(&row, "claim_generation")?,
            channel_listing: required(&row, "channel_listing_id")?,
            listing: required(&row, "listing_id")?,
            sequence: number(&row, "source_desired_state_sequence")?,
            revision: number(&row, "listing_revision")?,
            digest: required(&row, "payload_digest")?,
            payload,
        });
    }
    taken.sort_unstable_by_key(|taken| place.get(&taken.operation).copied());
    Ok(Some(Reservation {
        id,
        lease_expires,
        taken,
    }))
}
