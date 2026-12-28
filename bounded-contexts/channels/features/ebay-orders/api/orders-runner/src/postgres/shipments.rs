//! Telling eBay that orders shipped, with their tracking numbers (`read-model/shipped.ts`).
use super::{CLAIMED, Pass, clock, column, context, time};
use crate::{
    orders,
    provider::{self, Untold},
    shipped::{PATIENCE, Refusal, Shipment},
};
use chase_sets_channels_ebay::Environment;
use chase_sets_inventory_channel_sale_recorder::postgres::Stop;
use chase_sets_projection_runner::{
    postgres::{Error, Handler, append::Decided},
    time as clocks,
};
use chrono::{DateTime, Utc};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::time::Instant;

pub(crate) const CLAIM: &str = r#"WITH due AS (
       SELECT shipment.operation_id,binding.current_connection_id IS NOT NULL AS connected
       FROM channels_ebay_shipments shipment LEFT JOIN channels_ebay_seller_bindings binding
         ON binding.current_connection_id=shipment.connection_id AND binding.account_id=shipment.account_id
         AND binding.environment=$1
       WHERE shipment.due_at<=now() ORDER BY shipment.due_at,shipment.operation_id
       LIMIT 1 FOR UPDATE OF shipment SKIP LOCKED)
     UPDATE channels_ebay_shipments shipment SET due_at=date_trunc('milliseconds',now())+interval '3 minutes'
     FROM due WHERE shipment.operation_id=due.operation_id
     RETURNING shipment.operation_id AS "operationId",tenant_id AS "tenantId",account_id AS "accountId",
       connection_id AS "connectionId",package_id AS "packageId",record_id AS "recordId",order_id AS "orderId",
       label_reference AS "labelReference",attempt_key AS "attemptKey",carrier,tracking_number AS "trackingNumber",
       shipped_at AS "shippedAt",due_at AS "claimedUntil",failures,due.connected,lines,
       queued_at AS "queuedAt""#;
pub(crate) const FINISH: &str = "UPDATE channels_ebay_shipments SET due_at=NULL WHERE operation_id=$1 AND due_at=$2 RETURNING operation_id";
pub(crate) const POSTPONE: &str =
    "UPDATE channels_ebay_shipments SET failures=$3,due_at=now()+make_interval(secs=>$4)
     WHERE operation_id=$1 AND due_at=$2";
pub(crate) const REPORTED: &str = "channels.tracking-writeback.reported";
/// How long eBay may take over one shipment.
pub(crate) const TELLING: Duration = Duration::from_secs(20);

/// A package that is this worker's to tell eBay of, until another pass may take it over
/// (`EbayShipmentJob`).
struct Job {
    operation: String,
    tenant: String,
    account: String,
    connection: String,
    package: String,
    record: String,
    label: String,
    attempt: String,
    shipment: Shipment,
    claimed_until: DateTime<Utc>,
    failures: i32,
    /// The account that sold it is still the one connected.
    connected: bool,
    queued_at: i64,
}

/// Tells eBay of up to five shipments at once, as long as there is time
/// (`sendDueShipments`).
pub(super) async fn run(pass: &Pass<'_, '_>) {
    tokio::join!(send(pass), send(pass), send(pass), send(pass), send(pass));
}

async fn send(pass: &Pass<'_, '_>) {
    while pass.within(CLAIMED) {
        let environment = pass.ebay.environment();
        let claimed = pass
            .on(async |handler: &mut Handler<'_>| claim(handler, environment).await)
            .await;
        match claimed {
            Ok(Some(job)) => pass.note(&job.operation, turn(pass, &job).await),
            Ok(None) => return,
            Err(stop) => return pass.note("shipments", Err(stop)),
        }
    }
}

async fn claim(handler: &Handler<'_>, environment: Environment) -> Result<Option<Job>, Stop> {
    let rows = handler.rows(CLAIM, &[&environment.as_str()]).await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    Ok(Some(Job {
        operation: column(row, 0)?,
        tenant: column(row, 1)?,
        account: column(row, 2)?,
        connection: column(row, 3)?,
        package: column(row, 4)?,
        record: column(row, 5)?,
        label: column(row, 7)?,
        attempt: column(row, 8)?,
        shipment: Shipment {
            order: column(row, 6)?,
            carrier: column(row, 9)?,
            tracking: column(row, 10)?,
            shipped_at: time(row, 11)?,
            lines: column(row, 15)?,
        },
        claimed_until: column(row, 12)?,
        failures: column(row, 13)?,
        connected: column(row, 14)?,
        queued_at: time(row, 16)?,
    }))
}

/// Tells eBay of one shipment (`sendShipment`). False when that is to be tried again.
async fn turn(pass: &Pass<'_, '_>, job: &Job) -> Result<bool, Stop> {
    let refusal = match tell(pass, job).await? {
        Ok(()) => None,
        Err(Untold::Never(refusal)) => Some(refusal),
        Err(Untold::Later) if clock()? - job.queued_at > PATIENCE => Some(Refusal::Unavailable),
        Err(Untold::Later) => return postpone(pass, job).await,
    };
    finish(pass, job, refusal).await
}

async fn tell(pass: &Pass<'_, '_>, job: &Job) -> Result<Result<(), Untold>, Stop> {
    if !job.connected {
        return Ok(Err(Untold::Never(Refusal::NotConnected)));
    }
    if job.shipment.lines.as_array().is_none_or(Vec::is_empty) {
        return Ok(Err(Untold::Never(Refusal::OrderNotFound)));
    }
    let Some(token) = pass.token(&job.account, &job.connection).await? else {
        return Ok(Err(Untold::Later));
    };
    let until = Instant::now() + TELLING;
    let answer = provider::tell(pass.ebay, &token, &job.shipment);
    let answer = pass.asked(Some(until), answer).await;
    Ok(answer.unwrap_or(Err(Untold::Later)))
}

/// Leaves it for a later pass, unless one took it over (`postponeEbayShipment`).
async fn postpone(pass: &Pass<'_, '_>, job: &Job) -> Result<bool, Stop> {
    let failures = job.failures.saturating_add(1);
    let wait = orders::retry(failures) as f64 / 1000.0;
    pass.on(async |handler: &mut Handler<'_>| {
        handler
            .run(
                POSTPONE,
                &[&job.operation, &job.claimed_until, &failures, &wait],
            )
            .await?;
        Ok(false)
    })
    .await
}

/// Tells Fulfillment how it ended, unless a later pass took it over (`finishShipment`).
/// Where this is not kept, the next claim finds the tracking number on eBay and ends it.
async fn finish(pass: &Pass<'_, '_>, job: &Job, refusal: Option<Refusal>) -> Result<bool, Stop> {
    pass.settle(async |handler: &mut Handler<'_>| {
        let ours = handler
            .rows(FINISH, &[&job.operation, &job.claimed_until])
            .await?;
        if ours.is_empty() {
            return Ok(false);
        }
        let stream = format!("channels.tracking-writeback-{}", job.operation);
        let events = [Decided {
            kind: REPORTED,
            payload: reported(job, refusal)?,
        }];
        let context = context(&job.tenant, &job.account);
        handler.append(&context, &stream, 0, &events).await?;
        Ok(true)
    })
    .await
}

fn reported(job: &Job, refusal: Option<Refusal>) -> Result<Value, Error> {
    let now = clocks::iso(clock()?).ok_or(Error::State)?;
    let mut says = json!({
        "operationId": job.operation,
        "connectionId": job.connection,
        "sellerAccountId": job.account,
        "packageId": job.package,
        "recordId": job.record,
        "externalOrderReference": job.shipment.order,
        "labelReference": job.label,
        "attemptKey": job.attempt,
        "kind": "tracking",
        "state": if refusal.is_some() { "rejected" } else { "applied" },
        "occurredAt": now,
    });
    if let Some(refusal) = refusal {
        says["reason"] = refusal.as_str().into();
    }
    Ok(says)
}
