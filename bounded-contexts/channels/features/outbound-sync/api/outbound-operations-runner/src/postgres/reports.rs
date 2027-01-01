//! `reportClaimedOperationOutcomes` for a seller's extension, on the transaction that holds its connection. Everything is
//! looked at before anything is changed, and its caller keeps nothing of a report that is not settled.
use super::bound::{End, Ends, bound_run, end_run, origin, settle_member};
use super::recovery::USER;
use super::settles::Outcomes;
use super::{Bind, Operation, number, one, rows, text, time};
use crate::bound::{Claimant, Fence, Found, Outcome, Run, outcomes as told_of, proves};
use crate::live_export::is_as_asked;
use crate::report::{Export, Listing, Refused, Report, RunEnd, Taken, WriteBack};
use crate::sql;
use crate::write_back::{REPORTED, WriteBack as Stored};
use chase_sets_channels_sync_run_runner::{live_verdict, staged_verdict};
use chase_sets_projection_runner::js;
use chase_sets_projection_runner::postgres::append::{Context, Decided};
use chase_sets_projection_runner::postgres::{Audit, Error, Handler};
use serde_json::{Map, Value};
use std::collections::HashMap;

type Row = Map<String, Value>;

/// Settles what `pairing` says of its reservation.
pub async fn report(
    handler: &mut Handler<'_>,
    outcomes: &mut impl Outcomes,
    said: &Report,
    pairing: &str,
) -> Result<Taken, Error> {
    let mismatch = Ok(Taken::Refused(Refused::Membership));
    let claimant = Claimant {
        kind: "connector".into(),
        id: pairing.into(),
    };
    if let Some(taken) = settled_so(handler, said, &claimant).await? {
        return Ok(taken);
    }
    if let Some(run) = &said.run {
        return with_run(handler, outcomes, said, run, &claimant).await;
    }
    let of = [Bind::text(&said.reservation)];
    let members = rows(handler, sql::REPORTED_MEMBERS, &of).await?;
    let elsewhere = rows(handler, sql::RESERVED_ELSEWHERE, &of).await?;
    if elsewhere.first().ok_or(Error::State)?["held"] == true {
        return Ok(Taken::Elsewhere);
    }
    let exports = rows(handler, sql::RESERVED_EXPORTS, &of).await?;
    let write_backs = rows(handler, sql::RESERVED_WRITE_BACKS, &of).await?;
    let stored: Option<Vec<Stored>> = write_backs.iter().map(Stored::read).collect();
    let Some(stored) = stored.filter(|_| exports.iter().all(is_as_asked)) else {
        return Ok(Taken::Elsewhere);
    };
    let count = members.len() + exports.len() + write_backs.len();
    if count == 0 {
        // Whoever held them has ended the reservation meanwhile.
        return match settled_so(handler, said, &claimant).await? {
            Some(taken) => Ok(taken),
            None => mismatch,
        };
    }
    let listings: HashMap<&str, &Listing> = said
        .listings
        .iter()
        .map(|listing| (listing.fence.operation.as_str(), listing))
        .collect();
    let told: HashMap<&str, &Export> = said
        .exports
        .iter()
        .map(|export| (export.operation.as_str(), export))
        .collect();
    let shipped: HashMap<&str, &WriteBack> = said
        .write_backs
        .iter()
        .map(|write_back| (write_back.operation.as_str(), write_back))
        .collect();
    let sent = said.listings.len() + said.exports.len() + said.write_backs.len();
    if count != sent || listings.len() + told.len() + shipped.len() != sent {
        return mismatch;
    }
    let at = time::now()?;
    let now = time::millis(&at)?;
    let mut is_over = true;
    for row in members.iter().chain(&exports).chain(&write_backs) {
        let until = text(row, "claimed_until")?.ok_or(Error::State)?;
        is_over &= time::millis(&until)? <= now;
    }
    let expired = Ok(Taken::Refused(Refused::Expired));
    let are_abandoned = said
        .listings
        .iter()
        .all(|listing| listing.end.is_abandoned());
    let mut held = Vec::with_capacity(members.len());
    for row in &members {
        let operation = Operation::read(row)?;
        let listing = listings.get(operation.operation_id.as_str()).copied();
        let listing = listing.filter(|listing| {
            is_theirs(row, &claimant) && is_claimed_as(&operation, &listing.fence)
        });
        let Some(listing) = listing.filter(|it| are_abandoned || !it.end.is_staged()) else {
            return mismatch;
        };
        if is_over {
            return expired;
        }
        held.push((operation, listing, row));
    }
    let mut read = Vec::with_capacity(exports.len());
    for row in &exports {
        let Some(export) = told.get(named(row, "operation_id")?).copied() else {
            return mismatch;
        };
        let most = row["payload"]["limits"]["maxRecords"].as_i64();
        let is_same = is_theirs(row, &claimant)
            && named(row, "attempt_id")? == export.attempt
            && number(row, "claim_generation")? == export.generation
            && named(row, "export_id")? == export.export
            && named(row, "payload_digest")? == export.digest
            && export
                .complete
                .is_none_or(|count| most.is_some_and(|most| count <= most));
        if !is_same {
            return mismatch;
        }
        if is_over {
            return expired;
        }
        read.push((row, export));
    }
    let mut marked = Vec::with_capacity(write_backs.len());
    for (row, stored) in write_backs.iter().zip(&stored) {
        let Some(write_back) = shipped.get(stored.operation.as_str()).copied() else {
            return mismatch;
        };
        let is_same = is_theirs(row, &claimant)
            && named(row, "attempt_id")? == write_back.attempt
            && number(row, "claim_generation")? == write_back.generation
            && named(row, "record_id")? == write_back.record
            && named(row, "payload_digest")? == write_back.digest;
        if !is_same {
            return mismatch;
        }
        if is_over {
            return expired;
        }
        marked.push((row, stored, write_back));
    }

    for (row, export) in read {
        let status = if export.complete.is_some() {
            "succeeded"
        } else {
            "failed"
        };
        end(
            handler,
            sql::EXPORT_ENDED,
            row,
            [status, &js::stringify(&export.outcome), &at],
        )
        .await?;
    }
    for (row, stored, write_back) in marked {
        mark(handler, row, stored, write_back, &at).await?;
    }
    if let Some(refused) = settle(handler, outcomes, &held, &at).await? {
        return Ok(Taken::Refused(refused));
    }
    receipt(handler, said, &claimant, &at).await?;
    Ok(Taken::Settled)
}

/// The same of changes that were uploaded together, whose run ends with them. A lease that is over does not refuse it,
/// since what was found may come late.
async fn with_run(
    handler: &mut Handler<'_>,
    outcomes: &mut impl Outcomes,
    said: &Report,
    ending: &RunEnd,
    claimant: &Claimant,
) -> Result<Taken, Error> {
    let refused = |why| Ok(Taken::Refused(why));
    let of = [Bind::text(&said.reservation)];
    let members = rows(handler, sql::REPORTED_MEMBERS, &of).await?;
    let others = rows(handler, sql::REPORTED_OTHERS, &of).await?;
    if others.first().ok_or(Error::State)?["held"] == true {
        return Ok(Taken::Elsewhere);
    }
    if members.is_empty() {
        return match settled_so(handler, said, claimant).await? {
            Some(taken) => Ok(taken),
            None => refused(Refused::Membership),
        };
    }
    let listings: HashMap<&str, &Listing> = said
        .listings
        .iter()
        .map(|listing| (listing.fence.operation.as_str(), listing))
        .collect();
    if members.len() != said.listings.len() || listings.len() != said.listings.len() {
        return refused(Refused::Membership);
    }
    let at = time::now()?;
    let run = bound_run(handler, sql::BOUND_RUN, &said.reservation).await?;
    let is_it = |run: &Run| run.id == ending.run && run.revision == ending.revision;
    let Some(run) = run.filter(is_it) else {
        return refused(Refused::Stale);
    };
    if run.basis != "connector-readback" {
        return Ok(Taken::Elsewhere);
    }
    let waits = ["awaiting-verification", "awaiting-live-verification"];
    let waits = waits.contains(&run.state.as_str());
    let as_it_is = if waits {
        "application-unknown"
    } else {
        &run.state
    };
    // One that cannot say what became of its members is refused before it is asked whether it ended.
    let bound = told_of(&run, as_it_is).ok_or(Error::State)?;
    if !waits || run.claimant != *claimant {
        return refused(Refused::Stale);
    }
    let bound: HashMap<&str, _> = bound
        .iter()
        .map(|(fence, _)| (fence.operation.as_str(), fence))
        .collect();
    let mut held = Vec::with_capacity(members.len());
    for row in &members {
        let operation = Operation::read(row)?;
        let listing = listings.get(operation.operation_id.as_str()).copied();
        held.push((operation, listing, row));
    }
    let is_bound = |(operation, _, row): &(Operation, Option<&Listing>, &Row)| {
        let fence = bound.get(operation.operation_id.as_str());
        fence.is_some_and(|fence| is_claimed_as(operation, fence)) && is_theirs(row, claimant)
    };
    if run.members.len() != held.len() || bound.len() != held.len() || !held.iter().all(is_bound) {
        return refused(Refused::Membership);
    }
    if run.state != ending.from {
        return refused(Refused::Stale);
    }
    let mut named = Vec::with_capacity(held.len());
    for (operation, listing, row) in held {
        let listing = listing.filter(|listing| {
            is_claimed_as(&operation, &listing.fence) && !listing.end.is_staged()
        });
        let Some(listing) = listing else {
            return refused(Refused::Membership);
        };
        named.push((operation, listing, row));
    }
    if let Some(why) = settle(handler, outcomes, &named, &at).await? {
        return refused(why);
    }

    let (staged, live) = found(ending)?;
    let has_lapsed = time::millis(&time::now()?)? >= run.lease_expires;
    if !proves(&run, &ending.to, staged, live, has_lapsed) {
        return refused(Refused::Unproven);
    }
    let run = Run {
        live: live.map(|live| live.is_applied).or(run.live),
        ..run
    };
    let ended = told_of(&run, &ending.to).ok_or(Error::State)?;
    if !says_just_so(said, &ended) {
        return Err(Error::State);
    }
    let context = origin(handler, &run.id).await?;
    end_run(handler, &ends(said, ending), &context).await?;
    receipt(handler, said, claimant, &at).await?;
    Ok(Taken::Settled)
}

/// What an extension found, of readbacks that are well-formed.
fn found(ending: &RunEnd) -> Result<(Option<Found>, Option<Found>), Error> {
    let of = |verdict: &Value, is_applied: bool| {
        let members = verdict["counts"]["members"].as_i64();
        members.map(|members| Found {
            is_applied,
            members,
        })
    };
    let staged = ending.staged.as_ref().map(|verdict| {
        // That somebody else changed it before the upload ends no run.
        let kind = staged_verdict(verdict).filter(|kind| *kind != "basis-diverged");
        kind.and_then(|kind| of(verdict, kind == "applied"))
    });
    let live = ending.live.as_ref().map(|verdict| {
        let is_applied = live_verdict(verdict).ok_or(Error::State)?;
        of(verdict, is_applied).ok_or(Error::State)
    });
    // No run has so many members.
    let none = Found {
        is_applied: false,
        members: -1,
    };
    Ok((staged.map(|found| found.unwrap_or(none)), live.transpose()?))
}

/// `sameOutcomes`: whether it says of each member what the run does.
fn says_just_so(said: &Report, ended: &[(Fence, Outcome)]) -> bool {
    let outcomes = said.outcomes.as_array().into_iter().flatten();
    let said: HashMap<&str, &Value> = outcomes
        .filter_map(|outcome| Some((outcome["operationId"].as_str()?, outcome)))
        .collect();
    ended.iter().all(|(fence, outcome)| {
        let said = said.get(fence.operation.as_str());
        said.is_some_and(|said| said["outcome"] == outcome.json())
    })
}

/// Ends each operation as its listing says, or tells why one cannot.
async fn settle(
    handler: &mut Handler<'_>,
    outcomes: &mut impl Outcomes,
    held: &[(Operation, &Listing, &Row)],
    at: &str,
) -> Result<Option<Refused>, Error> {
    for (operation, listing, row) in held {
        let end = End {
            said: &listing.end,
            raise_waits: row["raise_waits"] == true,
            held: number(row, "staged_hold_count")?,
        };
        let done = settle_member(handler, outcomes, operation, end, at).await;
        if done == Err(Error::State) && !may_block(handler, operation).await? {
            return Ok(Some(Refused::Stale));
        }
        done?;
    }
    Ok(None)
}

fn ends<'a>(said: &'a Report, ending: &'a RunEnd) -> Ends<'a> {
    Ends {
        run: &ending.run,
        reservation: &said.reservation,
        revision: ending.revision,
        from: &ending.from,
        to: &ending.to,
        snapshot: None,
        summary: None,
        staged: ending.staged.as_ref(),
        live: ending.live.as_ref(),
    }
}

/// What the receipt says of the run.
fn of_run(said: &Report) -> Value {
    let ending = said.run.as_ref();
    ending.map_or(Value::Null, |ending| ends(said, ending).settlement())
}

/// `writeSettlementReceipt`
async fn receipt(
    handler: &Handler<'_>,
    said: &Report,
    claimant: &Claimant,
    at: &str,
) -> Result<(), Error> {
    let receipt = [
        Bind::text(&said.reservation),
        Bind::text(claimant.json().to_string()),
        Bind::text(js::stringify(&said.outcomes)),
        Bind::text(js::stringify(&of_run(said))),
        Bind::text(at),
    ];
    one(handler, sql::SETTLEMENT_RECEIPT, &receipt).await
}

/// `assertSettlementReceiptMatches`: none where the reservation has not ended.
async fn settled_so(
    handler: &Handler<'_>,
    said: &Report,
    claimant: &Claimant,
) -> Result<Option<Taken>, Error> {
    let found = rows(handler, sql::SETTLED, &[Bind::text(&said.reservation)]).await?;
    Ok(found.first().map(|receipt| {
        let is_same = receipt["claimant"] == claimant.json()
            && receipt["outcomes"] == said.outcomes
            && receipt["run_settlement"] == of_run(said);
        match is_same {
            true => Taken::Settled,
            false => Taken::Refused(Refused::Membership),
        }
    }))
}

fn named<'r>(row: &'r Row, name: &str) -> Result<&'r str, Error> {
    row.get(name).and_then(Value::as_str).ok_or(Error::State)
}

fn is_claimed_as(operation: &Operation, fence: &Fence) -> bool {
    operation.attempt_id.as_ref() == Some(&fence.attempt)
        && operation.claim_generation == fence.generation
        && operation.source_desired_state_sequence == fence.sequence
}

fn is_theirs(row: &Row, claimant: &Claimant) -> bool {
    let is = |name: &str, whose: &str| row.get(name).and_then(Value::as_str) == Some(whose);
    is("claimant_kind", &claimant.kind) && is("claim_owner_id", &claimant.id)
}

/// Whether the operation could have blocked its lane. One that another blocks refuses the report.
async fn may_block(handler: &Handler<'_>, operation: &Operation) -> Result<bool, Error> {
    let lane = [
        Bind::text(&operation.connection_id),
        Bind::text(&operation.channel_listing_id),
        Bind::text(&operation.operation_id),
    ];
    Ok(!rows(handler, sql::LANE_TAKES, &lane).await?.is_empty())
}

/// Changes the attempt of a row that this transaction has locked.
async fn end<const N: usize>(
    handler: &Handler<'_>,
    sql: &'static str,
    row: &Row,
    more: [&str; N],
) -> Result<(), Error> {
    let mut binds = vec![
        Bind::text(named(row, "operation_id")?),
        Bind::int(number(row, "revision")?),
        Bind::text(named(row, "attempt_id")?),
        Bind::int(number(row, "claim_generation")?),
        Bind::text(named(row, "reservation_id")?),
    ];
    binds.extend(more.map(Bind::text));
    one(handler, sql, &binds).await
}

/// `settleTrackingWriteBack`, and what Fulfillment is told of one that ended.
async fn mark(
    handler: &mut Handler<'_>,
    row: &Row,
    stored: &Stored,
    said: &WriteBack,
    at: &str,
) -> Result<(), Error> {
    let word = |name: &str| said.outcome[name].as_str();
    let (state, status, reason) = match word("kind").ok_or(Error::State)? {
        "not-attempted" => return end(handler, sql::WRITE_BACK_RELEASED, row, [at]).await,
        "applied" => ("applied", "succeeded", word("message")),
        "rejected" => ("rejected", "failed", word("reason")),
        _ => ("unknown", "failed", word("reason")),
    };
    let outcome = js::stringify(&said.outcome);
    end(handler, sql::WRITE_BACK_ENDED, row, [status, &outcome, at]).await?;
    let context = Context {
        audit: Audit {
            tenant_id: stored.tenant.clone(),
            performed_by_user_id: USER.into(),
            for_account_id: stored.account.clone(),
        },
        trace_id: None,
        span_id: None,
        parent_span_id: None,
        trace_state: None,
    };
    let events = [Decided {
        kind: REPORTED,
        payload: stored.ended(state, reason.ok_or(Error::State)?, at),
    }];
    handler.append(&context, &stored.stream(), 0, &events).await
}
