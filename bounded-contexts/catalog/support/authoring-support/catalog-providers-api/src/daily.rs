//! The page of the daily work: from what providers say of a scope to the items made of it. `daily.rs` of
//! the workbench's own crate says what the selection of an address asks for, and puts the page together.
//! Here that is read, one after another. An address with a reference to evidence is left to the
//! TypeScript API.

use crate::{
    routes::{Asking, now},
    workbench::{Baseline, baseline},
};
use chase_sets_api_mounts::{Answer, Caller, Failed, Query};
use chase_sets_catalog_api::requests::{
    NO_SCOPE_RECORD, candidates, observations, promotion_outcome, scope_record,
};
use chase_sets_catalog_integration_jobs_runner::postgres::{PROFILES, Reads, stored};
use chase_sets_catalog_promotions_api::{
    options::{EMPTY, Stored, whole},
    previewed,
};
use chase_sets_catalog_scope_sync_batch_runner::postgres::planned::{limited, planned_for_page};
use chase_sets_catalog_workbench::{
    daily::{self, Asked, Listed},
    lists::List,
    options, record,
    surface::Unfit,
};
use chase_sets_event_store::Session;
use chase_sets_projection_runner::postgres::Error;
use http::StatusCode;
use serde_json::{Value, json};
use tokio::sync::Mutex;
use tokio_postgres::{
    Row,
    types::{ToSql, Type},
};
use url::Url;

/// The page's own overview leaves out what became of the profiles.
const AUDIENCE: &str = "daily";
const UNAVAILABLE: &str = "Provider source options are unavailable.";

/// What a page is made from, or the answer where there is no page.
pub async fn read(asking: &Asking, caller: &Caller, url: &mut Url) -> Result<Read, Failed> {
    if daily::asks_for_evidence(url) {
        return Ok(Err(Answer::relayed()));
    }
    if let Some(id) = record::named(url) {
        let Some(own) = scope_record(&asking.catalog, &id).await? else {
            let code = "not_found";
            let answer = Answer::error(StatusCode::NOT_FOUND, code, NO_SCOPE_RECORD);
            return Ok(Err(answer));
        };
        *url = record::address(url, &own);
    }
    let baseline = baseline(asking, caller, url, Some(AUDIENCE)).await?;
    Ok(baseline.ok_or_else(Answer::relayed))
}

pub type Read = Result<Baseline, Answer>;

pub fn untold(_: Unfit) -> Failed {
    Failed("a page that cannot be told".into())
}

/// The lists that a scope is chosen from, as they are kept. A list that is wanted as the provider has it
/// now, and one that only the TypeScript can tell, leaves the whole request to it.
pub async fn source_options(
    asking: &Asking,
    caller: &Caller,
    mut url: Url,
) -> Result<Answer, Failed> {
    let baseline = match read(asking, caller, &mut url).await? {
        Ok(baseline) => baseline,
        Err(answer) => return Ok(answer),
    };
    let input = baseline.input(&url, caller);
    let asked = Asked::of(&input, &baseline.failures, &now()?).map_err(untold)?;
    let Some(wanted) = options::wanted(&input, &asked.context) else {
        return Ok(Answer::relayed());
    };
    let mut lists = Vec::with_capacity(wanted.len());
    for wanted in wanted {
        let query = Query::parse(Some(&wanted.query));
        let list = match whole(&asking.catalog, &asking.controls, &query).await {
            Ok(Stored::Left) => return Ok(Answer::relayed()),
            Ok(Stored::Page(page)) => List::of(&wanted.kind, page),
            Ok(Stored::Empty) => unread(EMPTY[1]),
            Err(_) => unread(UNAVAILABLE),
        };
        lists.push((wanted, list));
    }
    let told = options::listed(&input, &asked.context, &lists, &now()?).map_err(untold)?;
    Ok(Answer::ok(told))
}

fn unread(message: &str) -> List {
    List::Unread {
        code: EMPTY[0].into(),
        message: message.into(),
    }
}

pub async fn told(asking: &Asking, caller: &Caller, mut url: Url) -> Result<Answer, Failed> {
    let db = &asking.catalog;
    let baseline = match read(asking, caller, &mut url).await? {
        Ok(baseline) => baseline,
        Err(answer) => return Ok(answer),
    };
    let input = baseline.input(&url, caller);
    let asked = Asked::of(&input, &baseline.failures, &now()?).map_err(untold)?;

    // A list that cannot be read is named. The page is told without the rest, as if there were none.
    let listed = match &asked.observations {
        Some(query) => Some(observations(db, &Query::parse(Some(query))).await.ok()),
        None => None,
    };
    let query = asked.candidates();
    let waiting = Some(
        candidates(db, &Query::parse(Some(&query)), caller)
            .await
            .ok(),
    );
    let outcome = match asked.job() {
        Some(id) => promotion_outcome(db, id, caller).await.ok().flatten(),
        None => None,
    };
    let promotion = match asked.promotion(input.can_manage) {
        Some(sent) => previewed(db, &sent).await.ok(),
        None => None,
    };
    let mut reads = daily::Reads {
        observations: list(&listed)?,
        candidates: list(&waiting)?,
        outcome: outcome.as_ref().unwrap_or(&Value::Null),
        promotion: promotion.as_ref().unwrap_or(&Value::Null),
        planned: &Value::Null,
        limited: &[],
    };
    let (mut page, mut failures) = asked.told(&input, &reads, &now()?).map_err(untold)?;
    let scope = daily::sync_scope(&page);
    if !scope.is_null()
        && let Some((plan, units)) = plan(asking, &scope).await
    {
        reads.planned = &plan;
        reads.limited = &units;
        (page, failures) = asked.told(&input, &reads, &now()?).map_err(untold)?;
    }
    let scope = daily::sync_scope(&page);
    Ok(Answer::ok(json!({
        "readModel": page,
        "readModelFailures": failures,
        "catalogSyncScope": scope,
        "providerRefreshSchedules": [],
        "operatorSession": false,
    })))
}

/// What came of a list that was asked for, if it was.
fn list(told: &Option<Option<Value>>) -> Result<Listed<'_>, Failed> {
    Ok(match told {
        None => Listed::NotAsked,
        Some(None) => Listed::Unread,
        Some(Some(told)) => {
            let unread = || Failed("a list without items or their number".into());
            Listed::Read {
                items: told["items"].as_array().ok_or_else(unread)?,
                total: told["total"].as_i64().ok_or_else(unread)?,
            }
        }
    })
}

/// What a sync of the scope would ask each provider for, and which units only a batch may ask for. None
/// where that cannot be said. Scrydex is not asked what is left of the account, which no page tells.
async fn plan(asking: &Asking, scope: &Value) -> Option<(Value, Vec<String>)> {
    let mut db = asking.catalog.session().await.ok()?;
    // Half a megabyte that the page has read once already, and of which only the plan is kept.
    let versions = db.query_into(PROFILES, &[(&"", Type::TEXT)], |rows| {
        let versions = rows.iter().map(|row| stored(row).ok()?.ok());
        versions.collect::<Option<Vec<_>>>()
    });
    let versions = versions.await.ok()??;
    let db = Connection(Mutex::new(db));
    // The page names units before it knows the mappings of the set, so it cannot name the one for its cards.
    let plan = planned_for_page(&db, &asking.environment, &versions, scope).await;
    let plan = plan.ok()?.ok()?;
    let limited = limited(&db, &plan).await;
    // Where the limits are not known, no unit is offered that spends credits.
    let limited = limited.unwrap_or_else(|_| daily::spending(&plan));
    Some((plan, limited))
}

/// One connection, for the statements of the worker.
pub struct Connection(pub Mutex<Session>);

impl Reads for Connection {
    async fn read(
        &self,
        sql: &'static str,
        binds: &[(&(dyn ToSql + Sync), Type)],
    ) -> Result<Vec<Row>, Error> {
        let rows = self.0.lock().await.query(sql, binds).await;
        rows.map_err(|_| Error::Database)
    }
}
