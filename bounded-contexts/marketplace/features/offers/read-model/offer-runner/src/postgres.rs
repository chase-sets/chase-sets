use crate::matches::{
    self, BUYER_OFFERS_PAGE, BUYER_OFFERS_SQL, MATCHES_SQL, OFFER_SQL, SELLERS_SQL,
};
use crate::{OWNED_TABLES, PROJECTION, REPLAY, STREAM_PREFIXES, Statement, Stop, TRUNCATE, plan};
use bytes::BytesMut;
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{
        self, Handler, Projection,
        realtime::{self, Patch},
        row::node_row,
    },
    recovery::Reset,
};
use serde_json::{Map, Value};
use std::collections::HashMap;
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(Offers, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Offers, endpoints, owner).await
}

/// One leased step of the group's truncating reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(Offers, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(Offers, endpoints, owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// One planned value sent in text format, as node-postgres sends every bind,
/// so PostgreSQL parses it for the placeholder's inferred type exactly as it
/// parses the incumbent's.
#[derive(Debug)]
struct TextBind<'a>(Option<&'a str>);

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        [
            Type::TEXT,
            Type::JSONB,
            Type::TIMESTAMPTZ,
            Type::INT4,
            Type::NUMERIC,
        ]
        .contains(ty)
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

/// A shape this port does not build stalls the group; where the incumbent
/// handler throws, the stream is quarantined as it is there.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Data | Stop::Coercion(_) => Error::State,
        Stop::Throw => Error::Handler,
    }
}

struct Offers;
impl Projection for Offers {
    const REPLAY: Replay = REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    // context.json: the group resets by truncating its owned tables.
    const RESET: Option<Reset> = Some(Reset::TruncateOwnedTables);
    async fn reset(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
        postgres::truncate_owned_tables(handler, TRUNCATE, OWNED_TABLES).await
    }
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(plan) = plan(row).map_err(stopped)? else {
            return Ok(());
        };
        for statement in &plan.statements {
            run(handler, statement).await?;
        }
        match &plan.patched {
            // Boxed: inline, the nested futures pass the compiler's depth limit.
            Some(offer_id) => Box::pin(emit(handler, row, offer_id, "")).await,
            None => Ok(()),
        }
    }
}

/// Runs the planned statement in the pass's transaction.
async fn run(handler: &mut Handler<'_>, planned: &Statement) -> Result<(), Error> {
    let stmt = handler.prepare(planned.sql).await?;
    if stmt.params().len() != planned.values.len() || !stmt.params().iter().all(TextBind::accepts) {
        return Err(Error::State);
    }
    let binds: Vec<TextBind<'_>> = planned
        .values
        .iter()
        .map(|v| TextBind(v.as_deref()))
        .collect();
    let refs: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
    handler.query(&stmt, &refs).await.map(drop)
}

fn text(row: &Map<String, Value>, column: &str) -> Result<String, Error> {
    row.get(column)
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or(Error::State)
}

async fn record(
    handler: &Handler<'_>,
    row: &Fact,
    patch_key: &str,
    topic: String,
    patch: Value,
) -> Result<(), Error> {
    realtime::record(
        handler,
        &Patch {
            source_global_position: row.position,
            projection_name: PROJECTION,
            patch_key,
            topics: &[topic],
            recorded_at: &row.recorded_at,
            patch: &patch,
        },
    )
    .await
}

/// `emitBuyerAccountOfferMatchPatches`: the patches of every submitted offer
/// of the buyer, in pages of 100, for a fact of another projection that changes
/// whether those offers match. They are recorded as this projection's at the
/// caller's fact, with `suffix` in their keys.
pub async fn emit_buyer_offers(
    handler: &Handler<'_>,
    row: &Fact,
    buyer: &str,
    suffix: &str,
) -> Result<(), Error> {
    let mut cursor = String::new();
    loop {
        let stmt = handler.prepare(BUYER_OFFERS_SQL).await?;
        let page = handler.query(&stmt, &[&buyer, &cursor]).await?;
        for offer in &page {
            cursor = offer.try_get(0).map_err(|_| Error::State)?;
            Box::pin(emit(handler, row, &cursor, suffix)).await?;
        }
        if page.len() < BUYER_OFFERS_PAGE {
            return Ok(());
        }
    }
}

/// `emitOfferPatch`: the buyer's offer as it now stands, then each interested
/// seller's Match or its removal. An offer with no page patches nothing.
async fn emit(
    handler: &Handler<'_>,
    row: &Fact,
    offer_id: &str,
    suffix: &str,
) -> Result<(), Error> {
    let stmt = handler.prepare(OFFER_SQL).await?;
    let rows = handler.query(&stmt, &[&offer_id]).await?;
    let offer = match rows.as_slice() {
        [] => return Ok(()),
        [offer] => node_row(offer)?,
        _ => return Err(Error::State),
    };
    let product = text(&offer, "product_id")?;
    let accepted = offer
        .get("accepted_seller_account_id")
        .and_then(Value::as_str)
        .filter(|account| !account.is_empty())
        .map(str::to_owned);
    let topic = matches::offers_topic(&text(&offer, "buyer_account_id")?);
    let value = matches::submitted_offer(offer).map_err(stopped)?;
    let patch = matches::submitted_patch(&topic, offer_id, value);
    let key = format!("offer{suffix}:{offer_id}");
    record(handler, row, &key, topic, patch).await?;

    let stmt = handler.prepare(SELLERS_SQL).await?;
    let mut sellers = handler
        .query(&stmt, &[&product])
        .await?
        .iter()
        .map(|row| row.try_get::<_, String>(0).map_err(|_| Error::State))
        .collect::<Result<Vec<_>, _>>()?;
    if let Some(accepted) = accepted.filter(|account| !sellers.contains(account)) {
        sellers.push(accepted);
    }
    // The incumbent asks for no Matches when no seller is interested.
    if sellers.is_empty() {
        return Ok(());
    }
    let stmt = handler.prepare(MATCHES_SQL).await?;
    let mut found = HashMap::new();
    for row in handler.query(&stmt, &[&offer_id, &sellers]).await? {
        let row = node_row(&row)?;
        let seller = text(&row, "seller_account_id")?;
        found.insert(seller, matches::offer_match(row).map_err(stopped)?);
    }
    for seller in &sellers {
        let topic = matches::matches_topic(seller);
        let patch = matches::match_patch(&topic, offer_id, found.remove(seller));
        let key = format!("offer-match{suffix}:{offer_id}:{seller}");
        record(handler, row, &key, topic, patch).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("id_1"));
        assert!(matches!(bind.encode_format(&Type::TEXT), Format::Text));
        assert!(matches!(bind.to_sql(&Type::TEXT, &mut out), Ok(IsNull::No)));
        assert_eq!(&out[..], b"id_1");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        for ty in [
            Type::TEXT,
            Type::JSONB,
            Type::TIMESTAMPTZ,
            Type::INT4,
            Type::NUMERIC,
        ] {
            assert!(TextBind::accepts(&ty));
        }
        for ty in [Type::BOOL, Type::INT8, Type::JSON, Type::TEXT_ARRAY] {
            assert!(!TextBind::accepts(&ty));
        }
    }

    #[test]
    fn an_unbuilt_shape_stalls_and_a_throw_quarantines() {
        for stall in [Stop::Data, Stop::Coercion("priceAmount")] {
            assert!(matches!(stopped(stall), Error::State));
        }
        assert!(matches!(stopped(Stop::Throw), Error::Handler));
    }
}
