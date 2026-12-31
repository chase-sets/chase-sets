//! How a seller ends a run of theirs: they release it, say that TCGplayer took nothing of its file, or show what
//! TCGplayer has after the import. `release`, `recordValidationCancellation` and `verify` of the TypeScript.
//!
//! The run, its members' updates and the receipt of both end in one transaction, by the code that ends the runs of
//! the worker's lane.

use super::{
    ACTION, INVALID, STALE, Stop, authorized, listings, required, revision, run::Run, verify::Proof,
};
use crate::{NAME, configuration::Which, sent};
use chase_sets_api_mounts::{Answer, Body, Commits, Failed, Query};
use chase_sets_channels_outbound_operations_runner::postgres::{
    bound::{Ending, end},
    writers::LinkOutcomes,
};
use chase_sets_event_store::{
    Client, Context, Pool, Session,
    room::{self, changes_only_databases},
};
use chase_sets_projection_runner::postgres::{Audit, Handler, append::Context as Acting};
use serde_json::Value;
use std::time::Instant;

/// What one row of a run comes to while the run ends, at most.
const MEMBER: usize = 12 * 1024;

/// Room for ending a run, before its transaction begins.
async fn has_room_for(run: &Run) -> Result<(), Stop> {
    room::makes(run.members().len().saturating_mul(MEMBER)).await?;
    Ok(())
}

/// One run of a seller's, and who ends it.
#[derive(Clone, Copy)]
pub struct Theirs<'a> {
    pub db: &'a Pool,
    /// Whose listings the run held paused.
    pub marketplace: &'a Pool,
    pub which: Which<'a>,
    pub run: &'a str,
    pub context: &'a Context,
    pub commits: &'a Commits,
}

impl Theirs<'_> {
    /// `POST /{connectionId}/manual-sync/runs/{runId}/release`
    pub async fn release(self, query: &Query, body: Body) -> Result<Answer, Failed> {
        self.give_up("abandoned", query, body).await
    }

    /// `POST /{connectionId}/manual-sync/runs/{runId}/validation-cancelled`
    pub async fn cancel(self, query: &Query, body: Body) -> Result<Answer, Failed> {
        self.give_up("validation-rejected", query, body).await
    }

    /// `POST /{connectionId}/manual-sync/runs/{runId}/verify`
    pub async fn verify(self, body: Body) -> Result<Answer, Failed> {
        let sent = match sent(body).await {
            Ok(sent) => sent.unwrap_or_default(),
            Err(refused) => return Ok(refused),
        };
        let proof = match Proof::read(&sent) {
            Ok(proof) => proof,
            Err(stop) => return stop.answer(),
        };
        match self.verified(proof).await {
            Ok(told) => Ok(Answer::ok(told)),
            Err(stop) => stop.answer(),
        }
    }

    async fn give_up(self, to: &'static str, query: &Query, body: Body) -> Result<Answer, Failed> {
        let body = match body.read().await {
            Ok(body) => body,
            Err(refused) => return Ok(refused),
        };
        let stop = match is_empty(&body).then(|| self.fence(query)) {
            Some(Ok(revision)) => match self.given_up(revision, to).await {
                Ok(told) => return Ok(Answer::ok(told)),
                Err(stop) => stop,
            },
            Some(Err(stop)) => stop,
            None => INVALID,
        };
        stop.answer()
    }

    /// `runFence`: the revision the caller saw.
    pub(super) fn fence(&self, query: &Query) -> Result<i64, Stop> {
        required(Some(self.which.id))?;
        required(Some(self.run))?;
        let seen = query.get("expectedRevision").ok_or(INVALID)?;
        revision(&Value::from(seen))
    }

    async fn given_up(self, revision: i64, to: &'static str) -> Result<Value, Stop> {
        let (mut session, run) = self.begin(revision, "claimed").await?;
        if !run.is_null("upload_attempted_at")? {
            return Err(ACTION);
        }
        has_room_for(&run).await?;
        session.begin().await?;
        let ends = Ends::of(&run, revision, "claimed", to)?;
        let run = self.end(session, run, ends).await?;
        let paused = listings::Ended::of(&run)?;
        let told = run.told()?;
        // The run has ended, so what keeps its listings from sale is not the answer's.
        listings::offer_back(self, paused, Instant::now()).await;
        Ok(told)
    }

    async fn verified(self, proof: Proof) -> Result<Value, Stop> {
        let (mut session, run) = self.begin(proof.revision, "awaiting-verification").await?;
        let generation = proof.generation(&mut session, self.which.id).await?;
        let is_applied = proof.shows(&mut session, &run, generation).await?;
        let to = match is_applied {
            true => "applied",
            false => "application-unknown",
        };
        has_room_for(&run).await?;
        session.begin().await?;
        let ends = Ends {
            snapshot: Some((proof.snapshot, generation)),
            summary: Some(proof.summary),
            ..Ends::of(&run, proof.revision, "awaiting-verification", to)?
        };
        Ok(self.end(session, run, ends).await?.told()?)
    }

    /// `authorizeRun` and `assertManualRunAction`: the run, while it is as the caller saw it.
    pub(super) async fn begin(&self, revision: i64, state: &str) -> Result<(Session, Run), Stop> {
        changes_only_databases();
        authorized(self.db, self.which).await?;
        let mut session = self.db.session().await?;
        let run = Run::read(&mut session, self.run).await?.ok_or(ACTION)?;
        let is_theirs = run.text("connection_id")? == self.which.id
            && run.text("claimant_kind")? == "manual"
            && run.revision()? == revision
            && run.text("state")? == state
            && run.is_whole()?;
        is_theirs.then_some((session, run)).ok_or(ACTION)
    }

    /// Ends the run in the session's transaction, and answers with it as it is then.
    async fn end(&self, session: Session, run: Run, ends: Ends) -> Result<Run, Stop> {
        let (acting, wakes) = (acting(self.context), self.db.wakes().is_some());
        let work = async move |client: &Client, awaited: &dyn Fn() -> bool| {
            let mut handler = Handler::for_request(client, awaited, NAME, wakes);
            let snapshot = ends.snapshot.as_ref();
            let ending = Ending {
                run: &ends.run,
                reservation: &ends.reservation,
                revision: ends.revision,
                state: ends.state,
                to: ends.to,
                snapshot: snapshot.map(|(id, generation)| (id.as_str(), *generation)),
                summary: ends.summary.as_ref(),
            };
            end(&mut handler, &mut LinkOutcomes, &ending, &acting).await
        };
        let (mut session, done) = session.lend(work).await?;
        match done {
            Ok(true) => {}
            // Somebody else ended it otherwise, or changed it first.
            Ok(false) => return Err(STALE),
            Err(error) => return Err(Failed(format!("a run was not ended: {error:?}")).into()),
        }
        let run = run.again(&mut session).await?;
        session.commit().await?;
        Ok(run)
    }
}

/// `hasEmptyBody`. A text is read without the mark that may stand at its start.
pub fn is_empty(body: &[u8]) -> bool {
    matches!(body, b"" | b"\xef\xbb\xbf")
}

/// An end that the work which makes it keeps for itself.
struct Ends {
    run: String,
    reservation: String,
    revision: i64,
    state: &'static str,
    to: &'static str,
    snapshot: Option<(String, i64)>,
    summary: Option<Value>,
}

impl Ends {
    fn of(run: &Run, revision: i64, state: &'static str, to: &'static str) -> Result<Self, Failed> {
        Ok(Self {
            run: run.text("run_id")?.to_owned(),
            reservation: run.text("reservation_id")?.to_owned(),
            revision,
            state,
            to,
            snapshot: None,
            summary: None,
        })
    }
}

/// Who changes something, as the worker's runners say it.
pub fn acting(context: &Context) -> Acting {
    let trace = context.trace.as_ref();
    let of = |read: fn(&chase_sets_event_store::Trace) -> Option<String>| trace.and_then(read);
    Acting {
        audit: Audit {
            performed_by_user_id: context.performed_by_user_id.clone(),
            for_account_id: context.for_account_id.clone(),
            tenant_id: context.tenant_id.clone(),
        },
        trace_id: of(|trace| Some(trace.trace_id.clone())),
        span_id: of(|trace| trace.span_id.clone()),
        parent_span_id: of(|trace| trace.parent_span_id.clone()),
        trace_state: of(|trace| trace.trace_state.clone()),
    }
}
