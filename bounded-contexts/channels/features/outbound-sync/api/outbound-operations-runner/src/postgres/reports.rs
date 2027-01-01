//! `reportClaimedOperationOutcomes` for a seller's extension, on the transaction that holds its connection. Everything is
//! looked at before anything is changed, and its caller keeps nothing of a report that is not settled.
use super::bound::{End, settle_member};
use super::recovery::USER;
use super::settles::Outcomes;
use super::{Bind, Operation, number, one, rows, text, time};
use crate::bound::Claimant;
use crate::live_export::is_as_asked;
use crate::report::{Export, Listing, Refused, Report, Taken, WriteBack};
use crate::sql;
use crate::write_back::{REPORTED, WriteBack as Stored};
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
            let fence = &listing.fence;
            is_theirs(row, &claimant)
                && operation.attempt_id.as_ref() == Some(&fence.attempt)
                && operation.claim_generation == fence.generation
                && operation.source_desired_state_sequence == fence.sequence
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
    for (operation, listing, row) in held {
        let end = End {
            said: &listing.end,
            raise_waits: row["raise_waits"] == true,
            held: number(row, "staged_hold_count")?,
        };
        let done = settle_member(handler, outcomes, &operation, end, &at).await;
        if done == Err(Error::State) && !may_block(handler, &operation).await? {
            return Ok(Taken::Refused(Refused::Stale));
        }
        done?;
    }
    let receipt = [
        Bind::text(&said.reservation),
        Bind::text(claimant.json().to_string()),
        Bind::text(js::stringify(&said.outcomes)),
        Bind::text("null"),
        Bind::text(&at),
    ];
    one(handler, sql::SETTLEMENT_RECEIPT, &receipt).await?;
    Ok(Taken::Settled)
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
            && receipt["run_settlement"].is_null();
        match is_same {
            true => Taken::Settled,
            false => Taken::Refused(Refused::Membership),
        }
    }))
}

fn named<'r>(row: &'r Row, name: &str) -> Result<&'r str, Error> {
    row.get(name).and_then(Value::as_str).ok_or(Error::State)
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
