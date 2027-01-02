//! A change the seller's extension found already made (`../../../listings-in-place.ts`). Once the newest Live export
//! shows it too, it is done without an upload, so that a later edit on TCGplayer is the seller's to decide.
use super::settles::{Outcomes, terminalize};
use super::{Bind, Operation, count, number, required, rows, text};
use crate::settle::{Link, Terminal};
use crate::sql;
use chase_sets_channels_live_export_snapshot_runner::{
    links,
    shown::{Live, shows},
};
use chase_sets_projection_runner::postgres::{Error, Handler};
use serde_json::json;

/// `stagedLiveBasisMaxAgeSeconds`
pub(crate) const OLDEST_SECONDS: i64 = 25_200;
/// `stagedLiveBasisFutureSkewSeconds`: how far an extension's clock, which dates its exports, may run ahead.
pub(crate) const SKEW_SECONDS: i64 = 300;

/// The export that shows what a change asks for.
struct Evidence {
    snapshot: String,
    external: String,
    captured: String,
}

/// Ends the change as made where the newest export shows it and its link takes that. Otherwise nothing is written.
pub(super) async fn settle(
    handler: &mut Handler<'_>,
    outcomes: &mut impl Outcomes,
    operation: &Operation,
    at: &str,
) -> Result<bool, Error> {
    let Some(evidence) = shown(handler, operation, at).await? else {
        return Ok(false);
    };
    let result = json!({ "kind": "succeeded", "externalListingId": evidence.external });
    let link = outcomes.record(handler, operation, &result).await?;
    if link != Link::Applied {
        return Ok(false);
    }
    let done = Terminal {
        succeeded: true,
        reason: None,
        rejection: None,
    };
    terminalize(handler, operation, &done, link, at).await?;
    let binds = [
        Bind::text(&operation.operation_id),
        Bind::text(evidence.snapshot),
        Bind::text(evidence.external),
        Bind::text(evidence.captured),
    ];
    count(handler, sql::FOUND_IN_PLACE, &binds).await?;
    Ok(true)
}

/// `readInPlaceEvidence`. It compares what the change asks for, not the lower quantity it may have gone out with.
async fn shown(
    handler: &Handler<'_>,
    operation: &Operation,
    at: &str,
) -> Result<Option<Evidence>, Error> {
    let of = [
        Bind::text(&operation.connection_id),
        Bind::text(&operation.channel_listing_id),
    ];
    let link = rows(handler, sql::IDENTITY, &of).await?;
    let external = match link.first() {
        Some(link) => text(link, "external_listing_id")?,
        None => None,
    };
    let Some(external) = external else {
        return Ok(None);
    };
    let Some((key, condition)) = links::parse(&external) else {
        return Ok(None);
    };
    let [connection, listing] = of;
    let binds = [
        connection,
        listing,
        Bind::text(key),
        Bind::text(condition.unwrap_or_default()),
        Bind::text(at),
        Bind::int(OLDEST_SECONDS),
        Bind::int(SKEW_SECONDS),
    ];
    let found = rows(handler, sql::IN_PLACE, &binds).await?;
    let Some(row) = found.first() else {
        return Ok(None);
    };
    let units = |name: &str| i32::try_from(number(row, name)?).map_err(|_| Error::State);
    let live = Live {
        quantity: units("total_quantity")?,
        delta: units("pending_quantity_delta")?,
        minor: match row.get("price_amount_minor") {
            Some(serde_json::Value::Null) => None,
            _ => Some(number(row, "price_amount_minor")?),
        },
        currency: required(row, "currency")?,
    };
    let is_shown = shows(&operation.payload, &live).ok_or(Error::Handler)?;
    Ok(match is_shown {
        true => Some(Evidence {
            snapshot: required(row, "snapshot_id")?,
            captured: required(row, "captured_at")?,
            external,
        }),
        false => None,
    })
}
