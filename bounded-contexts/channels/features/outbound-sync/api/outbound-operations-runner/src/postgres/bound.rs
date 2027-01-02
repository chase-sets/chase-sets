//! Expired connector and manual claims (`recoverExpiredReservationsWithBoundRuns`
//! and the settlement port of `tcgplayer-csv/integrations`). A reservation no sync
//! run is bound to goes back to its lane. One with a bound run ends with it: the
//! run's members, the run and the reservation's receipt, in one transaction. `end` does
//! the same for a run whose seller says what became of its file.
use super::in_place;
use super::settles::{Outcomes, terminalize};
use super::writers::context_of;
use super::{Bind, Operation, count, number, one, required, rows, text, time};
use crate::bound::{
    self, Claimant, Expiry, Fence, Held, Member, Outcome, RAISE_HELD, Run, expire, outcomes as told,
};
use crate::live_export::sha256;
use crate::report::{self, Hold, SATISFIED};
use crate::settle::{Link, Terminal};
use crate::sql;
use chase_sets_channels_sync_run_runner::{
    MemberDigest, READ_MEMBERS_SQL, TRANSITIONED, member_reads, postgres::apply,
};
use chase_sets_projection_runner::js;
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
        match bound_run(handler, sql::BOUND_RUN, reservation).await? {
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

/// `readChannelSyncRunByReservation`, which locks the run where `sql` does.
pub(super) async fn bound_run(
    handler: &Handler<'_>,
    sql: &'static str,
    reservation: &str,
) -> Result<Option<Run>, Error> {
    let found = rows(handler, sql, &[Bind::text(reservation)]).await?;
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
        let said = said_of(outcome.ok_or(Error::State)?);
        settle_member(handler, outcomes, operation, End::of(&said, false), at).await?;
    }
    let context = origin(handler, &run.id).await?;
    let ends = Ends::of(run, to);
    end_run(handler, &ends, &context).await?;
    receipt(handler, run, &ends, &said, at).await?;
    Ok(true)
}

/// What a seller says became of the file of a run they claimed.
pub struct Ending<'a> {
    pub run: &'a str,
    pub reservation: &'a str,
    /// The run as the seller saw it.
    pub revision: i64,
    pub state: &'a str,
    pub to: &'a str,
    /// The Staged inventory they checked it with, and its generation.
    pub snapshot: Option<(&'a str, i64)>,
    /// What TCGplayer said of the import, its numbers whole.
    pub summary: Option<&'a Value>,
}

/// `reportClaimedOperationOutcomes` for the run of a file a seller handled: true when it
/// ends so, or had ended just so before, and false when somebody ended it otherwise or
/// changed it first. Its caller commits, and rolls back after false.
pub async fn end(
    handler: &mut Handler<'_>,
    outcomes: &mut impl Outcomes,
    ending: &Ending<'_>,
    context: &Context,
) -> Result<bool, Error> {
    let run = bound_run(handler, sql::RUN_TO_END, ending.reservation).await?;
    let Some(run) = run.filter(|run| run.id == ending.run) else {
        return Ok(false);
    };
    let said = told(&run, ending.to).ok_or(Error::State)?;
    let ends = Ends {
        run: &run.id,
        reservation: &run.reservation,
        revision: ending.revision,
        from: ending.state,
        to: ending.to,
        snapshot: ending.snapshot,
        summary: ending.summary,
        staged: None,
        live: None,
    };
    let claimant = &run.claimant;
    if let Some(same) = settled_so(handler, &ends, claimant, &said).await? {
        return Ok(same);
    }
    let binds = [Bind::text(ending.reservation)];
    let members = rows(handler, sql::REPORTED_MEMBERS, &binds).await?;
    let others = rows(handler, sql::REPORTED_OTHERS, &binds).await?;
    let has_others = others.first().ok_or(Error::State)?["held"] == true;
    if members.is_empty() && !has_others {
        // Whoever held the members has ended the reservation meanwhile.
        let same = settled_so(handler, &ends, claimant, &said).await?;
        return Ok(same.unwrap_or(false));
    }
    let mut held = Vec::with_capacity(members.len());
    for member in &members {
        held.push((Operation::read(member)?, member["raise_waits"] == true));
    }
    drop(members);
    let at = time::now()?;
    let now = bound_run(handler, sql::BOUND_RUN, ending.reservation).await?;
    let is_as_seen =
        |now: &Run| (now.revision, now.state.as_str()) == (ending.revision, ending.state);
    let Some(now) = now.filter(is_as_seen) else {
        return Ok(false);
    };
    let claims: Option<Vec<Held>> = held.iter().map(|(held, _)| claim(held)).collect();
    let fits = claims.and_then(|claims| bound::end(&now, &claims, ending.to));
    if fits.is_none() || has_others {
        return Err(Error::State);
    }
    let by_operation: HashMap<&str, &Outcome> = said
        .iter()
        .map(|(fence, outcome)| (fence.operation.as_str(), outcome))
        .collect();
    for (operation, raise_waits) in &held {
        let outcome = by_operation.get(operation.operation_id.as_str());
        let said = said_of(outcome.ok_or(Error::State)?);
        let end = End::of(&said, *raise_waits);
        settle_member(handler, outcomes, operation, end, &at).await?;
    }
    end_run(handler, &ends, context).await?;
    receipt(handler, &run, &ends, &said, &at).await?;
    Ok(true)
}

/// `assertSettlementReceiptMatches`: whether the reservation ended just so, or none when it
/// has not ended.
async fn settled_so(
    handler: &Handler<'_>,
    ends: &Ends<'_>,
    claimant: &Claimant,
    said: &[(Fence, Outcome)],
) -> Result<Option<bool>, Error> {
    let of = [Bind::text(ends.reservation)];
    let found = rows(handler, sql::SETTLED, &of).await?;
    Ok(found.first().map(|receipt| {
        receipt["claimant"] == claimant.json()
            && receipt["outcomes"] == reported(said)
            && receipt["run_settlement"] == ends.settlement()
    }))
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

/// What a run says of a member, as a report says it. An abandoned one never carries a word of the Staged inventory.
fn said_of(outcome: &Outcome) -> report::End {
    match outcome {
        Outcome::Applied(_) => report::End::Applied(outcome.result()),
        Outcome::Refused => report::End::Rejected("validation".into()),
        Outcome::Unknown => report::End::Unknown,
        Outcome::Abandoned => report::End::Abandoned("released".into()),
    }
}

/// How a member ends.
pub(super) struct End<'a> {
    pub said: &'a report::End,
    /// It went out below the quantity that is wanted.
    pub raise_waits: bool,
    /// How many times in a row the same hold was told of.
    pub held: i64,
}

impl<'a> End<'a> {
    fn of(said: &'a report::End, raise_waits: bool) -> Self {
        Self {
            said,
            raise_waits,
            held: 0,
        }
    }
}

/// `settleClaimedMember`
pub(super) async fn settle_member(
    handler: &mut Handler<'_>,
    outcomes: &mut impl Outcomes,
    operation: &Operation,
    end: End<'_>,
    at: &str,
) -> Result<(), Error> {
    let (result, reason, rejection) = match end.said {
        report::End::Abandoned(said) => {
            return abandon(handler, outcomes, operation, said, end.held, at).await;
        }
        report::End::Applied(result) => (result.clone(), None, None),
        report::End::Rejected(code) => {
            let result = json!({ "kind": "rejected", "code": code });
            (result, Some(code.clone()), Some(code.clone()))
        }
        report::End::Unknown => {
            let unknown = "outcome-unknown";
            (json!({ "kind": unknown }), Some(unknown.to_owned()), None)
        }
    };
    let terminal = Terminal {
        succeeded: reason.is_none(),
        reason,
        rejection,
    };
    let link = outcomes.record(handler, operation, &result).await?;
    let still_waits = end.raise_waits && terminal.succeeded && link == Link::Applied;
    if still_waits && keep_raise(handler, operation, at).await? {
        return Ok(());
    }
    terminalize(handler, operation, &terminal, link, at).await
}

/// `keepWaitingRaise`: false where a newer change to the listing replaces it.
async fn keep_raise(handler: &Handler<'_>, operation: &Operation, at: &str) -> Result<bool, Error> {
    let binds = [
        Bind::text(&operation.operation_id),
        Bind::int(operation.revision),
        Bind::of(operation.attempt_id.as_deref()),
        Bind::int(operation.claim_generation),
        Bind::text(at),
        Bind::text(RAISE_HELD),
    ];
    Ok(count(handler, sql::RAISE_WAITS, &binds).await? == 1)
}

async fn abandon(
    handler: &mut Handler<'_>,
    outcomes: &mut impl Outcomes,
    operation: &Operation,
    said: &str,
    held: i64,
    at: &str,
) -> Result<(), Error> {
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
    let last = operation.last_rejection_code.as_deref();
    let reservation = operation.reservation_id.as_deref();
    let mut has_recovered = false;
    if let Some(reservation) = reservation.filter(|_| Hold::asks_session(said, last)) {
        let of = [
            Bind::text(&operation.connection_id),
            Bind::text(reservation),
        ];
        has_recovered = !rows(handler, sql::SESSION_RECOVERED, &of).await?.is_empty();
    }
    if said == SATISFIED && in_place::settle(handler, outcomes, operation, at).await? {
        return Ok(());
    }
    let hold = Hold::of(said, last, held, has_recovered);
    binds.extend([
        Bind::text(time::iso(time::millis(at)? + hold.wait_ms)?),
        Bind::of(hold.reason),
        Bind::int(hold.streak),
        Bind::of(hold.kept),
    ]);
    one(handler, sql::ABANDONED_PENDING, &binds).await?;
    if hold.reason.is_some() {
        // Only a sign-in seen after this may end the hold, and only while nothing else changed it.
        let stamp = [Bind::text(&operation.operation_id), Bind::text(at)];
        count(handler, sql::HOLD_STAMPED, &stamp).await?;
    }
    Ok(())
}

fn stream(run: &str) -> String {
    format!("channels.tcgplayer-sync-run-{run}")
}

/// How a run ends, and with what proof.
pub(super) struct Ends<'a> {
    pub run: &'a str,
    pub reservation: &'a str,
    pub revision: i64,
    pub from: &'a str,
    pub to: &'a str,
    pub snapshot: Option<(&'a str, i64)>,
    pub summary: Option<&'a Value>,
    /// What an extension found in the Staged inventory, and on sale after its move.
    pub staged: Option<&'a Value>,
    pub live: Option<&'a Value>,
}

impl<'a> Ends<'a> {
    /// Without any proof, from the state it is in.
    fn of(run: &'a Run, to: &'a str) -> Self {
        Self {
            run: &run.id,
            reservation: &run.reservation,
            revision: run.revision,
            from: &run.state,
            to,
            snapshot: None,
            summary: None,
            staged: None,
            live: None,
        }
    }

    fn event(&self) -> Decided {
        let mut payload = json!({
            "runId": self.run,
            "reservationId": self.reservation,
            "expectedRevision": self.revision,
            "fromState": self.from,
            "toState": self.to,
            "verificationSnapshotId": self.snapshot.map(|(id, _)| id),
            "verificationSnapshotGeneration": self.snapshot.map(|(_, generation)| generation),
            "uploadAttemptedAt": null,
            "uploadFileName": null,
            "importSummary": self.summary,
            "stagedReadback": self.staged,
        });
        if let Some(live) = self.live {
            payload["liveReadback"] = live.clone();
        }
        Decided {
            kind: TRANSITIONED,
            payload,
        }
    }

    /// `settlementReceiptRunIdentity`: what was found is only told by its digest.
    pub fn settlement(&self) -> Value {
        let mut settlement = json!({
            "runId": self.run,
            "expectedRunRevision": self.revision,
            "fromState": self.from,
            "toState": self.to,
            "verificationSnapshotId": self.snapshot.map(|(id, _)| id),
            "verificationSnapshotGeneration": self.snapshot.map(|(_, generation)| generation),
            "uploadAttemptedAt": null,
            "uploadFileName": null,
            "importSummary": self.summary,
        });
        if self.staged.is_none() && self.live.is_none() {
            return settlement;
        }
        settlement["stagedReadback"] = json!(self.staged);
        if let Some(live) = self.live {
            settlement["liveReadback"] = live.clone();
        }
        sha256(&js::identity(&settlement)).into()
    }
}

/// `settleBoundRun`: the run's transition, stored and projected.
pub(super) async fn end_run(
    handler: &mut Handler<'_>,
    ends: &Ends<'_>,
    context: &Context,
) -> Result<(), Error> {
    let stream = stream(ends.run);
    // A run's first event is its revision 0.
    let loaded = ends.revision + 1;
    let event = [ends.event()];
    handler.append(context, &stream, loaded, &event).await?;
    let stored = handler.target_stream(&stream).await?;
    let fact = stored.last().filter(|fact| fact.version == loaded + 1);
    apply(handler, fact.ok_or(Error::State)?).await
}

/// `readRunOriginContext`: the tenant, audit and trace of the fact that began the run.
pub(super) async fn origin(handler: &Handler<'_>, run: &str) -> Result<Context, Error> {
    let found = rows(handler, sql::RUN_ORIGIN, &[Bind::text(stream(run))]).await?;
    context_of(found.first().ok_or(Error::State)?)
}

/// The run's members as a report tells them.
fn reported(said: &[(Fence, Outcome)]) -> Value {
    let outcomes = said.iter().map(|(fence, outcome)| {
        json!({
            "operationId": fence.operation,
            "attemptId": fence.attempt,
            "claimGeneration": fence.generation,
            "desiredStateSequence": fence.sequence,
            "outcome": outcome.json(),
        })
    });
    outcomes.collect()
}

/// `writeSettlementReceipt`.
async fn receipt(
    handler: &Handler<'_>,
    run: &Run,
    ends: &Ends<'_>,
    said: &[(Fence, Outcome)],
    at: &str,
) -> Result<(), Error> {
    let binds = [
        Bind::text(&run.reservation),
        Bind::text(run.claimant.json().to_string()),
        Bind::text(reported(said).to_string()),
        Bind::text(ends.settlement().to_string()),
        Bind::text(at),
    ];
    count(handler, sql::SETTLEMENT_RECEIPT, &binds)
        .await
        .map(drop)
}
