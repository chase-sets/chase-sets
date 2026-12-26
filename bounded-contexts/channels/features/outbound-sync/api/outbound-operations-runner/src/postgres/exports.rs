//! `scheduleDueLiveExports`: the due connections in one read, then each in a
//! transaction of its own, as there.
use super::held::{self, Cutover};
use super::{Bind, CHANNELS, HealthHold, count, number, required, rows, time};
use crate::admission::{Admission, admission};
use crate::holds::reads_admitted;
use crate::live_export::{DUE_PER_PASS, Export, Scan, Schedule, fits_lease, next};
use crate::sql;
use chase_sets_channels_live_export_snapshot_runner::policy::{self, Exports};
use chase_sets_projection_runner::postgres::{Error, Handler, steps::Steps};
use serde_json::{Map, Value};
use std::time::Duration;

const TCGPLAYER: &str = "tcgplayer";

/// Asks for the Live exports that are due, at most `DUE_PER_PASS`, and returns how
/// many it asked for. A connection that fails ends the scan there, and the next
/// pass goes on after it. So does one that has run for `limit`, which leaves its
/// time to the listings.
pub async fn schedule(
    steps: &mut Steps<'_>,
    health: &mut impl HealthHold,
    cutover: Cutover,
    scan: &Scan,
    limit: Duration,
) -> Result<u64, Error> {
    let from = scan.current();
    let after = from.after.clone();
    let due = steps
        .on(CHANNELS, async |handler| {
            due(handler, after.as_deref()).await
        })
        .await?;
    let Some((policy, connections)) = due else {
        return Ok(0);
    };
    let mut scheduled = 0;
    for (index, connection) in connections.iter().enumerate() {
        if steps.elapsed() >= limit {
            if let Some(last) = index.checked_sub(1) {
                scan.advance(&from, Some(connections[last].clone()));
            }
            return Ok(scheduled);
        }
        let asked = steps
            .on(CHANNELS, async |handler| {
                ask(handler, health, cutover, &policy, connection).await
            })
            .await;
        match asked {
            Ok(asked) => scheduled += u64::from(asked),
            Err(error) => {
                scan.advance(&from, Some(connection.clone()));
                return Err(error);
            }
        }
    }
    let more = connections.len() >= DUE_PER_PASS;
    scan.advance(&from, connections.into_iter().next_back().filter(|_| more));
    Ok(scheduled)
}

/// The policy and the connections due under it, None where no claim lasts long
/// enough for an export.
async fn due(
    handler: &Handler<'_>,
    after: Option<&str>,
) -> Result<Option<(Exports, Vec<String>)>, Error> {
    let at = time::now()?;
    let document = handler.active_policy(policy::KEY, &at).await?;
    // `live-export-schedule-unavailable`.
    let policy = policy::exports(document.as_ref()).ok_or(Error::Handler)?;
    if !fits_lease(policy.lease_ms) {
        return Ok(None);
    }
    let binds = [
        Bind::text(&at),
        Bind::text(time::iso(time::millis(&at)? - interval(&policy))?),
        Bind::of(after),
        Bind::int(DUE_PER_PASS as i64),
    ];
    let found = rows(handler, sql::LIVE_EXPORTS_DUE, &binds).await?;
    let connections = found.iter().map(|row| required(row, "connection_id"));
    Ok(Some((policy, connections.collect::<Result<_, _>>()?)))
}

fn interval(policy: &Exports) -> i64 {
    policy.interval_seconds * 1_000
}

/// `scheduleConnection`: whether an export was asked for. What the scan read is
/// read again under its locks, in the order the extension's own claim takes them.
async fn ask(
    handler: &mut Handler<'_>,
    health: &mut impl HealthHold,
    cutover: Cutover,
    policy: &Exports,
    connection: &str,
) -> Result<bool, Error> {
    let at = time::now()?;
    let named = [Bind::text(connection)];
    let found = rows(handler, sql::LIVE_EXPORT_CONNECTION, &named).await?;
    let Some(row) = found.first() else {
        return Ok(false);
    };
    let provider = required(row, "provider_key")?;
    if required(row, "status")? != "active" || provider != TCGPLAYER {
        return Ok(false);
    }
    // Of the registry only TCGplayer is read here, so the worker's eBay does not count.
    if admission(&provider, &required(row, "environment")?, None) != Some(Admission::Claimed) {
        return Ok(false);
    }
    let kill_switch = held::kill_switch(handler, &at).await?;
    let subject = (connection, provider.as_str());
    let sources =
        held::sources(handler, health, cutover, kill_switch.as_ref(), subject, &at).await?;
    if !reads_admitted(&sources).0 {
        return Ok(false);
    }
    if rows(handler, sql::LIVE_EXPORT_PAIRING, &named).await?.len() != 1 {
        return Ok(false);
    }
    let found = rows(handler, sql::LIVE_EXPORT_SCHEDULE, &named).await?;
    let stored = found.first();
    let current = stored.map(read_schedule).transpose()?;
    let (now, interval) = (time::millis(&at)?, interval(policy));
    if current.is_some_and(|schedule| !schedule.due(now, interval))
        && !wanted(handler, connection, &at).await?
    {
        return Ok(false);
    }
    if !rows(handler, sql::LIVE_EXPORT_LIVE, &named)
        .await?
        .is_empty()
    {
        return Ok(false);
    }
    let next = next(current, now, interval).ok_or(Error::State)?;
    let mut binds = vec![
        Bind::text(connection),
        Bind::int(next.generation),
        Bind::text(time::iso(next.next_due)?),
        Bind::text(time::iso(next.last)?),
        Bind::text(&at),
    ];
    let advance = match (stored, current) {
        (Some(row), Some(current)) => {
            binds.push(Bind::int(number(row, "revision")?));
            binds.push(Bind::int(current.generation));
            sql::LIVE_EXPORT_ADVANCE
        }
        _ => sql::LIVE_EXPORT_ENROL,
    };
    match (rows(handler, advance, &binds).await?.len(), current) {
        (1, _) => {}
        // Another lane's first row for the connection asks for this export.
        (_, None) => return Ok(false),
        // `stale-fence`.
        _ => return Err(Error::State),
    }
    let export = Export::of(connection, next.generation, policy).ok_or(Error::State)?;
    let binds = [
        Bind::text(&export.operation),
        Bind::text(connection),
        Bind::text("tcgplayer-live-export"),
        Bind::text(&export.export),
        Bind::int(next.generation),
        Bind::text(export.payload.to_string()),
        Bind::text(&export.digest),
        Bind::text(&at),
    ];
    count(handler, sql::LIVE_EXPORT_INSERT, &binds).await?;
    Ok(true)
}

fn read_schedule(row: &Map<String, Value>) -> Result<Schedule, Error> {
    Ok(Schedule {
        generation: number(row, "generation")?,
        next_due: time::millis(&required(row, "next_due_at")?)?,
        last: time::millis(&required(row, "last_scheduled_at")?)?,
    })
}

/// Whether a change nobody could confirm waits for a newer read of Live, which is
/// then read ahead of its time.
async fn wanted(handler: &Handler<'_>, connection: &str, at: &str) -> Result<bool, Error> {
    let binds = [Bind::text(connection), Bind::text(at)];
    let found = rows(handler, sql::LIVE_EXPORT_WANTED, &binds).await?;
    let row = found.first().ok_or(Error::State)?;
    row.get("wanted")
        .and_then(Value::as_bool)
        .ok_or(Error::State)
}
