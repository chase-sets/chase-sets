use crate::{
    CATALOG, CATALOG_ORDER, LISTING, MARKETPLACE, MARKETPLACE_ORDER, OWNED_TABLES, PROJECTION,
    Plan, READ_EVIDENCE, Statement as Planned, Stop, TRUNCATE, Then, WRITE_EVIDENCE, catalog,
    listing_patch, listing_value, listings_topic, marketplace, photos, replacement, resolved,
};
use bytes::BytesMut;
use chase_sets_marketplace_offer_runner::postgres::emit_buyer_offers;
pub use chase_sets_projection_runner::postgres::{
    BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Error, GroupApplied, GroupRecovered,
    GroupRecovery, MemberPass, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{
        self, Handler, Projection,
        measures::{self, Publication},
        realtime::{self, Patch},
        row::node_row,
    },
    recovery::Reset,
};
use serde_json::{Map, Value};
use tokio_postgres::Row;
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

/// The key suffix the incumbent gives the offer patches of an account whose
/// Offers went away or came back.
const AWAY: &str = "-away";

/// Catalog, then Marketplace, under the group lease: each from its own source
/// endpoint, in that order. None means contention. The result is returned
/// only once the drain and the lease release are confirmed.
pub async fn run_group_fenced(
    catalog: Endpoint<'_>,
    marketplace: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Option<GroupApplied>, Error> {
    postgres::run_group_fenced(
        (Measures, Listings),
        &[catalog, marketplace],
        target,
        control,
        owner,
    )
    .await
}

/// One leased step of the group's truncating reset and replay over both
/// subscriptions (see the shared runner's `recover_group_fenced`).
pub async fn recover_group_fenced(
    catalog: Endpoint<'_>,
    marketplace: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<GroupRecovered>, Error> {
    postgres::recover_group_fenced(
        (Measures, Listings),
        &[catalog, marketplace],
        target,
        control,
        owner,
        request,
    )
    .await
}

/// An operator's retry of one blocked stream of the member whose checkpoint is
/// `checkpoint` (see the shared runner's `retry_group_fenced`).
pub async fn retry_group_fenced(
    catalog: Endpoint<'_>,
    marketplace: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    checkpoint: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_group_fenced(
        (Measures, Listings),
        &[catalog, marketplace],
        target,
        control,
        owner,
        checkpoint,
        stream,
    )
    .await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// One planned value sent in text format, as node-postgres sends every bind,
/// so PostgreSQL parses it for the placeholder's inferred type exactly as it
/// parses the incumbent's.
#[derive(Debug)]
struct TextBind<'a>(Option<&'a str>);

impl ToSql for TextBind<'_> {
    fn accepts(_: &Type) -> bool {
        true
    }
    fn encode_format(&self, _: &Type) -> Format {
        Format::Text
    }
    fn to_sql(&self, _: &Type, out: &mut BytesMut) -> Result<IsNull, DriverError> {
        Ok(match self.0 {
            None => IsNull::Yes,
            Some(text) => {
                out.extend_from_slice(text.as_bytes());
                IsNull::No
            }
        })
    }
    to_sql_checked!();
}

fn binds(planned: &Planned) -> Vec<TextBind<'_>> {
    planned
        .values
        .iter()
        .map(|v| TextBind(v.as_deref()))
        .collect()
}

/// Runs one planned statement and returns its rows.
async fn rows(handler: &Handler<'_>, planned: &Planned) -> Result<Vec<Row>, Error> {
    let stmt = handler.prepare(planned.sql).await?;
    if stmt.params().len() != planned.values.len() {
        return Err(Error::State);
    }
    let binds = binds(planned);
    let refs: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
    handler.query(&stmt, &refs).await
}

/// Runs one planned statement and returns its row count.
async fn count(handler: &Handler<'_>, planned: &Planned) -> Result<u64, Error> {
    let stmt = handler.prepare(planned.sql).await?;
    if stmt.params().len() != planned.values.len() {
        return Err(Error::State);
    }
    let binds = binds(planned);
    let refs: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
    handler.execute(&stmt, &refs).await
}

fn stopped(stop: Stop) -> Error {
    match stop {
        // A throw in the incumbent quarantines the stream on both sides.
        Stop::Poison(_) => Error::Handler,
        // A row the incumbent stalls on itself (a non-object payload) or
        // applies in a form this port does not build: stall the group rather
        // than quarantine its stream.
        Stop::Data | Stop::Coercion(_) | Stop::Spread => Error::State,
    }
}

/// The page as [`listing_value`] reads it, or `None` when there is none.
async fn load(handler: &Handler<'_>, listing: &str) -> Result<Option<Map<String, Value>>, Error> {
    let stmt = handler.prepare(LISTING).await?;
    match handler.query(&stmt, &[&listing]).await?.as_slice() {
        [] => Ok(None),
        [row] => Ok(Some(listing_value(node_row(row)?))),
        _ => Err(Error::State),
    }
}

/// `emitListingPatch`: the seller's listing as it now stands. A listing with
/// no page patches nothing.
async fn emit(handler: &Handler<'_>, row: &Fact, listing: &str) -> Result<(), Error> {
    let Some(value) = load(handler, listing).await? else {
        return Ok(());
    };
    let account = value
        .get("account_id")
        .and_then(Value::as_str)
        .ok_or(Error::State)?;
    let topic = listings_topic(account);
    let patch = listing_patch(&topic, value);
    realtime::record(
        handler,
        &Patch {
            source_global_position: row.position,
            projection_name: PROJECTION,
            patch_key: &format!("listing:{listing}"),
            topics: &[topic],
            recorded_at: &row.recorded_at,
            patch: &patch,
        },
    )
    .await
}

async fn apply(handler: &Handler<'_>, row: &Fact, plan: Plan) -> Result<(), Error> {
    let (statement, then) = match plan {
        Plan::Write { statement, then } => (statement, then),
        Plan::Photos { listing, at, edit } => {
            let read = Planned {
                sql: READ_EVIDENCE,
                values: vec![Some(listing.clone())],
            };
            let stored = match rows(handler, &read).await?.first() {
                Some(page) => node_row(page)?.remove("evidence").ok_or(Error::State)?,
                None => return Err(Error::Handler),
            };
            let write = Planned {
                sql: WRITE_EVIDENCE,
                values: vec![
                    Some(listing.clone()),
                    Some(photos::edit(&stored, &edit).map_err(stopped)?),
                    Some(at),
                ],
            };
            count(handler, &write).await?;
            return emit(handler, row, &listing).await;
        }
    };
    match then {
        Then::Nothing => count(handler, &statement).await.map(drop),
        Then::Patch(listing) => {
            count(handler, &statement).await?;
            // The page's key is not null, so PostgreSQL refused a missing id.
            emit(handler, row, &listing.ok_or(Error::State)?).await
        }
        Then::PatchUpdated(listing) => {
            if count(handler, &statement).await? == 0 {
                return Err(Error::Handler);
            }
            emit(handler, row, &listing).await
        }
        Then::PatchPriced(listing) => {
            if count(handler, &statement).await? > 0 {
                return emit(handler, row, &listing).await;
            }
            match load(handler, &listing).await? {
                Some(_) => Ok(()),
                None => Err(Error::Handler),
            }
        }
        Then::PatchOffers(account) => {
            if rows(handler, &statement).await?.is_empty() {
                return Ok(());
            }
            emit_buyer_offers(handler, row, &account.ok_or(Error::State)?, AWAY).await
        }
    }
}

/// Catalog's Product Measure facts: the shared staging under this
/// subscription's checkpoint key, around the incumbent's replacement.
struct Measures;
impl Projection for Measures {
    const REPLAY: Replay = CATALOG;
    const ORDER: u32 = CATALOG_ORDER;
    // context.json: the group resets by truncating its owned tables, which the
    // first member runs for the group after clearing its staged measure parts,
    // as Marketplace's composition root does.
    const RESET: Option<Reset> = Some(Reset::TruncateOwnedTables);
    async fn reset(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
        measures::reset(handler, CATALOG.checkpoint).await?;
        postgres::truncate_owned_tables(handler, TRUNCATE, OWNED_TABLES).await
    }
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        if !catalog(row).map_err(stopped)? {
            return Ok(());
        }
        let replace = match measures::apply(handler, CATALOG.checkpoint, row).await? {
            Some(Publication::Staged) => return Ok(()),
            Some(Publication::Completed {
                catalog_item_id,
                products,
            }) => replacement(Some(catalog_item_id), Some(&products), &row.recorded_at),
            Some(Publication::Resolved) => {
                let Value::Object(data) = &row.payload else {
                    return Err(Error::State);
                };
                resolved(data, &row.recorded_at).map_err(stopped)?
            }
            None => return Err(Error::State),
        };
        for updated in rows(handler, &replace).await? {
            let listing: String = updated.try_get(0).map_err(|_| Error::State)?;
            Box::pin(emit(handler, row, &listing)).await?;
        }
        Ok(())
    }
    fn leaves(&self, event: &Fact, next: &Fact) -> bool {
        measures::leaves(event, next)
    }
}

struct Listings;
impl Projection for Listings {
    const REPLAY: Replay = MARKETPLACE;
    const ORDER: u32 = MARKETPLACE_ORDER;
    const RESET: Option<Reset> = Some(Reset::TruncateOwnedTables);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        match marketplace(row).map_err(stopped)? {
            // Boxed: inline, the nested futures pass the compiler's depth limit.
            Some(plan) => Box::pin(apply(handler, row, plan)).await,
            None => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("2026-12-01"));
        assert!(matches!(bind.encode_format(&Type::DATE), Format::Text));
        assert!(matches!(bind.to_sql(&Type::DATE, &mut out), Ok(IsNull::No)));
        assert_eq!(&out[..], b"2026-12-01");
        assert!(matches!(
            TextBind(None).to_sql(&Type::NUMERIC, &mut out),
            Ok(IsNull::Yes)
        ));
        assert!(TextBind::accepts(&Type::BOOL));
        assert!(TextBind::accepts(&Type::JSONB));
    }

    #[test]
    fn an_unbuilt_shape_stalls_and_a_throw_quarantines() {
        for stall in [Stop::Data, Stop::Coercion("priceAmount"), Stop::Spread] {
            assert!(matches!(stopped(stall), Error::State));
        }
        assert!(matches!(stopped(Stop::Poison("evidence")), Error::Handler));
    }

    /// The Catalog member's types are exactly the shared staging's three.
    #[test]
    fn the_catalog_types_are_the_measure_facts() {
        assert_eq!(
            crate::CATALOG_EVENT_TYPES,
            [
                measures::RESOLVED,
                measures::PART_RECORDED,
                measures::COMPLETED
            ]
        );
    }
}
