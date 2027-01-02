use crate::{
    CHECKPOINT, ITEM_INSERT_SQL, REPLAY, Replacement, STREAM_PREFIXES, Stop, replacement,
    subscribed,
};
use bytes::BytesMut;
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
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
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(Measures, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Measures, endpoints, owner).await
}

/// One leased step of the group's reset and replay (see the shared runner's
/// `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(Measures, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(Measures, endpoints, owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// The placeholders `ITEM_INSERT_SQL` names: the item and the products.
const ITEM_INSERT_PARAMS: [Type; 2] = [Type::TEXT, Type::JSONB];

/// One planned value sent in text format, as node-postgres sends every bind,
/// so PostgreSQL parses it for the placeholder's inferred type exactly as it
/// parses the incumbent's.
#[derive(Debug)]
struct TextBind<'a>(Option<&'a str>);

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        matches!(*ty, Type::TEXT | Type::JSONB)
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

/// A throw in the incumbent quarantines the stream on both sides. A row the
/// incumbent's page read refuses itself, or one this port does not build,
/// stalls the group.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison(_) => Error::Handler,
        Stop::Data | Stop::ArrayBind(_) | Stop::ObjectBind(_) => Error::State,
    }
}

/// Writes the item's one row, refusing a placeholder of another type.
async fn write(handler: &mut Handler<'_>, planned: &Replacement) -> Result<(), Error> {
    let stmt = handler.prepare(ITEM_INSERT_SQL).await?;
    if stmt.params() != ITEM_INSERT_PARAMS {
        return Err(Error::State);
    }
    let item = TextBind(planned.item.as_deref());
    let products = TextBind(Some(&planned.products));
    handler.write(&stmt, &[&item, &products]).await
}

struct Measures;
impl Projection for Measures {
    const REPLAY: Replay = REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    // Catalog's code-defined group owns no tables and declares no reset
    // strategy, so a rebuild keeps the resolved rows and replays over them,
    // settling as replay-only does. Its own reset clears only this
    // subscription's staged Product Measure parts.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn reset(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
        measures::reset(handler, CHECKPOINT).await
    }
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        if !subscribed(row).map_err(stopped)? {
            return Ok(());
        }
        let planned = match measures::apply(handler, CHECKPOINT, row).await? {
            Some(Publication::Staged) => return Ok(()),
            // `{ ...event, data: { catalogItemId, products } }`.
            Some(Publication::Completed {
                catalog_item_id,
                products,
            }) => replacement(Some(&Value::String(catalog_item_id)), Some(&products)),
            // The fact's own payload, after its staged parts are purged.
            Some(Publication::Resolved) => {
                let Value::Object(data) = &row.payload else {
                    return Err(Error::State);
                };
                replacement(data.get("catalogItemId"), data.get("products"))
            }
            None => return Err(Error::State),
        }
        .map_err(stopped)?;
        write(handler, &planned).await
    }
    fn leaves(&self, event: &Fact, next: &Fact) -> bool {
        measures::leaves(event, next)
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
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        assert!(!TextBind::accepts(&Type::INT4));
    }

    /// The subscription's types are exactly the shared staging's three.
    #[test]
    fn the_types_are_the_measure_facts() {
        let mut shared = [
            measures::RESOLVED,
            measures::PART_RECORDED,
            measures::COMPLETED,
        ];
        let mut ours = crate::EVENT_TYPES;
        shared.sort_unstable();
        ours.sort_unstable();
        assert_eq!(ours, shared);
    }

    #[test]
    fn only_a_poisoning_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison("x")), Error::Handler));
        for stall in [Stop::Data, Stop::ArrayBind("key"), Stop::ObjectBind("key")] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }
}
