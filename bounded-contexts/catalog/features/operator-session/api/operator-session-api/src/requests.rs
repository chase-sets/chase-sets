//! What the extension is to look at next: `currentObservation` of `market-observations.ts`. What it then
//! reads of a provider's pages it reads in the operator's own browser.

use crate::{CATALOG, OperatorSession, Refused, grants};
use chase_sets_api_mounts::{Answer, Call, origin};
use chase_sets_catalog_scope_sync_batch_runner::postgres::{Closed, Current, Settings, current};
use chase_sets_event_store::DbError;
use chase_sets_projection_runner::postgres::Handler;
use http::StatusCode;
use serde_json::json;
use std::sync::Arc;
use tokio_postgres::Client;

/// Where an operator's pages are, and how the requests call that.
pub const ENVIRONMENTS: [(&str, &str); 2] = [
    ("https://admin.staging.chasesets.com", "staging"),
    ("https://admin.chasesets.com", "production"),
];

impl OperatorSession {
    /// The environment whose operators reach this host at the address the request was sent to.
    pub fn environment(&self, call: &Call) -> Result<&'static str, Refused> {
        let own = origin::of(|name| call.header(name), self.trusts_forwarded);
        let known = ENVIRONMENTS
            .iter()
            .find(|(at, _)| own.as_deref() == Some(*at));
        let refused = || Refused::told(StatusCode::FORBIDDEN, "environment-refused");
        known.map(|(_, name)| *name).ok_or_else(refused)
    }

    pub async fn current(&self, call: Call, imports: &Arc<Settings>) -> Result<Answer, Refused> {
        let observer = self.observer(grants::sent(&call)).await?;
        let versions: Vec<&str> = call.query.all("version").collect();
        match versions.as_slice() {
            // The requests of the first version have no source.
            [] | ["1"] => {
                let code = "request-source-unavailable";
                return Err(Refused::told(StatusCode::SERVICE_UNAVAILABLE, code));
            }
            ["2"] => {}
            _ => return Err(Refused::told(StatusCode::BAD_REQUEST, "invalid-route")),
        }
        let environment = self.environment(&call)?;
        let given = self.given(observer.grant, environment, imports).await;
        let given = given.map_err(|why| Refused::later("observation-store-unavailable", &why))?;
        // The grant may have been ended since it was looked at.
        let Current { request, closed } = given.ok_or_else(Refused::no_grant)?;
        closed.iter().for_each(tell);
        Ok(Answer::ok(
            json!({ "contractVersion": 2, "request": request }),
        ))
    }

    async fn given(
        &self,
        grant: String,
        environment: &'static str,
        imports: &Arc<Settings>,
    ) -> Result<Option<Current>, String> {
        let lost = |why: DbError| why.to_string();
        let (wakes, imports) = (self.catalog.wakes().is_some(), imports.clone());
        let mut session = self.catalog.session().await.map_err(lost)?;
        session.begin().await.map_err(lost)?;
        let work = async move |client: &Client, awaited: &dyn Fn() -> bool| {
            let handler = Handler::for_request(client, awaited, CATALOG, wakes);
            current(&handler, &imports, &grant, environment).await
        };
        let (mut session, given) = session.lend(work).await.map_err(lost)?;
        let given = given.map_err(|why| format!("{why:?}"))?;
        session.commit().await.map_err(lost)?;
        Ok(given)
    }
}

/// A request that nobody answered, for who runs the platform.
pub fn tell(closed: &Closed) {
    let shape = closed.detail.shape.as_ref().map(ToString::to_string);
    tracing::warn!(
        operation = "catalog.extension-child.failed",
        jobId = closed.job,
        jobKind = closed.kind,
        unitKey = closed.unit,
        failureCode = closed.code,
        reason = closed.origin,
        endpointCode = closed.detail.endpoint,
        responseShape = shape,
        "A request for the operators' extension was closed without an answer."
    );
}
