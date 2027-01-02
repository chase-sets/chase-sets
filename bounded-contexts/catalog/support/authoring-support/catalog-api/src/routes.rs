//! The routes themselves: who may call each, and the handler behind it. `support/api.ts` and the
//! route files of the features it mounts.

use crate::{
    NAME, Stop, acceptance, aliases, attention, authored, batches, blueprints, bulk,
    categories::{self, Category},
    command::Commands,
    components, contents, coverage, dimensions, discoveries, fields, held, impact, import_changes,
    imports, items, jobs, mappings, measures, observation, observations, profiles, publishing,
    queue,
    references::{self, ReferenceRecord, ReferenceType},
    review_jobs, reviewing, reviews, schedule, scope_promotion, scope_states, scopes, sent,
    table::Table,
    templates::{self, Template},
};
use chase_sets_api_mounts::{
    Access, Answer, Answering, Answers, Asked, Body, Call, Caller, Context, Failed, Hosted, Mount,
    Params, Projection, Refusals, Relayed, Rule, Setting, Subscription, Waits,
};
use chase_sets_event_store::{self as store, Pool, room::changes_only_databases};
use chase_sets_projection_runner::js;
use http::{Method, StatusCode};
use serde_json::Value;
use std::sync::Arc;

const MARKETPLACE: &str = "marketplace";
const DEPLOYMENT: &str = "DEPLOYMENT_ENVIRONMENT";
const NODE: &str = "NODE_ENV";

const fn setting(name: &'static str) -> Setting {
    Setting {
        name,
        is_needed: false,
    }
}

const REFUSALS: Refusals = Refusals {
    signed_out: Some("Authentication required."),
    forbidden: Some("Forbidden."),
};

const fn read(path: &'static str) -> Rule {
    read_after(path, Waits::All)
}

/// A read of the lines alone, which waits for nothing but them.
const fn read_lines(path: &'static str) -> Rule {
    read_after(path, Waits::On(&["catalog-product-contents-projection"]))
}

/// The list of items, which reads the tables of three projections.
const fn read_items(path: &'static str) -> Rule {
    read_after(
        path,
        Waits::On(&[
            "catalog-admin-catalog-item-projection",
            "catalog-item-projection",
            "catalog-blueprint-projection",
        ]),
    )
}

/// One item, whose display identity is resolved from what the tables of five projections hold.
const fn read_item(path: &'static str) -> Rule {
    read_after(
        path,
        Waits::On(&[
            "catalog-admin-catalog-item-projection",
            "catalog-item-projection",
            "catalog-field-projection",
            "catalog-display-template-projection",
            "catalog-alias-projection",
        ]),
    )
}

const fn read_after(path: &'static str, waits: Waits) -> Rule {
    Rule {
        method: Method::GET,
        path,
        access: Access::Permission("catalog.view"),
        refusals: REFUSALS,
        waits,
    }
}

const fn relayed(path: &'static str) -> Relayed {
    Relayed {
        method: Method::GET,
        path,
        asked: None,
    }
}

/// A preview changes nothing, and is still only for those who may change something.
const fn manage(method: Method, path: &'static str) -> Rule {
    Rule {
        method,
        path,
        access: Access::Permission("catalog.manage"),
        refusals: REFUSALS,
        waits: Waits::None,
    }
}

const fn post(path: &'static str) -> Rule {
    manage(Method::POST, path)
}

const fn put(path: &'static str) -> Rule {
    manage(Method::PUT, path)
}

const fn patch(path: &'static str) -> Rule {
    manage(Method::PATCH, path)
}

const fn delete(path: &'static str) -> Rule {
    manage(Method::DELETE, path)
}

/// Every one applies the context's own events. Each checkpoint carries its version.
macro_rules! projections {
    ($($name:literal $version:literal)+) => {
        &[$(Projection {
            context: NAME,
            name: $name,
            subscriptions: &[Subscription {
                source: NAME,
                checkpoint: concat!($name, ":catalog:", $version),
            }],
        }),+]
    };
}

/// What a read of the Catalog waits for where nobody says which of them it needs.
pub const PROJECTIONS: &[Projection] = projections! {
    "catalog-dimension-projection" "v1"
    "catalog-display-template-projection" "v1"
    "catalog-field-projection" "v1"
    "catalog-reference-data-projection" "v1"
    "catalog-component-projection" "v1"
    "catalog-admin-component-detail-projection" "v1"
    "catalog-blueprint-projection" "v1"
    "catalog-admin-blueprint-detail-projection" "v1"
    "catalog-category-projection" "v1"
    "catalog-admin-category-projection" "v1"
    "catalog-item-projection" "v1"
    "catalog-admin-catalog-item-projection" "v1"
    "catalog-product-contents-projection" "v1"
    "catalog-product-measures-projection" "v1"
    "catalog-scope-registry-projection" "v1"
    "catalog-provider-scope-mapping-projection" "v1"
    "catalog-source-observation-projection" "v1"
    "catalog-alias-projection" "v1"
    "catalog-attention-dismissal-projection" "v1"
    "catalog-product-measure-resolution" "v2"
};

pub static CONTEXT: Context = Context {
    mount: &Mount {
        name: NAME,
        rules: &[
            read(dimensions::ALL),
            post(dimensions::ALL),
            post(dimensions::PREVIEW),
            post(dimensions::CONFIRM),
            read(dimensions::ONE),
            put(dimensions::ONE),
            post(dimensions::OPTIONS),
            put(dimensions::ORDER),
            put(dimensions::OPTION),
            post(dimensions::DEPRECATE_OPTION),
            post(dimensions::REACTIVATE_OPTION),
            post(dimensions::ACTIVATE),
            post(dimensions::DEPRECATE),
            post(dimensions::ARCHIVE),
            read(fields::ALL),
            post(fields::ALL),
            post(fields::PREVIEW),
            post(fields::CONFIRM),
            read(fields::ONE),
            put(fields::ONE),
            post(fields::ACTIVATE),
            post(fields::DEPRECATE),
            post(fields::ARCHIVE),
            read(components::ALL),
            post(components::ALL),
            post(components::PREVIEW),
            post(components::CONFIRM),
            read(components::ONE),
            put(components::ONE),
            post(components::FIELD_RULES),
            delete(components::FIELD_RULE),
            post(components::DIMENSION_RULES),
            delete(components::DIMENSION_RULE),
            post(components::ACTIVATE),
            post(components::DEPRECATE),
            post(components::ARCHIVE),
            read(blueprints::ALL),
            post(blueprints::ALL),
            post(blueprints::PREVIEW),
            post(blueprints::CONFIRM),
            read(blueprints::ONE),
            put(blueprints::ONE),
            post(blueprints::COMPONENT),
            delete(blueprints::COMPONENT),
            put(blueprints::FIELDS),
            put(blueprints::DIMENSIONS),
            put(blueprints::ORDER),
            post(blueprints::PUBLISH),
            post(blueprints::DEPRECATE),
            post(blueprints::ARCHIVE),
            read(categories::ALL),
            post(categories::ALL),
            post(categories::PREVIEW),
            post(categories::CONFIRM),
            read(categories::ONE),
            put(categories::ONE),
            post(categories::PUBLISH),
            post(categories::DEPRECATE),
            post(categories::ARCHIVE),
            read_items(items::ALL),
            post(items::ALL),
            post(items::PREVIEW),
            post(items::CONFIRM),
            post(items::EDIT_PREVIEW),
            post(items::EDIT_CONFIRM),
            post(items::REMOVAL_PREVIEW),
            post(items::REMOVAL_CONFIRM),
            post(items::PUBLISH_PREVIEW),
            post(items::PUBLISH_CONFIRM),
            read(items::BY_GTIN),
            read_item(items::ONE),
            delete(items::ONE),
            post(items::BLUEPRINT),
            put(items::FIELD),
            delete(items::FIELD),
            post(items::CATEGORY),
            delete(items::CATEGORY),
            put(items::METADATA),
            put(items::TAGS),
            put(items::IMAGE_URLS),
            put(items::IMAGE_FALLBACK),
            delete(items::IMAGE_FALLBACK),
            put(items::PRODUCT_REFERENCE),
            delete(items::PRODUCT_REFERENCE),
            put(items::ITEM_REFERENCE),
            delete(items::ITEM_REFERENCE),
            put(items::GTIN),
            delete(items::GTIN),
            post(items::ARCHIVE),
            post(items::PUBLISH),
            read(contents::TYPES),
            read(contents::POLICIES),
            read_lines(contents::CONTAINER),
            put(contents::CONTAINER),
            delete(contents::CONTAINER),
            read(contents::AUTHORING),
            read_lines(contents::CONTAINED),
            read(templates::ALL),
            post(templates::ALL),
            read(templates::ONE),
            put(templates::ONE),
            post(templates::PUBLISH),
            post(templates::DEPRECATE),
            post(templates::ARCHIVE),
            read(references::types::ALL),
            post(references::types::ALL),
            post(references::types::PREVIEW),
            post(references::types::CONFIRM),
            read(references::types::ONE),
            put(references::types::ONE),
            post(references::types::PUBLISH),
            post(references::types::DEPRECATE),
            post(references::types::ARCHIVE),
            read(references::records::ALL),
            post(references::records::ALL),
            post(references::records::PREVIEW),
            post(references::records::CONFIRM),
            read(references::records::ONE),
            put(references::records::ONE),
            post(references::records::PUBLISH),
            post(references::records::DEPRECATE),
            post(references::records::ARCHIVE),
            read(scopes::ALL),
            read(scopes::ONE),
            read(scopes::JOURNEY),
            read(aliases::REVIEW),
            post(reviews::ALIASES),
            read(mappings::INBOX),
            read(coverage::ONE),
            post(reviews::MAPPINGS),
            post(reviews::PROPOSE),
            read(schedule::ALL),
            post(schedule::PAUSE),
            post(schedule::RESUME),
            read(discoveries::OBSERVATIONS),
            read(discoveries::PROPOSALS),
            post(acceptance::ACCEPT),
            post(attention::COMMANDS),
            read(jobs::ACTIVE),
            read(jobs::ONE),
            read(jobs::EVENTS),
            // The first of those that fit a path answers it, and an observation can have any id.
            post(review_jobs::DEFER),
            post(review_jobs::REJECT),
            post(review_jobs::REJECT_JOBS),
            post(review_jobs::CANDIDATES),
            post(review_jobs::CANCEL),
            post(reviewing::PROMOTE),
            post(reviewing::SPLIT),
            post(reviewing::UPDATE),
            post(reviewing::IGNORE),
            post(reviewing::DEFER),
            post(observation::REJECT),
            read(batches::ONE),
            post(batches::CANCEL),
            post(batches::RESUME),
            post(batches::RETRY),
            post(held::RESOLVE),
            read(measures::ALL),
            post(measures::ALL),
            post(measures::PREVIEW),
            put(measures::ONE),
            post(measures::ARCHIVE),
            read(profiles::ALL),
            post(profiles::CLONE),
            post(profiles::ROLLBACK),
            post(profiles::RETIRE),
            post(profiles::DEPRECATE),
            patch(profiles::PART),
            read(impact::LIFECYCLE),
            post(impact::REAPPLY),
            post(impact::PREVIEW),
            post(scope_states::STATE),
            read(observations::ALL),
            read(observations::CANDIDATES),
            read(observations::FAILED_JOBS),
            read(observations::JOBS),
            read(observations::OUTCOME),
            // Before the evidence: a job can be called that, an observation cannot be called `bulk-jobs`
            // or `integration-jobs`.
            read(observations::JOB),
            read(observations::JOB_EVENTS),
            read(scope_promotion::ONE),
            read(imports::ACTIVE),
            read(imports::ONE),
            read(imports::EVENTS),
            read(imports::RUN),
            post(import_changes::CANCEL),
            post(import_changes::RETRY),
            post(import_changes::RESUME),
            read(observations::ONE),
            read(observations::EVIDENCE),
        ],
        // An observation's id could stand there.
        relayed: &[
            relayed(observations::OPTIONS),
            relayed(observations::SURFACE),
            // A file that this host has no room for. The TypeScript API takes up to 16 MiB.
            Relayed {
                method: Method::POST,
                path: held::RESOLVE,
                asked: Some(Asked::Larger(held::LARGEST)),
            },
        ],
        projections: PROJECTIONS,
    },
    // Where the requests are that rest on what an item is in.
    reads: &[MARKETPLACE],
    settings: &[setting(DEPLOYMENT), setting(NODE)],
    answers: |hosted| {
        Arc::new(Routes {
            environment: environment(hosted),
            catalog: hosted.database(NAME),
            marketplace: hosted.database(MARKETPLACE),
        })
    },
};

/// The name of this environment in the keys that the API and the workers lock by.
pub(crate) fn environment(hosted: &Hosted) -> String {
    let set = |name| {
        let value = js::trim(hosted.setting(name)?);
        (!value.is_empty()).then(|| value.to_owned())
    };
    set(DEPLOYMENT)
        .or_else(|| set(NODE))
        .unwrap_or_else(|| "runtime".into())
}

struct Routes {
    /// Whose ledger of paid requests a change of a batch takes its turn by.
    environment: String,
    catalog: Pool,
    marketplace: Pool,
}

impl Answers for Routes {
    fn answer(self: Arc<Self>, rule: &'static Rule, call: Call) -> Answering {
        Box::pin(async move {
            match self.handle(rule, call).await {
                Ok(answer) | Err(Stop::Told(answer)) => Ok(answer),
                Err(Stop::Failed(failed)) => Err(failed),
            }
        })
    }
}

impl Routes {
    async fn handle(&self, rule: &Rule, call: Call) -> Result<Answer, Stop> {
        use references::{records, types};
        let db = &self.catalog;
        let rule = (rule.method.as_str(), rule.path);
        if rule.0 == "GET"
            && let Some(answer) = contents::read(db, rule.1, &call.params, &call.query).await?
        {
            return Ok(answer);
        }
        if rule.0 == "GET"
            && let Some(answer) =
                observations::read(db, rule.1, &call.params, &call.query, call.signed_in()?).await?
        {
            return Ok(answer);
        }
        let id = call.params.get("id");
        Ok(match rule {
            ("GET", dimensions::ALL) => Answer::ok(dimensions::TABLE.page(db, &call.query).await?),
            ("GET", dimensions::ONE) => {
                found(dimensions::detail(db, id).await?, dimensions::NOT_FOUND)
            }
            ("GET", fields::ALL) => Answer::ok(fields::TABLE.page(db, &call.query).await?),
            ("GET", fields::ONE) => found(fields::TABLE.row(db, id).await?, fields::NOT_FOUND),
            ("GET", components::ALL) => Answer::ok(components::TABLE.page(db, &call.query).await?),
            ("GET", components::ONE) => {
                found(components::TABLE.row(db, id).await?, components::NOT_FOUND)
            }
            ("GET", blueprints::ALL) => Answer::ok(blueprints::TABLE.page(db, &call.query).await?),
            ("GET", blueprints::ONE) => {
                found(blueprints::TABLE.row(db, id).await?, blueprints::NOT_FOUND)
            }
            ("GET", categories::ALL) => Answer::ok(categories::TABLE.page(db, &call.query).await?),
            ("GET", categories::ONE) => {
                found(categories::TABLE.row(db, id).await?, categories::NOT_FOUND)
            }
            ("GET", items::ALL) => Answer::ok(items::page(db, &call.query).await?),
            ("GET", items::BY_GTIN) => {
                let row = items::by_gtin(db, call.params.get("gtin")).await?;
                found(row, items::GTIN_NOT_FOUND)
            }
            ("GET", items::ONE) => found(publishing::detail(db, id).await?, publishing::NOT_FOUND),
            ("GET", templates::ALL) => Answer::ok(templates::TABLE.page(db, &call.query).await?),
            ("GET", templates::ONE) => {
                found(templates::TABLE.row(db, id).await?, templates::NOT_FOUND)
            }
            ("GET", types::ALL) => Answer::ok(types::TABLE.page(db, &call.query).await?),
            ("GET", types::ONE) => found(types::TABLE.row(db, id).await?, types::NOT_FOUND),
            ("GET", records::ALL) => Answer::ok(records::TABLE.page(db, &call.query).await?),
            ("GET", records::ONE) => found(records::TABLE.row(db, id).await?, records::NOT_FOUND),
            ("GET", scopes::ALL) => Answer::ok(scopes::list(db, &call.query).await?),
            ("GET", scopes::ONE) => found(scopes::one(db, id).await?, scopes::NOT_FOUND),
            ("GET", scopes::JOURNEY) => found(scopes::journey(db, id).await?, scopes::NOT_FOUND),
            ("GET", aliases::REVIEW) => Answer::ok(aliases::review(db, &call.query).await?),
            ("GET", mappings::INBOX) => Answer::ok(mappings::inbox(db, &call.query).await?),
            ("GET", coverage::ONE) => {
                let set = call.params.get("scopeRecordId");
                found(coverage::one(db, set).await?, coverage::NOT_FOUND)
            }
            ("GET", measures::ALL) => Answer::ok(measures::list(db).await?),
            ("GET", profiles::ALL) => Answer::ok(profiles::all(db).await?),
            ("GET", impact::LIFECYCLE) => {
                let caller = call.signed_in()?;
                impact::lifecycle(db, caller, &call.params, &call.query).await?
            }
            ("POST", impact::REAPPLY) => {
                let caller = call.signed_in()?.clone();
                impact::reapply(db, &caller, call.body).await?
            }
            ("POST", impact::PREVIEW) => impact::preview(db, call.body).await?,
            ("POST", scope_states::STATE) => scope_states::list(db, call.body).await?,
            ("GET", schedule::ALL) => Answer::ok(schedule::list(db).await?),
            ("POST", path @ (schedule::PAUSE | schedule::RESUME)) => {
                let (provider, caller) =
                    (call.params.get("providerKey"), call.signed_in()?.clone());
                let body = (path == schedule::PAUSE).then_some(call.body);
                schedule::set(db, provider, &caller, body).await?
            }
            ("GET", discoveries::OBSERVATIONS) => {
                Answer::ok(discoveries::observations(db, &call.query).await?)
            }
            ("GET", discoveries::PROPOSALS) => {
                Answer::ok(discoveries::proposals(db, &call.query).await?)
            }
            ("GET", jobs::ACTIVE) => Answer::ok(jobs::active(db, call.signed_in()?).await?),
            ("GET", jobs::ONE) => {
                let id = call.params.get("jobId").to_owned();
                let job = jobs::one(db.clone(), id, call.signed_in()?.clone()).await?;
                found(job, jobs::NOT_FOUND)
            }
            ("GET", jobs::EVENTS) => jobs::watched(db, call).await?,
            ("GET", observations::JOB_EVENTS) => observations::watched(db, call).await?,
            ("GET", imports::ACTIVE) => Answer::ok(imports::active(db, call.signed_in()?).await?),
            ("GET", imports::ONE) => {
                let id = call.params.get("jobId").to_owned();
                let job = imports::one(db.clone(), id, call.signed_in()?.clone()).await?;
                found(job, imports::NOT_FOUND)
            }
            ("GET", imports::EVENTS) => imports::watched(db, call).await?,
            ("GET", imports::RUN) => {
                let id = call.params.get("syncRunId");
                let run = imports::run(db, id, call.signed_in()?).await?;
                found(run, imports::RUN_NOT_FOUND)
            }
            (
                "POST",
                path @ (import_changes::CANCEL | import_changes::RETRY | import_changes::RESUME),
            ) => {
                let id = call.params.get("jobId");
                changes_only_databases();
                import_changes::command(db, path, id, call.signed_in()?).await?
            }
            ("GET", batches::ONE) => {
                batches::one(db, call.params.get("batchId"), call.signed_in()?).await?
            }
            ("POST", path @ (batches::CANCEL | batches::RESUME)) => {
                let id = call.params.get("batchId");
                changes_only_databases();
                batches::command(db, &self.environment, path, (id, ""), call.signed_in()?).await?
            }
            ("POST", held::RESOLVE) => held::resolve(db, call).await?,
            ("POST", batches::RETRY) => {
                let (id, set) = (call.params.get("batchId"), call.params.get("scopeRecordId"));
                changes_only_databases();
                let caller = call.signed_in()?;
                batches::command(db, &self.environment, batches::RETRY, (id, set), caller).await?
            }
            ("POST", types::PREVIEW) => preview(db, &types::TABLE, call.body).await?,
            ("POST", records::PREVIEW) => preview(db, &records::TABLE, call.body).await?,
            ("POST", dimensions::PREVIEW) => preview(db, &dimensions::TABLE, call.body).await?,
            ("POST", fields::PREVIEW) => preview(db, &fields::TABLE, call.body).await?,
            ("POST", components::PREVIEW) => preview(db, &components::TABLE, call.body).await?,
            ("POST", blueprints::PREVIEW) => preview(db, &blueprints::TABLE, call.body).await?,
            ("POST", categories::PREVIEW) => preview(db, &categories::TABLE, call.body).await?,
            ("POST", items::PREVIEW) => {
                let sent = said(call.body).await?;
                Answer::ok(bulk::preview(db, &items::TABLE, &items::ACTIONS, &sent).await?)
            }
            ("POST", items::EDIT_PREVIEW) => {
                Answer::ok(items::edit_preview(db, &said(call.body).await?).await?)
            }
            ("POST", items::REMOVAL_PREVIEW) => {
                Answer::ok(items::removal_preview(db, &said(call.body).await?).await?)
            }
            ("POST", items::PUBLISH_PREVIEW) => {
                Answer::ok(publishing::preview(db, &sent::json(call.body).await?).await?)
            }
            ("POST", path) if path.ends_with("/confirm") => return self.confirm(path, call).await,
            _ => return self.command(rule, call).await,
        })
    }

    /// Leaves a change of many records to the workers.
    async fn confirm(&self, path: &str, call: Call) -> Result<Answer, Stop> {
        use bulk::confirmed;
        use references::{records, types};
        let db = &self.catalog;
        let caller = call.signed_in()?.clone();
        let work = if path == items::PUBLISH_CONFIRM {
            publishing::confirmed(&sent::json(call.body).await?)?
        } else {
            let sent = &said(call.body).await?;
            match path {
                dimensions::CONFIRM => {
                    confirmed(db, &dimensions::TABLE, "dimensions", sent).await?
                }
                fields::CONFIRM => confirmed(db, &fields::TABLE, "fields", sent).await?,
                components::CONFIRM => {
                    confirmed(db, &components::TABLE, "components", sent).await?
                }
                blueprints::CONFIRM => {
                    confirmed(db, &blueprints::TABLE, "blueprints", sent).await?
                }
                categories::CONFIRM => {
                    confirmed(db, &categories::TABLE, "categories", sent).await?
                }
                types::CONFIRM => confirmed(db, &types::TABLE, "reference-types", sent).await?,
                records::CONFIRM => {
                    confirmed(db, &records::TABLE, "reference-records", sent).await?
                }
                items::CONFIRM => confirmed(db, &items::TABLE, "items", sent).await?,
                items::EDIT_CONFIRM => items::edit_confirmed(db, sent).await?,
                items::REMOVAL_CONFIRM => items::removal_confirmed(db, sent).await?,
                _ => return Err(unhandled().into()),
            }
        };
        queue::add(db, &caller, call.trace.as_ref(), &work).await
    }

    async fn command(&self, rule: (&str, &str), call: Call) -> Result<Answer, Stop> {
        let caller = call.signed_in()?.clone();
        let commands = Commands {
            db: &self.catalog,
            requests: &self.marketplace,
            context: store::Context {
                tenant_id: caller.tenant_id.clone(),
                performed_by_user_id: caller.user_id.clone(),
                for_account_id: caller.account_id.clone(),
                trace: call.trace.clone(),
            },
            commits: &call.commits,
        };
        let if_match = call.header("if-match");
        let (params, body) = (&call.params, call.body);
        if rule.1.starts_with(profiles::ALL) {
            let asked = (params, &call.query, if_match.as_deref());
            let answer = profiles::command((commands.db, &caller), rule.1, asked, body).await?;
            return answer.ok_or_else(|| unhandled().into());
        }
        if rule == ("POST", items::PUBLISH) {
            return publishing::publish(&commands, params, body).await;
        }
        if rule.1 == attention::COMMANDS {
            return attention::command(&commands, body).await;
        }
        if rule.1.starts_with(observations::ALL) {
            return reviewed(&commands, &caller, rule.1, params, body).await;
        }
        let is_about = |all| rule.1.starts_with(all);
        let answer = if is_about(dimensions::ALL) {
            dimensions::command(&commands, rule, params, body).await?
        } else if is_about(fields::ALL) {
            fields::command(&commands, rule, params, body).await?
        } else if is_about(components::ALL) {
            components::command(&commands, rule, params, body).await?
        } else if is_about(blueprints::ALL) {
            blueprints::command(&commands, rule, params, body).await?
        } else if is_about(categories::ALL) {
            authored::command::<Category>(&commands, rule, params, body).await?
        } else if is_about(items::ALL) {
            items::command(&commands, rule, params, body).await?
        } else if is_about(contents::ALL) {
            contents::command(&commands, rule, params, body).await?
        } else if is_about(templates::ALL) {
            authored::command::<Template>(&commands, rule, params, body).await?
        } else if is_about(references::types::ALL) {
            authored::command::<ReferenceType>(&commands, rule, params, body).await?
        } else if is_about(aliases::REVIEW) || is_about(mappings::ALL) {
            reviews::command(&commands, rule.1, body).await?
        } else if is_about(measures::ALL) {
            measures::command(&commands, rule, params, body).await?
        } else if is_about(discoveries::PROPOSALS) {
            acceptance::command(&commands, rule.1, params.get("proposalId"), body).await?
        } else {
            authored::command::<ReferenceRecord>(&commands, rule, params, body).await?
        };
        answer.ok_or_else(|| unhandled().into())
    }
}

/// What is decided about what providers say.
async fn reviewed(
    commands: &Commands<'_>,
    caller: &Caller,
    path: &str,
    params: &Params,
    body: Body,
) -> Result<Answer, Stop> {
    if path == observation::REJECT {
        return observation::rejected(commands, params.get("id"), body).await;
    }
    let answer = if path.starts_with(reviewing::ALL) {
        reviewing::command(commands, path, params.get("candidateId"), body).await?
    } else {
        let asked = review_jobs::Asked {
            db: commands.db,
            caller,
            trace: commands.context.trace.as_ref(),
        };
        review_jobs::command(&asked, path, params, body).await?
    };
    answer.ok_or_else(|| unhandled().into())
}

fn unhandled() -> Failed {
    Failed("a rule has no handler".into())
}

fn found(row: Option<impl Into<Value>>, missing: &str) -> Answer {
    match row {
        Some(row) => Answer::ok(row.into()),
        None => Answer::error(StatusCode::NOT_FOUND, "not_found", missing),
    }
}

async fn preview(db: &Pool, table: &Table, body: Body) -> Result<Answer, Stop> {
    let sent = said(body).await?;
    let told = bulk::preview(db, table, &bulk::actions(table), &sent).await?;
    Ok(Answer::ok(told))
}

/// A body that is not JSON is read as one that says nothing.
async fn said(body: Body) -> Result<Value, Stop> {
    Ok(sent::any(body).await?.unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::{Commits, Limits, Query};
    use http::HeaderMap;
    use serde_json::json;
    use std::{collections::HashMap, time::Duration};

    /// What a route answers over a database that never does.
    async fn answered(
        rule: &'static Rule,
        path: &str,
        body: impl Into<Vec<u8>>,
    ) -> Result<Answer, Failed> {
        let body = body.into();
        let limits = store::Limits {
            connections: 1,
            idle: Duration::ZERO,
            wait: Duration::from_millis(50),
            idle_transaction: None,
        };
        let pool = Pool::new("postgresql://nowhere.invalid/none", limits);
        let databases = HashMap::from([NAME, MARKETPLACE].map(|name| (name, pool.clone())));
        let hosted = Hosted::new(databases, HashMap::new(), Arc::new(Limits::new(pool)));
        let call = Call {
            caller: Some(Caller {
                tenant_id: "tnt_1".into(),
                user_id: "usr_1".into(),
                account_id: "acc_1".into(),
                permissions: vec!["catalog.view", "catalog.manage"],
            }),
            params: rule.params(path),
            query: Query::parse(Some("scopeRecordId=csr_1&operation=retire")),
            headers: HeaderMap::from_iter([
                (http::header::IF_MATCH, "a".parse().unwrap()),
                (
                    http::header::CONTENT_TYPE,
                    "multipart/form-data; boundary=a".parse().unwrap(),
                ),
            ]),
            body: Body::new(async { Ok(body.into()) }),
            trace: None,
            commits: Commits::default(),
        };
        (CONTEXT.answers)(&hosted).answer(rule, call).await
    }

    /// The kinds of records: their paths, an id of one, and what takes one out of draft.
    const KINDS: [(&str, &str, &str); 19] = [
        (dimensions::ALL, "dim_1", "activate"),
        (fields::ALL, "fld_1", "activate"),
        (components::ALL, "cmp_1", "activate"),
        (blueprints::ALL, "bpr_1", "publish"),
        (categories::ALL, "ctg_1", "publish"),
        (contents::ALL, "cat_1", ""),
        (items::ALL, "cat_1", "archive"),
        (templates::ALL, "dtp_1", "publish"),
        (references::types::ALL, "rft_1", "publish"),
        (references::records::ALL, "ref_1", "publish"),
        (scopes::ALL, "ref_1", ""),
        (aliases::REVIEW, "", ""),
        (mappings::ALL, "", ""),
        ("/api/catalog/provider-scope-discovery", "", ""),
        ("/api/catalog/bulk-authoring-jobs", "", ""),
        (observations::ALL, "obs_1", ""),
        (measures::ALL, "pmp_1", ""),
        (attention::COMMANDS, "", ""),
        ("/api/catalog/scope-sync-batches", "", ""),
    ];

    /// The path of a rule about one record of its kind, and a body it can read.
    fn asked(rule: &Rule) -> (String, String) {
        let mut kinds = KINDS.iter();
        let kind = kinds.find(|(all, ..)| rule.path.starts_with(all));
        let (_, id, begin) = kind.unwrap();
        let mut path = rule.path.replace("{id}", id);
        for (name, id) in [
            ("{optionId}", "chc_1"),
            ("{fieldId}", "fld_1"),
            ("{dimensionId}", "dim_1"),
            ("{componentId}", "cmp_1"),
            ("{categoryId}", "ctg_1"),
            ("{providerKey}", "a"),
            ("{externalKey}", "b"),
            ("{gtin}", "73513537"),
            ("{jobId}", "job_1"),
            ("{batchId}", "job_1"),
            ("{scopeRecordId}", "csr_1"),
            ("{proposalId}", "a"),
            ("{candidateId}", "a"),
            ("{profileVersion}", "v1"),
            ("{section}", "fixtures"),
        ] {
            path = path.replace(name, id);
        }
        // These take nothing they do not know.
        let body = match rule.path {
            acceptance::ACCEPT => r#"{ "bind": { "scopeRecordId": "csr_1" } }"#,
            attention::COMMANDS => r#"{ "intent": "restore", "itemKey": "a" }"#,
            impact::REAPPLY => r#"{ "providerKey": "a", "profileVersion": "v1" }"#,
            scope_states::STATE => SCOPE,
            held::RESOLVE => HELD,
            measures::ALL => MEASURED,
            measures::PREVIEW => r#"{ "action": "archive", "profileId": "pmp_1" }"#,
            path if path.starts_with(measures::ALL) => "",
            _ => BODY,
        };
        let last = rule.path.rsplit('/').next().unwrap();
        let confirmed = format!("confirm:provider-profile.{last}:a:v1");
        let body = body.replace("confirmed", &confirmed);
        (path, body.replace("begin", begin))
    }

    /// A body every route can read.
    const BODY: &str = r#"{
        "dimensionId": "dim_1", "fieldId": "fld_1", "optionId": "chc_1", "optionIds": [], "key": "a",
        "code": "a", "name": "A", "label": "A", "valueType": "string", "action": "begin",
        "behavior": { "filterable": true, "searchable": true, "sortable": true },
        "displayTemplateId": "dtp_1", "target": {}, "titleTemplate": "{item.title}",
        "referenceTypeId": "rft_1", "referenceRecordId": "ref_1", "typeKey": "a",
        "componentId": "cmp_1", "blueprintId": "bpr_1", "categoryId": "ctg_1",
        "required": true, "allowedOptionIds": [], "fieldRules": [], "dimensionRules": [],
        "canonicalDimensionOrder": [], "expectedVersion": 0,
        "itemId": "cat_1", "title": "A", "value": 1, "tags": [], "imageUrls": [],
        "url": "a", "alt": "a", "operation": { "action": "clearTags" },
        "selection": { "ids": ["dim_1"] }, "intent": "accept", "aliasHashes": "a",
        "mappingIds": ["a"], "itemIds": ["cat_1"], "scopeRecordId": "csr_1", "providerKey": "a", "unitKey": "a",
        "coordinates": { "setId": "a" }, "reason": "a", "kind": "merge-candidate-defer",
        "observationIds": ["obs_1"], "splitObservationIds": ["obs_1"], "edit": {},
        "fields": {}, "targetProfileVersion": "v2", "lifecycleConfirmation": "confirmed"
    }"#;

    /// A file with one set.
    const HELD: &str = concat!(
        "--a\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.csv\"\r\n\r\n",
        "Product Line,Set Name\r\nMagic,A\r\n--a--",
    );

    /// A set, as a page asks how far it is.
    const SCOPE: &str = r#"{
        "scope": { "productDomain": "a", "reference": { "kind": "set", "scopeRecordId": "csr_1" } }
    }"#;

    /// A whole Product Measure Profile.
    const MEASURED: &str = r#"{
        "profileId": "pmp_1", "key": "a", "name": "A", "matchBlueprintId": "bpr_1",
        "unitLengthInches": 1, "unitWidthInches": 1, "unitHeightInches": 1, "unitWeightOunces": 1,
        "physicalFlags": [], "stackBehavior": "non-stackable", "confidence": "measured"
    }"#;

    #[tokio::test]
    async fn every_rule_has_a_handler_that_asks_the_database() {
        for rule in CONTEXT.mount.rules {
            let (path, body) = asked(rule);
            let told = answered(rule, &path, body).await;
            assert_ne!(told, Err(unhandled()), "{} {}", rule.method, rule.path);
            assert!(told.is_err(), "{} {}", rule.method, rule.path);
        }
    }

    #[test]
    fn a_read_waits_and_asks_for_less_than_a_change() {
        for rule in CONTEXT.mount.rules {
            let is_read = rule.method == Method::GET;
            let permission = ["catalog.manage", "catalog.view"][usize::from(is_read)];
            assert_eq!(rule.access, Access::Permission(permission), "{}", rule.path);
            assert_eq!(rule.waits != Waits::None, is_read, "{}", rule.path);
        }
    }

    fn rule(method: &str, path: &str) -> &'static Rule {
        let mut rules = CONTEXT.mount.rules.iter();
        rules
            .find(|rule| rule.method == method && rule.path == path)
            .unwrap()
    }

    #[tokio::test]
    async fn what_cannot_be_carried_out_is_refused_without_the_database() {
        use dimensions as d;
        let json = "The request body must be JSON.";
        let nul = "Text cannot hold the character NUL.";
        for (method, path, given, body, told) in [
            ("POST", d::ALL, d::ALL, "{", json),
            (
                "POST",
                d::ALL,
                d::ALL,
                "null",
                "dimensionId must start with dim_.",
            ),
            (
                "POST",
                d::ALL,
                d::ALL,
                r#"{"dimensionId":"dim_1"}"#,
                "key must be text.",
            ),
            // The path is looked at before the body is.
            (
                "PUT",
                d::ONE,
                "/api/catalog/dimensions/fld_1",
                "{",
                "dimensionId must start with dim_.",
            ),
            ("PUT", d::ONE, "/api/catalog/dimensions/dim_1", "", json),
            (
                "POST",
                d::OPTIONS,
                "/api/catalog/dimensions/dim_1/options",
                "{}",
                "optionId must start with chc_.",
            ),
            (
                "PUT",
                d::OPTION,
                "/api/catalog/dimensions/dim_1/options/x",
                "{}",
                "optionId must start with chc_.",
            ),
            (
                "PUT",
                d::ORDER,
                "/api/catalog/dimensions/dim_1/options/order",
                "{}",
                "optionIds must start with chc_.",
            ),
            (
                "POST",
                d::PREVIEW,
                d::PREVIEW,
                "{",
                "Unknown bulk action: .",
            ),
            (
                "POST",
                d::PREVIEW,
                d::PREVIEW,
                r#"{"action":"archive"}"#,
                "Choose at least one record.",
            ),
            (
                "POST",
                d::PREVIEW,
                d::PREVIEW,
                r#"{"action":"archive","selection":{"ids":["\u0000"]}}"#,
                nul,
            ),
            (
                "PUT",
                d::ONE,
                "/api/catalog/dimensions/dim_1",
                r#"{"key":"a\u0000"}"#,
                nul,
            ),
            (
                "POST",
                fields::ALL,
                fields::ALL,
                "[]",
                "fieldId must start with fld_.",
            ),
            (
                "PUT",
                fields::ONE,
                "/api/catalog/fields/fld_1",
                r#"{"key":"a"}"#,
                "valueType must be text.",
            ),
            (
                "POST",
                fields::ARCHIVE,
                "/api/catalog/fields/dim_1/archive",
                "",
                "fieldId must start with fld_.",
            ),
            (
                "POST",
                templates::ALL,
                templates::ALL,
                r#"{"displayTemplateId":"dtp_1","target":[]}"#,
                "Display Template target is required.",
            ),
            (
                "POST",
                references::types::PUBLISH,
                "/api/catalog/reference-types/ref_1/publish",
                "",
                "referenceTypeId must start with rft_.",
            ),
            (
                "PUT",
                references::records::ONE,
                "/api/catalog/reference-records/ref_1",
                r#"{"relationships":[{"relationshipType":"a"}]}"#,
                "A relationship needs a relationshipType and a referenceId.",
            ),
            // Of two ids in a path, the first is looked at first.
            (
                "DELETE",
                components::FIELD_RULE,
                "/api/catalog/components/fld_1/field-rules/cmp_1",
                "",
                "componentId must start with cmp_.",
            ),
            (
                "DELETE",
                components::DIMENSION_RULE,
                "/api/catalog/components/cmp_1/dimension-rules/fld_1",
                "",
                "dimensionId must start with dim_.",
            ),
            (
                "POST",
                components::FIELD_RULES,
                "/api/catalog/components/cmp_1/field-rules",
                r#"{"fieldId":"fld_1"}"#,
                "required must be true or false.",
            ),
            (
                "POST",
                blueprints::COMPONENT,
                "/api/catalog/blueprints/bpr_1/components/bpr_1",
                "",
                "componentId must start with cmp_.",
            ),
            (
                "PUT",
                blueprints::DIMENSIONS,
                "/api/catalog/blueprints/bpr_1/dimensions",
                r#"{"dimensionRules":[{"dimensionId":"dim_1","required":true}]}"#,
                "dimensionRules[0].allowedOptionIds must start with chc_.",
            ),
            (
                "PUT",
                blueprints::ORDER,
                "/api/catalog/blueprints/bpr_1/product-resolution-rules",
                "{}",
                "canonicalDimensionOrder must start with dim_.",
            ),
            (
                "POST",
                categories::ALL,
                categories::ALL,
                r#"{"categoryId":"ctg_1","parentCategoryId":"ref_1"}"#,
                "parentCategoryId must start with ctg_.",
            ),
            (
                "POST",
                categories::PREVIEW,
                categories::PREVIEW,
                r#"{"action":"activate"}"#,
                "Unknown bulk action: activate.",
            ),
            (
                "PUT",
                contents::CONTAINER,
                "/api/catalog/product-contents/containers/bpr_1",
                r#"{"expectedVersion":0}"#,
                "containerCatalogItemId must start with cat_.",
            ),
            // A body that is not JSON is read as one that says nothing.
            (
                "PUT",
                contents::CONTAINER,
                "/api/catalog/product-contents/containers/cat_1",
                "{",
                "Product Contents expectedVersion must be a non-negative safe integer.",
            ),
            (
                "DELETE",
                contents::CONTAINER,
                "/api/catalog/product-contents/containers/cat_1",
                r#"{"expectedVersion":0,"containerSelectedOptions":[{"dimensionId":"dim_1","optionId":"chc_1"},{"dimensionId":" dim_1","optionId":"chc_2"}]}"#,
                "Product Contents selected options must be unique per dimension.",
            ),
            (
                "POST",
                items::ALL,
                items::ALL,
                r#"{"itemId":"bpr_1"}"#,
                "itemId must start with cat_.",
            ),
            (
                "PUT",
                items::FIELD,
                "/api/catalog/items/cat_1/fields/bpr_1",
                "{}",
                "fieldId must start with fld_.",
            ),
            (
                "PUT",
                items::FIELD,
                "/api/catalog/items/cat_1/fields/fld_1",
                "{}",
                "value is required.",
            ),
            (
                "DELETE",
                items::FIELD,
                "/api/catalog/items/cat_1/fields/fld_1",
                r#"{"requiredFieldIds":["cat_1"]}"#,
                "requiredFieldIds[0] must start with fld_.",
            ),
            (
                "POST",
                items::CATEGORY,
                "/api/catalog/items/cat_1/categories/fld_1",
                "",
                "categoryId must start with ctg_.",
            ),
            (
                "DELETE",
                items::CATEGORY,
                "/api/catalog/items/bpr_1/categories/fld_1",
                "",
                "itemId must start with cat_.",
            ),
            (
                "PUT",
                items::TAGS,
                "/api/catalog/items/cat_1/tags",
                r#"{"tags":"a"}"#,
                "tags must be a list of texts.",
            ),
            (
                "PUT",
                items::METADATA,
                "/api/catalog/items/cat_1/metadata",
                r#"{"title":"a\u0000"}"#,
                nul,
            ),
            (
                "PUT",
                items::PRODUCT_REFERENCE,
                "/api/catalog/items/cat_1/external-product-references/a/b",
                r#"{"selectedOptions":[{"dimensionId":"dim_1"}]}"#,
                "Each of selectedOptions must have a dimensionId and an optionId.",
            ),
            // An item is published by a job of its own.
            (
                "POST",
                items::PREVIEW,
                items::PREVIEW,
                r#"{"action":"publish"}"#,
                "Unknown bulk action: publish.",
            ),
            // What to do comes before with what.
            (
                "POST",
                items::EDIT_PREVIEW,
                items::EDIT_PREVIEW,
                "{",
                "Unknown Catalog Item bulk edit action.",
            ),
            (
                "POST",
                items::EDIT_PREVIEW,
                items::EDIT_PREVIEW,
                r#"{"operation":{"action":"clearTags"}}"#,
                "Choose at least one Catalog Item to edit.",
            ),
            (
                "POST",
                items::REMOVAL_PREVIEW,
                items::REMOVAL_PREVIEW,
                "",
                "Choose at least one Catalog Item to remove.",
            ),
            // Whether there is such an action is for the job to find out.
            (
                "POST",
                d::CONFIRM,
                d::CONFIRM,
                r#"{"action":"none"}"#,
                "Choose at least one record.",
            ),
            (
                "POST",
                d::CONFIRM,
                d::CONFIRM,
                r#"{"action":{"toString":1},"selection":{"ids":["dim_1"]}}"#,
                "action must be text.",
            ),
            (
                "POST",
                items::EDIT_CONFIRM,
                items::EDIT_CONFIRM,
                "{",
                "Unknown Catalog Item bulk edit action.",
            ),
            (
                "POST",
                items::EDIT_CONFIRM,
                items::EDIT_CONFIRM,
                r#"{"operation":{"action":"setTags"}}"#,
                "Choose at least one record.",
            ),
            (
                "POST",
                items::REMOVAL_CONFIRM,
                items::REMOVAL_CONFIRM,
                "",
                "Choose at least one Catalog Item to remove.",
            ),
            (
                "POST",
                items::PUBLISH_CONFIRM,
                items::PUBLISH_CONFIRM,
                "",
                json,
            ),
            (
                "POST",
                items::PUBLISH_CONFIRM,
                items::PUBLISH_CONFIRM,
                "null",
                "Choose at least one draft Catalog Item to publish.",
            ),
            // Reference data is published, and nothing of it is activated.
            (
                "POST",
                references::records::PREVIEW,
                references::records::PREVIEW,
                r#"{"action":"activate"}"#,
                "Unknown bulk action: activate.",
            ),
        ] {
            let refused = answered(rule(method, path), given, body).await.unwrap();
            assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{path} {body}");
            let error = &refused.body["error"];
            assert_eq!(
                (&error["code"], &error["message"]),
                (&json!("validation_failed"), &json!(told)),
                "{path} {body}"
            );
        }
    }

    /// The code and the words of what is refused before a candidate or an observation is looked at.
    #[tokio::test]
    async fn a_review_that_says_too_little_is_refused_without_the_database() {
        use review_jobs as many;
        let observation = "Rejection requires a reason.";
        let unselected = |work| {
            format!("Bulk {work} requires selected observations or an explicit review scope.")
        };
        let (deferral, rejection) = (unselected("deferral"), unselected("rejection"));
        let version = "Promote, update and split require expectedVersion: the candidate version the page read.";
        let ids = "Split requires splitObservationIds: the Source Observations to split off.";
        let edit = "Update requires an edit: promotionIntent, catalogItemId, productIds, factOverrides or dropped reference indexes.";
        let job = "Submit a JSON object with a supported candidate job kind and a scope record ID.";
        let unreasoned = "Bulk rejection requires a reason.";
        for (path, body, code, told) in [
            (observation::REJECT, "{", "reason_required", observation),
            (
                observation::REJECT,
                r#"{"reason":" "}"#,
                "reason_required",
                observation,
            ),
            (
                reviewing::PROMOTE,
                "",
                "reason_required",
                "Promotion requires a reason.",
            ),
            (
                reviewing::SPLIT,
                "[]",
                "reason_required",
                "Split requires a reason.",
            ),
            (
                reviewing::UPDATE,
                r#"{"reason":1}"#,
                "reason_required",
                "Update requires a reason.",
            ),
            (
                reviewing::IGNORE,
                "null",
                "reason_required",
                "Ignore requires a reason.",
            ),
            (
                reviewing::DEFER,
                "{}",
                "reason_required",
                "Deferral requires a reason.",
            ),
            (
                reviewing::PROMOTE,
                r#"{"reason":"a"}"#,
                "expected_version_required",
                version,
            ),
            (
                reviewing::SPLIT,
                r#"{"reason":"a","expectedVersion":-1}"#,
                "expected_version_required",
                version,
            ),
            (
                reviewing::UPDATE,
                r#"{"reason":"a","expectedVersion":"1"}"#,
                "expected_version_required",
                version,
            ),
            (
                reviewing::SPLIT,
                r#"{"reason":"a","expectedVersion":1,"splitObservationIds":[" "]}"#,
                "split_observations_required",
                ids,
            ),
            (
                reviewing::UPDATE,
                r#"{"reason":"a","expectedVersion":1,"edit":{"productIds":[1]}}"#,
                "edit_required",
                edit,
            ),
            (many::DEFER, "", "selection_required", &deferral),
            (
                many::DEFER,
                r#"{"scope":{"status":1}}"#,
                "selection_required",
                &deferral,
            ),
            (
                many::REJECT,
                "{",
                "invalid_json_body",
                "Expected a valid JSON object request body.",
            ),
            (
                many::REJECT,
                "[]",
                "invalid_json_body",
                "Expected a JSON object request body.",
            ),
            (many::REJECT_JOBS, "{}", "reason_required", unreasoned),
            (
                many::REJECT_JOBS,
                r#"{"reason":"a"}"#,
                "selection_required",
                &rejection,
            ),
            (many::CANDIDATES, "", "invalid_bulk_job_request", job),
            (
                many::CANDIDATES,
                r#"{"kind":"merge-candidate-promote"}"#,
                "invalid_bulk_job_request",
                job,
            ),
            (
                many::CANDIDATES,
                r#"{"kind":"merge-candidate-ignore","scopeRecordId":"csr_1"}"#,
                "invalid_bulk_job_request",
                job,
            ),
        ] {
            let given = path.replace("{candidateId}", "a").replace("{id}", "obs_1");
            let refused = answered(rule("POST", path), &given, body).await.unwrap();
            assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{path} {body}");
            let error = &refused.body["error"];
            assert_eq!(
                (&error["code"], &error["message"]),
                (&json!(code), &json!(told)),
                "{path} {body}"
            );
        }
    }
}
