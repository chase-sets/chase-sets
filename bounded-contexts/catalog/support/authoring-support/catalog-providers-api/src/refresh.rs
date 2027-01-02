//! Asks one provider now which series and sets it lists, and keeps what it answers:
//! `POST /refresh-schedule/{providerKey}/run`. The lane that does so on a schedule has the rules
//! (`provider-scope-discovery/api/provider-scope-refresh-runner`).

use crate::{CATALOG, routes::Asking};
use chase_sets_api_mounts::{Answer, Caller, Commits, Failed};
use chase_sets_catalog_provider_scope_refresh_runner::{
    cadence::CADENCES,
    postgres::{Order, Place, Ran, run_now},
};
use chase_sets_event_store::{
    Pool, Trace,
    room::{changes_only_databases, makes, sends},
};
use chase_sets_projection_runner::{
    js,
    postgres::{Audit, Error, Handler, append::Context},
};
use http::StatusCode;
use serde_json::json;
use std::{
    thread,
    time::{Duration, Instant},
};
use tokio::{runtime::Handle, sync::oneshot};
use tokio_postgres::Client;

/// What the schedule's own transactions are given.
const BRIEFLY: &str =
    "SET LOCAL statement_timeout = '5s'; SET LOCAL idle_in_transaction_session_timeout = '8s'";

/// Their sets are a part of one file with all they have, for which a host that answers requests has no room.
const LARGE: [&str; 3] = ["lorcanajson", "mtgjson", "ygojson"];
/// The most bytes read of a list.
pub const LONGEST_LIST: usize = 2 << 20;
/// What a refresh may hold of lists, pages and what is read from them.
const HELD: usize = 16 << 20;

/// The provider, if it is one that costs nothing, is asked on a schedule and lists its sets by themselves. The
/// TypeScript API answers for every other.
pub fn free(named: &str) -> Option<&'static str> {
    let named = js::trim(named).to_lowercase();
    let mut all = CADENCES.iter();
    all.find(|(provider, scheduled, ..)| *scheduled && *provider == named)
        .map(|(provider, ..)| *provider)
        .filter(|provider| !LARGE.contains(provider))
}

pub async fn run(
    asking: &Asking,
    caller: &Caller,
    trace: Option<&Trace>,
    commits: &Commits,
    provider: &'static str,
) -> Result<Answer, Failed> {
    let context = Context {
        audit: Audit {
            performed_by_user_id: caller.user_id.clone(),
            for_account_id: caller.account_id.clone(),
            tenant_id: caller.tenant_id.clone(),
        },
        trace_id: trace.map(|trace| trace.trace_id.clone()),
        span_id: trace.and_then(|trace| trace.span_id.clone()),
        parent_span_id: trace.and_then(|trace| trace.parent_span_id.clone()),
        trace_state: trace.and_then(|trace| trace.trace_state.clone()),
    };
    let by = format!("user:{}", caller.user_id);
    let (settings, db) = (asking.discovery.clone(), asking.catalog.clone());
    // The room is taken here, because nothing is counted on the thread below. So is a connection for a moment: where
    // none is free, the request can still be answered elsewhere.
    changes_only_databases();
    makes(HELD).await?;
    drop(db.session().await?);
    let (tell, told) = oneshot::channel();
    let runtime = Handle::current();
    // It goes on when whoever asked has left, since it took the provider's turn. The work of a transaction stays
    // on one thread, and a host that stops does not wait for this one.
    let run = move || {
        let mut place = Request {
            db,
            began: Instant::now(),
            stored: Vec::new(),
        };
        let order = Order {
            provider,
            by: &by,
            context,
        };
        let ran = runtime.block_on(run_now(&mut place, &settings, order));
        let _ = tell.send((ran, place.stored));
    };
    // From here on something may be stored, which the thread does not say for the request.
    sends();
    let thread = thread::Builder::new().name("provider-refresh".into());
    thread
        .spawn(run)
        .map_err(|_| Failed("no thread for a refresh".into()))?;
    let (ran, stored) = told
        .await
        .map_err(|_| Failed("a refresh was lost".into()))?;
    commits.record_ids(CATALOG, stored);
    let ran = ran.map_err(|error| Failed(format!("a provider was not refreshed: {error:?}")))?;
    Ok(answer(provider, &ran))
}

fn answer(provider: &str, ran: &Ran) -> Answer {
    let status = match ran.status {
        "failed" => StatusCode::BAD_GATEWAY,
        _ => StatusCode::OK,
    };
    let body = json!({
        "providerKey": provider,
        "status": ran.status,
        "observationCount": ran.count.options,
        "newObservationCount": ran.count.new,
        "mappingsProposed": ran.count.proposed,
        "errorMessage": ran.says,
    });
    Answer::new(status, body)
}

/// A request's run. Each transaction takes a connection for itself, so none is held while a provider is asked.
struct Request {
    db: Pool,
    began: Instant,
    /// The events that are kept by now.
    stored: Vec<(String, i64)>,
}

impl Place for Request {
    async fn on<T>(
        &mut self,
        work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Error>,
    ) -> Result<T, Error> {
        let wakes = self.db.wakes().is_some();
        let refused = |_| Error::Session;
        let mut session = self.db.session().await.map_err(refused)?;
        session.begin().await.map_err(refused)?;
        session.batch(BRIEFLY).await.map_err(refused)?;
        let lent = async |client: &Client, awaited: &dyn Fn() -> bool| {
            let mut handler = Handler::for_request(client, awaited, CATALOG, wakes);
            let done = work(&mut handler).await?;
            Ok((done, handler.told()))
        };
        match session.lend_here(&|| true, lent).await.map_err(refused)? {
            Ok((done, stored)) => {
                session.commit().await.map_err(refused)?;
                self.stored.extend(stored);
                Ok(done)
            }
            Err(error) => {
                // One that cannot be rolled back goes with its connection.
                let _ = session.rollback().await;
                Err(error)
            }
        }
    }

    async fn settle<T>(
        &mut self,
        work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Error>,
    ) -> Result<T, Error> {
        self.on(work).await
    }

    fn elapsed(&self) -> Duration {
        self.began.elapsed()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::CONTEXT;
    use chase_sets_catalog_provider_scope_refresh_runner::postgres::{Count, STOPS, WINDOWS};

    #[test]
    fn only_providers_that_are_free_are_asked_here() {
        for (named, provider) in [
            ("tcgdex", Some("tcgdex")),
            (" ScryFall\n", Some("scryfall")),
            ("lorcast", Some("lorcast")),
            ("ygoprodeck", Some("ygoprodeck")),
            ("lorcanajson", None),
            ("mtgjson", None),
            ("YGOJSON", None),
            ("scrydex", None),
            ("tcgplayer", None),
            ("nobody", None),
            ("", None),
        ] {
            assert_eq!(free(named), provider, "{named}");
        }
        for (provider, scheduled, costs, _) in CADENCES {
            assert!(!(scheduled && costs), "{provider}");
        }
        for large in LARGE {
            assert!(CADENCES.iter().any(|(provider, ..)| *provider == large));
        }
    }

    /// A stop that the host is not given would not stop anything.
    #[test]
    fn the_host_is_given_every_setting_that_stops_a_provider() {
        for name in STOPS.iter().chain([&WINDOWS, &"DEPLOYMENT_ENVIRONMENT"]) {
            let is_given = CONTEXT.settings.iter().any(|setting| setting.name == *name);
            assert!(is_given, "{name}");
        }
    }

    #[test]
    fn a_run_is_told_as_the_typescript_tells_it() {
        let count = Count {
            options: 3,
            new: 2,
            proposed: 1,
        };
        for (status, says, code) in [
            ("succeeded", None, 200),
            ("skipped-no-targets", None, 200),
            ("failed", Some("why".to_owned()), 502),
        ] {
            let told = answer(
                "tcgdex",
                &Ran {
                    status,
                    count,
                    says: says.clone(),
                },
            );
            assert_eq!(told.status, code);
            assert_eq!(
                told.body,
                json!({
                    "providerKey": "tcgdex",
                    "status": status,
                    "observationCount": 3,
                    "newObservationCount": 2,
                    "mappingsProposed": 1,
                    "errorMessage": says,
                })
            );
        }
    }
}
