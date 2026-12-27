//! Expired connector and manual claims (`recoverExpiredReservationsWithBoundRuns`
//! and the settlement port of `tcgplayer-csv/integrations`). A reservation no sync
//! run is bound to goes back to its lane. One with a bound run ends with it: the
//! run's members, the run and the reservation's receipt, in one transaction.
use super::settles::{Outcomes, terminalize};
use super::writers::context_of;
use super::{Bind, Operation, count, number, one, required, rows, text, time};
use crate::bound::{Claimant, Expiry, Fence, Held, Member, Outcome, Run, expire, kept};
use crate::settle::Terminal;
use crate::sql;
use chase_sets_channels_sync_run_runner::{
    MemberDigest, READ_MEMBERS_SQL, TRANSITIONED, member_reads, postgres::apply,
};
use chase_sets_projection_runner::postgres::append::{Context, Decided};
use chase_sets_projection_runner::postgres::{Error, Handler};
use serde_json::{Map, Value, json};
use std::collections::HashMap;

/// How many members of a run are read at once.
const MEMBERS_READ: i64 = 1_000;

/// At most 100 expired claims, by reservation, at `at`. Returns how many
/// operations they were.
pub async fn reservations(
    handler: &mut Handler<'_>,
    outcomes: &mut impl Outcomes,
    at: &str,
) -> Result<usize, Error> {
    let found = rows(handler, sql::BOUND_CANDIDATES, &[Bind::text(at)]).await?;
    let mut expired: Vec<String> = Vec::new();
    for row in &found {
        let reservation = required(row, "reservation_id")?;
        if !reservation.is_empty() && !expired.contains(&reservation) {
            expired.push(reservation);
        }
    }
    let mut recovered = 0;
    for reservation in &expired {
        let binds = [Bind::text(reservation)];
        let held = rows(handler, sql::RESERVATION_MEMBERS, &binds).await?;
        let held: Vec<Operation> = held.iter().map(Operation::read).collect::<Result<_, _>>()?;
        if held.is_empty() {
            continue;
        }
        match bound_run(handler, reservation).await? {
            None => {
                for operation in &held {
                    unbound(handler, operation, at).await?;
                }
            }
            Some(run) => {
                if !settle(handler, outcomes, &run, &held, at).await? {
                    continue;
                }
            }
        }
        recovered += held.len();
    }
    Ok(recovered)
}

/// `readChannelSyncRunByReservation`, which locks the run.
async fn bound_run(handler: &Handler<'_>, reservation: &str) -> Result<Option<Run>, Error> {
    let found = rows(handler, sql::BOUND_RUN, &[Bind::text(reservation)]).await?;
    let Some(row) = found.first() else {
        return Ok(None);
    };
    let instant = |name: &str| {
        let at = text(row, name)?;
        at.map(|at| time::millis(&at)).transpose()
    };
    let id = required(row, "run_id")?;
    let (members, whole) = members(handler, &id, row).await?;
    let moved = instant("move_attempted_at")?.is_some();
    let live = match row.get("live_readback").ok_or(Error::State)? {
        Value::Null => None,
        // A run whose move was never recorded proves nothing of Live.
        verdict if moved => Some(verdict["kind"] == "applied"),
        _ => return Err(Error::State),
    };
    Ok(Some(Run {
        revision: number(row, "revision")?,
        reservation: required(row, "reservation_id")?,
        claimant: Claimant {
            kind: required(row, "claimant_kind")?,
            id: required(row, "claimant_id")?,
        },
        lease_expires: instant("lease_expires_at")?.ok_or(Error::State)?,
        state: required(row, "state")?,
        basis: required(row, "basis_kind")?,
        uploaded: instant("upload_attempted_at")?,
        moved,
        live,
        whole,
        members,
        id,
    }))
}

/// The run's members, and whether they are the ones it was recorded with.
async fn members(
    handler: &Handler<'_>,
    run: &str,
    row: &Map<String, Value>,
) -> Result<(Vec<Member>, bool), Error> {
    let (mut members, mut digest) = (Vec::new(), MemberDigest::default());
    let mut after = -1;
    loop {
        let binds = [Bind::text(run), Bind::int(after), Bind::int(MEMBERS_READ)];
        let page = rows(handler, READ_MEMBERS_SQL, &binds).await?;
        for member in page.iter().filter_map(|row| row.values().next()) {
            if !member_reads(member) {
                return Err(Error::State);
            }
            digest.push(member);
            after = member["ordinal"].as_i64().ok_or(Error::State)?;
            members.push(read_member(member).ok_or(Error::State)?);
        }
        if (page.len() as i64) < MEMBERS_READ {
            break;
        }
    }
    let (count, digest) = digest.finish();
    let whole =
        count as i64 == number(row, "member_count")? && digest == required(row, "member_digest")?;
    Ok((members, whole))
}

fn read_member(member: &Value) -> Option<Member> {
    let text = |key: &str| member[key].as_str().map(str::to_owned);
    Some(Member {
        fence: Fence {
            operation: text("operationId")?,
            attempt: text("attemptId")?,
            generation: crate::safe_integer(&member["claimGeneration"])?,
            sequence: crate::safe_integer(&member["desiredStateSequence"])?,
        },
        kind: text("memberKind")?,
        key: text("externalKey"),
        condition: text("conditionText"),
    })
}

/// `recoverUnboundExpiredMember`: replaced by a newer desire of its listing, or
/// due again at once.
async fn unbound(handler: &Handler<'_>, operation: &Operation, at: &str) -> Result<(), Error> {
    let mut binds = vec![
        Bind::text(&operation.operation_id),
        Bind::int(operation.revision),
        Bind::of(operation.attempt_id.as_deref()),
        Bind::int(operation.claim_generation),
        Bind::of(operation.reservation_id.as_deref()),
        Bind::int(operation.source_desired_state_sequence),
    ];
    if newer(handler, sql::UNBOUND_NEWER, operation).await? {
        return one(handler, sql::UNBOUND_DELETE, &binds).await;
    }
    binds.push(Bind::text(at));
    one(handler, sql::UNBOUND_PENDING, &binds).await
}

async fn newer(
    handler: &Handler<'_>,
    sql: &'static str,
    operation: &Operation,
) -> Result<bool, Error> {
    let binds = [
        Bind::text(&operation.connection_id),
        Bind::text(&operation.channel_listing_id),
        Bind::int(operation.source_desired_state_sequence),
    ];
    Ok(!rows(handler, sql, &binds).await?.is_empty())
}

/// Ends the reservation with its run. False when the run had ended already.
async fn settle(
    handler: &mut Handler<'_>,
    outcomes: &mut impl Outcomes,
    run: &Run,
    held: &[Operation],
    at: &str,
) -> Result<bool, Error> {
    let claims: Vec<Held> = held
        .iter()
        .map(|operation| claim(operation).ok_or(Error::State))
        .collect::<Result<_, _>>()?;
    let clock = time::millis(&time::now()?)?;
    let expiry = expire(run, &claims, time::millis(at)?, clock).ok_or(Error::State)?;
    let Expiry::Settled { to, outcomes: said } = expiry else {
        return Ok(false);
    };
    let by_operation: HashMap<&str, &Outcome> = said
        .iter()
        .map(|(fence, outcome)| (fence.operation.as_str(), outcome))
        .collect();
    for operation in held {
        let outcome = by_operation.get(operation.operation_id.as_str());
        settle_member(
            handler,
            outcomes,
            operation,
            outcome.ok_or(Error::State)?,
            at,
        )
        .await?;
    }
    end_run(handler, run, to).await?;
    receipt(handler, run, to, &said, at).await?;
    Ok(true)
}

fn claim(operation: &Operation) -> Option<Held> {
    Some(Held {
        fence: Fence {
            operation: operation.operation_id.clone(),
            attempt: operation.attempt_id.clone()?,
            generation: operation.claim_generation,
            sequence: operation.source_desired_state_sequence,
        },
        reservation: operation.reservation_id.clone()?,
        claimant: Claimant::of(
            operation.claimant_kind.as_deref(),
            operation.claim_owner_id.as_deref(),
        )?,
        until: time::millis(operation.claimed_until.as_deref()?).ok()?,
    })
}

/// `settleClaimedMember` for what an expired claim can end as: an abandoned
/// member never carries a Staged verdict here.
async fn settle_member(
    handler: &mut Handler<'_>,
    outcomes: &mut impl Outcomes,
    operation: &Operation,
    outcome: &Outcome,
    at: &str,
) -> Result<(), Error> {
    let (reason, rejection) = match outcome {
        Outcome::Abandoned => return abandon(handler, operation, at).await,
        Outcome::Applied(_) => (None, None),
        Outcome::Refused => (Some("validation"), Some("validation")),
        Outcome::Unknown => (Some("outcome-unknown"), None),
    };
    let terminal = Terminal {
        succeeded: reason.is_none(),
        reason: reason.map(str::to_owned),
        rejection: rejection.map(str::to_owned),
    };
    let link = outcomes
        .record(handler, operation, &outcome.result())
        .await?;
    terminalize(handler, operation, &terminal, link, at).await
}

async fn abandon(handler: &Handler<'_>, operation: &Operation, at: &str) -> Result<(), Error> {
    let mut binds = vec![
        Bind::text(&operation.operation_id),
        Bind::int(operation.revision),
        Bind::of(operation.attempt_id.as_deref()),
        Bind::int(operation.claim_generation),
        Bind::int(operation.source_desired_state_sequence),
    ];
    if newer(handler, sql::ABANDONED_NEWER, operation).await? {
        return one(handler, sql::ABANDONED_DELETE, &binds).await;
    }
    binds.extend([
        Bind::text(at),
        Bind::null(),
        Bind::int(0),
        Bind::of(kept(operation.last_rejection_code.as_deref())),
    ]);
    one(handler, sql::ABANDONED_PENDING, &binds).await
}

/// `settleBoundRun`: the run's transition, stored and projected.
async fn end_run(handler: &mut Handler<'_>, run: &Run, to: &str) -> Result<(), Error> {
    let stream = format!("channels.tcgplayer-sync-run-{}", run.id);
    let context = origin(handler, &stream).await?;
    let event = Decided {
        kind: TRANSITIONED,
        payload: json!({
            "runId": run.id,
            "reservationId": run.reservation,
            "expectedRevision": run.revision,
            "fromState": run.state,
            "toState": to,
            "verificationSnapshotId": null,
            "verificationSnapshotGeneration": null,
            "uploadAttemptedAt": null,
            "uploadFileName": null,
            "importSummary": null,
            "stagedReadback": null,
        }),
    };
    // A run's first event is its revision 0.
    let loaded = run.revision + 1;
    handler.append(&context, &stream, loaded, &[event]).await?;
    let stored = handler.target_stream(&stream).await?;
    let fact = stored.last().filter(|fact| fact.version == loaded + 1);
    apply(handler, fact.ok_or(Error::State)?).await
}

/// `readRunOriginContext`: the tenant, audit and trace of the fact that began the run.
async fn origin(handler: &Handler<'_>, stream: &str) -> Result<Context, Error> {
    let found = rows(handler, sql::RUN_ORIGIN, &[Bind::text(stream)]).await?;
    context_of(found.first().ok_or(Error::State)?)
}

/// `writeSettlementReceipt`.
async fn receipt(
    handler: &Handler<'_>,
    run: &Run,
    to: &str,
    said: &[(Fence, Outcome)],
    at: &str,
) -> Result<(), Error> {
    let outcomes = said.iter().map(|(fence, outcome)| {
        json!({
            "operationId": fence.operation,
            "attemptId": fence.attempt,
            "claimGeneration": fence.generation,
            "desiredStateSequence": fence.sequence,
            "outcome": outcome.json(),
        })
    });
    let settlement = json!({
        "runId": run.id,
        "expectedRunRevision": run.revision,
        "fromState": run.state,
        "toState": to,
        "verificationSnapshotId": null,
        "verificationSnapshotGeneration": null,
        "uploadAttemptedAt": null,
        "uploadFileName": null,
        "importSummary": null,
    });
    let binds = [
        Bind::text(&run.reservation),
        Bind::text(run.claimant.json().to_string()),
        Bind::text(outcomes.collect::<Value>().to_string()),
        Bind::text(settlement.to_string()),
        Bind::text(at),
    ];
    count(handler, sql::SETTLEMENT_RECEIPT, &binds)
        .await
        .map(drop)
}
