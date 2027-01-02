//! What the extension answers to a request for the products of a set: parts, each kept as it comes, and an
//! end that names them all. `settleSealed` of `source-observation-set-name-requests.ts` and
//! `source-observation-sealed-request-answer.ts`. What the parts are about is kept by whoever calls,
//! before the end is settled.
use super::{
    Closed, DISCARD, Detail, Wanted,
    answered::{GIVEN, SETTLE},
    close,
    current::{JOB, LIVE, wanted},
    failed, job, outcome, transition,
};
use crate::postgres::{Settings, start::at};
use chase_sets_catalog_integration_jobs_runner::job::Scope;
use chase_sets_catalog_sync_scope_planner::game;
use chase_sets_projection_runner::postgres::{Error, Handler};
use serde_json::Value;
use tokio_postgres::types::ToSql;

/// What the parts of one answer may hold together.
pub const MOST_BYTES: i32 = 16 * 1024 * 1024;
pub const MOST_PRODUCTS: i32 = 12_000;

/// `replaySealedRequestPart`
const KEPT: &str = "SELECT digest FROM catalog_sealed_request_parts
     WHERE request_id = $1::text::uuid AND part_index = $2";
const STAGED: &str = "SELECT coalesce(sum(byte_count), 0)::int,
         coalesce(sum(cardinality(product_ids)), 0)::int,
         coalesce(bool_or(product_ids && $2), false)
     FROM catalog_sealed_request_parts WHERE request_id = $1::text::uuid";
const KEEP: &str = "INSERT INTO catalog_sealed_request_parts
         (request_id, part_index, digest, byte_count, product_ids, post)
     VALUES ($1::text::uuid, $2, $3, $4, $5, $6)";
const PARTS: &str =
    "SELECT part_index, digest, jsonb_array_length(post->'products'), post->>'observedAt'
     FROM catalog_sealed_request_parts
     WHERE request_id = $1::text::uuid
     ORDER BY part_index";

/// An answer, by what it has to fit.
#[derive(Debug, Clone)]
pub struct Sent {
    pub request: String,
    pub grant: String,
    pub environment: &'static str,
    /// The SHA-256 of its text.
    pub digest: String,
    /// Which part it is. None for the end.
    pub part: Option<i32>,
}

/// What becomes of an answer.
#[derive(Debug)]
pub enum Taken {
    /// It may be kept: a request that stays open until this transaction has settled it.
    Open(Open),
    /// The part was kept before.
    Part,
    /// The end came before, and this was said of it.
    Before(Value),
    /// The grant has ended.
    NoGrant,
    /// The request is closed, or is another one's.
    Refused,
    /// Another part was kept in this one's place.
    OtherPart,
    /// Nobody wants to know any more, so the request was closed.
    Stale(Closed),
}

#[derive(Debug)]
pub struct Open {
    request: String,
    job: String,
    generation: i32,
    digest: String,
    /// The record of the scope whose products these are.
    pub record: String,
    scope: Scope,
}

impl Open {
    /// What the request asks for, by the names its scope has: `productLineId`, `setId`, `setName`.
    pub fn of(&self, member: &str) -> Option<&str> {
        self.scope.of(member)
    }

    /// The product line whose cards it asks for. None for one that asks for sealed products.
    pub fn cards_line(&self) -> Option<u32> {
        self.scope.of("ingestionUnitKey").and_then(game::cards_line)
    }

    /// The id it was given with last.
    pub fn request(&self) -> &str {
        &self.request
    }
}

/// Looks whether an answer fits the request it names. Only [`Taken::Stale`] has changed something.
pub async fn take(handler: &Handler<'_>, settings: &Settings, sent: &Sent) -> Result<Taken, Error> {
    if handler.rows(LIVE, &[&sent.grant]).await?.is_empty() {
        return Ok(Taken::NoGrant);
    }
    let binds: [&(dyn ToSql + Sync); 3] = [&sent.request, &sent.grant, &sent.environment];
    let rows = handler.rows(GIVEN, &binds).await?;
    let Some(row) = rows.first() else {
        return Ok(Taken::Refused);
    };
    let (job, generation): (String, i32) = (at(row, 0)?, at(row, 1)?);
    let asked = handler.rows(JOB, &[&job]).await?;
    let asked = asked.first().ok_or(Error::State)?;
    let (kind, payload): (String, Value) = (at(asked, 0)?, at(asked, 1)?);
    if kind != Wanted::Products.kind() {
        return Ok(Taken::Refused);
    }
    if at(row, 3)? {
        let receipt: Option<Value> = at(row, 5)?;
        let Some(receipt) = receipt.filter(|receipt| receipt.get("kind").is_some()) else {
            return Ok(Taken::Refused);
        };
        if sent.part.is_some() {
            if receipt["kind"] != "complete" {
                return Ok(Taken::Refused);
            }
            return Ok(before(handler, sent).await?.unwrap_or(Taken::Refused));
        }
        let digest: Option<String> = at(row, 4)?;
        return Ok(match digest.as_ref() == Some(&sent.digest) {
            true => Taken::Before(receipt),
            false => Taken::Refused,
        });
    }
    if !at::<bool>(row, 6)? {
        return Ok(Taken::Refused);
    }
    let Some(record) = wanted(handler, settings, &payload).await? else {
        let of = (sent.request.as_str(), job.as_str(), generation);
        let closed = close(handler, of, "extension-request-stale", "recheck-refused").await?;
        return Ok(Taken::Stale(closed));
    };
    if let Some(before) = before(handler, sent).await? {
        return Ok(before);
    }
    Ok(Taken::Open(Open {
        request: sent.request.clone(),
        job,
        generation,
        digest: sent.digest.clone(),
        record,
        scope: Scope::read(&payload["scope"]),
    }))
}

/// What is said of a part in whose place one was kept already.
async fn before(handler: &Handler<'_>, sent: &Sent) -> Result<Option<Taken>, Error> {
    let Some(part) = sent.part else {
        return Ok(None);
    };
    let kept = handler.rows(KEPT, &[&sent.request, &part]).await?;
    let Some(kept) = kept.first() else {
        return Ok(None);
    };
    Ok(Some(match at::<String>(kept, 0)? == sent.digest {
        true => Taken::Part,
        false => Taken::OtherPart,
    }))
}

/// A part that fits the set its request asks for.
#[derive(Debug, Clone, Copy)]
pub struct Part<'a> {
    pub index: i32,
    pub bytes: usize,
    pub products: &'a [i32],
    pub post: &'a Value,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Added {
    Kept,
    /// Another part has one of its products.
    Twice,
    /// The parts would be more than an answer may be.
    TooMuch,
}

pub async fn add(handler: &Handler<'_>, open: &Open, part: Part<'_>) -> Result<Added, Error> {
    let staged = handler
        .rows(STAGED, &[&open.request, &part.products])
        .await?;
    let staged = staged.first().ok_or(Error::State)?;
    if at(staged, 2)? {
        return Ok(Added::Twice);
    }
    let count = |of: usize| i32::try_from(of).map_err(|_| Error::State);
    let (bytes, products) = (count(part.bytes)?, count(part.products.len())?);
    if at::<i32>(staged, 0)? + bytes > MOST_BYTES
        || at::<i32>(staged, 1)? + products > MOST_PRODUCTS
    {
        return Ok(Added::TooMuch);
    }
    let binds: [&(dyn ToSql + Sync); 6] = [
        &open.request,
        &part.index,
        &open.digest,
        &bytes,
        &part.products,
        part.post,
    ];
    handler.run(KEEP, &binds).await?;
    Ok(Added::Kept)
}

/// A part that was kept, as the end has to name it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Stored {
    pub index: i32,
    pub digest: String,
    pub products: i32,
    pub observed_at: String,
}

pub async fn parts(handler: &Handler<'_>, open: &Open) -> Result<Vec<Stored>, Error> {
    let rows = handler.rows(PARTS, &[&open.request]).await?;
    let read = |row| {
        Ok(Stored {
            index: at(row, 0)?,
            digest: at(row, 1)?,
            products: at(row, 2)?,
            observed_at: at(row, 3)?,
        })
    };
    rows.iter().map(read).collect()
}

/// How an answer ends.
#[derive(Debug, Clone)]
pub enum End {
    /// So many products. For cards, those that no Item took.
    Products(usize, Option<Value>),
    /// None, for this reason.
    Failed(&'static str, Detail),
}

/// Closes a request with what is said of its answer, and ends its job. The products themselves are not kept
/// with it. Says what an operator is told of one that failed.
pub async fn settle(
    handler: &Handler<'_>,
    open: &Open,
    receipt: &Value,
    end: End,
) -> Result<Option<Closed>, Error> {
    let id = &open.job;
    let (count, unlinked) = match end {
        End::Products(count, unlinked) => {
            handler.run(DISCARD, &[&open.request]).await?;
            (count, unlinked)
        }
        End::Failed(code, detail) => {
            close_with(handler, open, receipt).await?;
            let closed = failed(handler, id, code, "extension-reported", detail).await?;
            return Ok(Some(closed));
        }
    };
    close_with(handler, open, receipt).await?;
    let mut outcome = outcome("imported", count, None);
    if let Some(unlinked) = unlinked {
        outcome["unlinkedProducts"] = unlinked;
    }
    let result = job::result(1, &[outcome]);
    let progress = job::progress((1, 1), None, Some("imported"), "completed");
    transition(handler, id, "completed", &progress, Some(&result), None).await?;
    Ok(None)
}

async fn close_with(handler: &Handler<'_>, open: &Open, receipt: &Value) -> Result<(), Error> {
    let binds: [&(dyn ToSql + Sync); 4] = [&open.job, &open.generation, &open.digest, receipt];
    handler.run(SETTLE, &binds).await.map(drop)
}
