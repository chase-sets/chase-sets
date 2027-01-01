use crate::{
    CATALOG, CATALOG_ORDER, MARKETPLACE, MARKETPLACE_ORDER, ORDERING, ORDERING_ORDER, OWNED_TABLES,
    Plan, READ_EVIDENCE, RECOMPUTE, Statement as Planned, Stop, TRUNCATE, Then, WRITE_EVIDENCE,
    catalog, edit, marketplace, ordering, replacement, resolved,
};
use bytes::BytesMut;
pub use chase_sets_projection_runner::postgres::{
    BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Error, GroupApplied, GroupRecovered,
    GroupRecovery, MemberPass, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{
        self, Handler, Projection,
        measures::{self, Publication},
    },
    recovery::Reset,
};
use serde_json::Value;
use tokio_postgres::Row;
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

/// Catalog, Marketplace, then Ordering under the group lease: each from its
/// own source endpoint, in that order. None means contention. The result is
/// returned only once the drain and the lease release are confirmed.
pub async fn run_group_fenced(
    catalog: Endpoint<'_>,
    marketplace: Endpoint<'_>,
    ordering: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Option<GroupApplied>, Error> {
    postgres::run_group_fenced(
        (Measures, Listings, Capacity),
        &[catalog, marketplace, ordering],
        target,
        control,
        owner,
    )
    .await
}

/// One leased step of the group's truncating reset and replay over all three
/// subscriptions (see the shared runner's `recover_group_fenced`).
pub async fn recover_group_fenced(
    catalog: Endpoint<'_>,
    marketplace: Endpoint<'_>,
    ordering: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<GroupRecovered>, Error> {
    postgres::recover_group_fenced(
        (Measures, Listings, Capacity),
        &[catalog, marketplace, ordering],
        target,
        control,
        owner,
        request,
    )
    .await
}

/// An operator's retry of one blocked stream of the member whose checkpoint is
/// `checkpoint` (see the shared runner's `retry_group_fenced`).
#[allow(clippy::too_many_arguments)]
pub async fn retry_group_fenced(
    catalog: Endpoint<'_>,
    marketplace: Endpoint<'_>,
    ordering: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    checkpoint: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_group_fenced(
        (Measures, Listings, Capacity),
        &[catalog, marketplace, ordering],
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

/// Runs one planned statement and returns its rows (none for a statement
/// without RETURNING).
async fn run(handler: &Handler<'_>, planned: &Planned) -> Result<Vec<Row>, Error> {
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

/// Runs one planned write whose answer nothing here reads.
async fn write(handler: &Handler<'_>, planned: &Planned) -> Result<(), Error> {
    let stmt = handler.prepare(planned.sql).await?;
    if stmt.params().len() != planned.values.len() {
        return Err(Error::State);
    }
    let binds = binds(planned);
    let refs: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
    handler.write(&stmt, &refs).await
}

fn stopped(stop: Stop) -> Error {
    match stop {
        // A throw in the incumbent quarantines the stream on both sides.
        Stop::Poison(_) => Error::Handler,
        // A row the incumbent stalls on itself (a non-object payload) or
        // applies in a form this port does not build: stall the group rather
        // than quarantine its stream.
        Stop::Data | Stop::ArrayBind(_) | Stop::ObjectBind(_) | Stop::Spread => Error::State,
    }
}

fn recompute(item: Option<String>) -> Planned {
    Planned {
        sql: RECOMPUTE,
        values: vec![item],
    }
}

async fn apply(handler: &Handler<'_>, plan: Result<Option<Plan>, Stop>) -> Result<(), Error> {
    match plan.map_err(stopped)? {
        None => Ok(()),
        Some(Plan::Write { statements, then }) => {
            let Some((last, first)) = statements.split_last() else {
                return Err(Error::State);
            };
            for statement in first {
                run(handler, statement).await?;
            }
            match then {
                Then::Nothing => run(handler, last).await.map(drop),
                Then::Recompute(item) => {
                    run(handler, last).await?;
                    run(handler, &recompute(item)).await.map(drop)
                }
                Then::RecomputeReturned => {
                    let rows = run(handler, last).await?;
                    let item = match rows.first() {
                        // `RETURNING inventory_item_id`, a nullable text column.
                        Some(row) => row
                            .try_get::<_, Option<String>>(0)
                            .map_err(|_| Error::State)?,
                        None => None,
                    };
                    match item.filter(|i| !i.is_empty()) {
                        Some(item) => run(handler, &recompute(Some(item))).await.map(drop),
                        None => Ok(()),
                    }
                }
                Then::Latched(follow) => {
                    if count(handler, last).await? == 1 {
                        run(handler, &follow).await?;
                    }
                    Ok(())
                }
            }
        }
        Some(Plan::Evidence {
            listing,
            at,
            edit: change,
        }) => {
            let read = Planned {
                sql: READ_EVIDENCE,
                values: vec![Some(listing.clone())],
            };
            let rows = run(handler, &read).await?;
            let stored = match rows.first() {
                Some(row) => row.try_get::<_, Value>(0).map_err(|_| Error::State)?,
                None => Value::Null,
            };
            let text = edit(&stored, &change).map_err(stopped)?;
            let write = Planned {
                sql: WRITE_EVIDENCE,
                values: vec![Some(listing), Some(text), at],
            };
            run(handler, &write).await.map(drop)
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
    // as withCheckoutProductMeasurePublicationReset does.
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
        write(handler, &replace).await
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
        apply(handler, marketplace(row)).await
    }
}

struct Capacity;
impl Projection for Capacity {
    const REPLAY: Replay = ORDERING;
    const ORDER: u32 = ORDERING_ORDER;
    const RESET: Option<Reset> = Some(Reset::TruncateOwnedTables);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        apply(handler, ordering(row)).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("[{\"a\":1}]"));
        assert!(matches!(bind.encode_format(&Type::JSONB), Format::Text));
        assert!(matches!(
            bind.to_sql(&Type::JSONB, &mut out),
            Ok(IsNull::No)
        ));
        assert_eq!(&out[..], b"[{\"a\":1}]");
        assert!(matches!(
            TextBind(None).to_sql(&Type::INT4, &mut out),
            Ok(IsNull::Yes)
        ));
        assert!(TextBind::accepts(&Type::NUMERIC));
        assert!(TextBind::accepts(&Type::TIMESTAMPTZ));
    }

    /// The Catalog member's types are exactly the shared staging's three.
    #[test]
    fn the_catalog_types_are_the_measure_facts() {
        let mut shared = [
            measures::RESOLVED,
            measures::PART_RECORDED,
            measures::COMPLETED,
        ];
        let mut ours = crate::CATALOG_EVENT_TYPES;
        shared.sort_unstable();
        ours.sort_unstable();
        assert_eq!(ours, shared);
    }
}
