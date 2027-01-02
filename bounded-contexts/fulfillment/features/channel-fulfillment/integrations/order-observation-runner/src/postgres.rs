use crate::{Author, Decision, REPLAY, Reads, Stop, Stored};
use chase_sets_fulfillment_channel_record_runner::postgres as channel_records;
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{
        self, Audit, Handler, Projection,
        append::{self, Context, Decided},
    },
    recovery::Reset,
};
use serde_json::{Map, Value};

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(OrderObservations, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(OrderObservations, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(OrderObservations, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(OrderObservations, endpoints, owner, stream).await
}

fn stopped(stop: Stop) -> Error {
    match stop {
        // The incumbent stalls on the first itself, and this port does not
        // build JavaScript's text for the second.
        Stop::Data | Stop::Coercion(_) => Error::State,
        // The incumbent's dependency wait: the group retries the fact.
        Stop::Waiting => Error::Source,
        Stop::Poison => Error::Handler,
    }
}

/// The tenant and account of each of the record's facts, in order.
const AUTHORS: &str = "SELECT tenant_id, for_account_id FROM event_store_events \
    WHERE stream_id = $1 ORDER BY stream_version";

/// `getActivePostagePolicy` at the time it is asked.
const POLICY: &str = "SELECT payload FROM ordering_postage_policy_pages WHERE status = 'active' \
    AND effective_from <= $1::text::timestamptz \
    AND (effective_until IS NULL OR effective_until > $1::text::timestamptz) \
    ORDER BY activated_at DESC NULLS LAST, updated_at DESC LIMIT 1";
/// `listResolvedProductMeasuresByProductIds`: each product from its item's one row, whose id is what the
/// product's id has before its first `::`. A product the row does not list has no measure.
const MEASURES: &str = "SELECT requested.product_id, \
    CASE WHEN jsonb_typeof(shared.measure) = 'object' \
    THEN shared.measure || jsonb_build_object(\
    'productId', requested.product_id, 'selectedOptions', listed.product -> 1) \
    ELSE nullif(shared.measure, 'null'::jsonb) END AS measure_snapshot \
    FROM (SELECT DISTINCT unnest($1::text[]) AS product_id) AS requested \
    JOIN catalog_item_product_measures AS kept \
    ON kept.catalog_item_id = split_part(requested.product_id, '::', 1) \
    CROSS JOIN LATERAL (SELECT kept.products -> requested.product_id AS product OFFSET 0) AS listed \
    CROSS JOIN LATERAL (SELECT kept.measures -> (listed.product ->> 0)::int AS measure OFFSET 0) AS shared \
    WHERE listed.product IS NOT NULL";
/// `getStorageLocation` of each location. A blank account asks for any.
const ORIGINS: &str = "SELECT storage_location_id, ship_from_address FROM inventory_storage_locations \
    WHERE storage_location_id = ANY($1::text[]) AND ($2::text = '' OR account_id = $2::text)";

/// The record's whole stream. The incumbent calls a read that fails transient,
/// so its group retries the fact, and lets a gap in the versions quarantine.
async fn history(handler: &Handler<'_>, stream: &str) -> Result<Vec<Stored>, Error> {
    let facts = handler.stored_stream(stream).await?;
    if facts.is_empty() {
        return Ok(Vec::new());
    }
    let statement = handler.prepare(AUTHORS).await?;
    let authors = handler.query(&statement, &[&stream]).await?;
    if authors.len() != facts.len() {
        // The stream moved between the two reads.
        return Err(Error::Source);
    }
    let read = |(fact, row): (Fact, _)| {
        let row: tokio_postgres::Row = row;
        Ok(Stored {
            fact,
            tenant: row.try_get(0).map_err(|_| Error::State)?,
            account: row.try_get(1).map_err(|_| Error::State)?,
        })
    };
    facts.into_iter().zip(authors).map(read).collect()
}

/// The applied acceptance's own stream up to it, which holds its order's parts.
async fn reported(handler: &Handler<'_>) -> Result<Vec<Stored>, Error> {
    let facts = handler.source_prefix().await?;
    let audits = handler.source_audits().await?;
    if audits.len() != facts.len() {
        // The stream moved between the two reads.
        return Err(Error::Source);
    }
    let pair = |(fact, audit): (Fact, Audit)| Stored {
        fact,
        tenant: audit.tenant_id,
        account: audit.for_account_id,
    };
    Ok(facts.into_iter().zip(audits).map(pair).collect())
}

/// What the package plan needs of Ordering, Catalog and Inventory.
async fn reads(handler: &Handler<'_>, data: &Map<String, Value>) -> Result<Reads, Error> {
    let products = crate::products(data).map_err(stopped)?;
    let locations = crate::distinct(data, "storageLocationId").map_err(stopped)?;
    let account = data["accountId"].as_str().ok_or(Error::State)?;
    let at = append::now()?;
    let policy = handler
        .read_context("ordering", async |ordering| {
            let rows = ordering.rows(POLICY, &[&at]).await?;
            let policy = rows.first().map(|row| row.try_get(0)).transpose();
            policy.map_err(|_| Error::Source)
        })
        .await?;
    let mut reads = Reads {
        policy,
        ..Reads::default()
    };
    // An order whose cards are linked to no product still ships from somewhere.
    if !products.is_empty() {
        reads.measures = handler
            .read_context("catalog", async |catalog| {
                pairs(&catalog.rows(MEASURES, &[&products]).await?)
            })
            .await?;
    }
    if !locations.is_empty() {
        reads.origins = handler
            .read_context("inventory", async |inventory| {
                pairs(&inventory.rows(ORIGINS, &[&locations, &account]).await?)
            })
            .await?;
    }
    Ok(reads)
}

fn pairs<T: for<'r> tokio_postgres::types::FromSql<'r>>(
    rows: &[tokio_postgres::Row],
) -> Result<Vec<(String, T)>, Error> {
    let pair = |row: &tokio_postgres::Row| Ok((row.try_get(0)?, row.try_get(1)?));
    rows.iter()
        .map(pair)
        .collect::<Result<_, tokio_postgres::Error>>()
        .map_err(|_| Error::Source)
}

/// Public so the host's registry reads that this group signals.
pub struct OrderObservations;
impl Projection for OrderObservations {
    const REPLAY: Replay = REPLAY;
    // context.json: replay-only. A replay finds each record as its facts left
    // it and appends nothing.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    // The incumbent registers a projection whose handler appends, not a
    // reaction, so its ledger records no output position.
    const SIGNALS: bool = true;
    const READS: &'static [&'static str] = &["ordering", "catalog", "inventory"];
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(data) = crate::observation(row).map_err(stopped)? else {
            return Ok(());
        };
        let whole;
        let data = if crate::in_parts(row, data) {
            whole = crate::whole_order(data, &reported(handler).await?).map_err(stopped)?;
            &whole
        } else {
            data
        };
        let stream = format!("{}{}", crate::STREAM, crate::record_id(data));
        let history = history(handler, &stream).await?;
        let observed = handler.source_audit().await?;
        let author = Author {
            tenant: &observed.tenant_id,
            account: &observed.for_account_id,
        };
        let events = match crate::decide(row, data, author, &history).map_err(stopped)? {
            Decision::Nothing => return Ok(()),
            Decision::Append(kind, payload) => vec![(kind, payload)],
            Decision::Create => {
                let reads = reads(handler, data).await?;
                crate::creation(crate::record(data, &reads).map_err(stopped)?)
            }
        };
        let events: Vec<Decided> = events
            .into_iter()
            .map(|(kind, payload)| Decided { kind, payload })
            .collect();
        // The record keeps the tenant and account it began with. The
        // incumbent passes no trace on.
        let first = history.first();
        let context = Context {
            audit: Audit {
                performed_by_user_id: observed.performed_by_user_id,
                for_account_id: first.map_or(observed.for_account_id, |f| f.account.clone()),
                tenant_id: first.map_or(observed.tenant_id, |f| f.tenant.clone()),
            },
            trace_id: None,
            span_id: None,
            parent_span_id: None,
            trace_state: None,
        };
        let loaded = history.last().map_or(0, |event| event.fact.version);
        handler.append(&context, &stream, loaded, &events).await?;
        // The incumbent's append runs the channel record projector in its own
        // transaction, so the record can be packed as soon as it exists.
        for event in &events {
            channel_records::project(
                handler,
                event.kind,
                &event.payload,
                &context.audit.tenant_id,
            )
            .await?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        assert!(matches!(stopped(Stop::Waiting), Error::Source));
        for stall in [Stop::Data, Stop::Coercion("status")] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }

    #[test]
    fn it_signals_and_names_what_it_reads() {
        const { assert!(OrderObservations::SIGNALS && !OrderObservations::REACTION) }
        assert!(OrderObservations::STREAM_PREFIXES.is_empty());
        assert_eq!(
            OrderObservations::READS,
            ["ordering", "catalog", "inventory"]
        );
    }
}
