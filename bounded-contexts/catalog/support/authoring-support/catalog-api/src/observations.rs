//! What providers say of a card or a product before the Catalog takes it over, what those sayings
//! were joined to, and what an operator's own decisions about many of them have come to.
//! `source-observations/api/route-modules` and `source-observations/read-model/queries.ts`.

use crate::{Stop, jobs, scope_promotion, table::Row};
use catalog_observation_bulk_review_status::{
    InvalidJob, Owner, ReadStage,
    list::{InvalidList, ListFilter, ListRead, plan as plan_jobs, plan_failed},
    outcome::{admitted_last_event, terminal_promotion},
    read::{Read, ReadParam},
    status_from_row,
};
use catalog_source_observation_list::{
    ListInput, Parameter, Select, assemble, detail,
    evidence::{self, EvidenceError},
    merge_candidates, plan,
    product_contents::{Labels, label_reads},
};
use chase_sets_api_mounts::{
    Answer, Call, Caller, Failed, Params, Query, coerce,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use http::StatusCode;
use serde_json::{Value, json};

pub const ALL: &str = "/api/catalog/source-observations";
pub const ONE: &str = "/api/catalog/source-observations/{id}";
pub const EVIDENCE: &str = "/api/catalog/source-observations/{id}/evidence";
pub const CANDIDATES: &str = "/api/catalog/source-observations/merge-candidates";
pub const FAILED_JOBS: &str = "/api/catalog/source-observations/merge-candidate-bulk-jobs/failed";
pub const JOBS: &str = "/api/catalog/source-observations/bulk-jobs/active";
pub const JOB: &str = "/api/catalog/source-observations/bulk-jobs/{jobId}";
pub const JOB_EVENTS: &str = "/api/catalog/source-observations/bulk-jobs/{jobId}/events";
pub const OUTCOME: &str = "/api/catalog/source-observations/bulk-jobs/{jobId}/outcome";

/// What stays with the TypeScript API where the id of an observation could stand.
pub const OPTIONS: &str = "/api/catalog/source-observations/integration-options";
/// A page of the workbench that is asked for by the name `evidence`.
pub const SURFACE: &str = "/api/catalog/source-observations/workbench-surfaces/evidence";

pub const NOT_FOUND: &str = "Source observation not found.";
pub const JOB_NOT_FOUND: &str = "Bulk job was not found.";
pub const FILTER: &str = "Use a supported candidate job kind and scope record ID. Only completed jobs accept a status filter or page cursor.";
pub const CURSOR: &str = "The completed-job page cursor is invalid.";
pub const SCOPE: &str = "A scope record ID is required to list failed candidate jobs.";

/// What the evidence sheet says, by the end of the key it is kept under.
pub const WORDS: [(&str, &str); 23] = [
    ("audit.observed", "Observed {observedAt}"),
    ("audit.promoted", "Promoted {promotedAt}"),
    (
        "audit.promotion.profile",
        "Promotion profile {profileKey}@{profileVersion}",
    ),
    ("audit.provider.changed", "Provider changed {changedAt}"),
    (
        "audit.source.profile",
        "Source profile {profileKey}@{profileVersion}",
    ),
    ("audit.unknown", "unknown"),
    (
        "conflict.changed",
        "Changed normalized facts require promotion preview before Catalog writes.",
    ),
    (
        "conflict.linked.catalog.item",
        "Previously linked Catalog Item {itemId} needs review.",
    ),
    (
        "duplicate.catalog.reference",
        "Catalog reference {provider}:{external}",
    ),
    (
        "duplicate.product.reference",
        "Product reference {provider}:{external}",
    ),
    (
        "payload.summary",
        "{kind}. Image URLs: {imageCount}. External references: {externalReferenceCount}.",
    ),
    (
        "productContents.lines.unresolved",
        "Product Contents lines: {count}, with {unresolved} unresolved before promotion.",
    ),
    (
        "productContents.none",
        "No Product Contents evidence on this observation.",
    ),
    (
        "productContents.promoted",
        "Product Contents lines promoted through Catalog commands: {count}.",
    ),
    ("productContents.provenance.key", "Provenance key: {key}"),
    (
        "productContents.rejected",
        "Product Contents lines rejected with this Source Observation: {count}.",
    ),
    (
        "productContents.reviewable",
        "Product Contents lines resolved and ready to review for promotion: {count}.",
    ),
    ("productContents.selectedOption", "{dimensionId}:{optionId}"),
    (
        "productContents.target.ambiguous",
        "{count} candidate Catalog Items",
    ),
    (
        "productContents.target.resolved",
        "Catalog Item {catalogItemId}",
    ),
    (
        "productContents.target.unresolved",
        "unresolved Catalog Item",
    ),
    (
        "productContents.unresolved",
        "Provider Product Contents evidence is retained, but no reviewed Product Contents promotion is resolved yet.",
    ),
    (
        "productContents.unresolvedContentType",
        "unresolved Product Content Type",
    ),
];
/// The last of them, by itself because nothing is put into it.
pub const REDACTED: (&str, &str) = (
    "redaction.summary",
    "Provider payload withheld; normalized facts and provenance are redaction-safe.",
);

/// The start of the keys the evidence sheet's words are kept under.
pub const WORDS_OF: &str = "catalog.features.sourceObservations.ui.primaryWorkbench.review.";

/// A text with its values put in, each place once.
fn say(key: &str, values: &Value) -> String {
    let key = key.strip_prefix(WORDS_OF).unwrap_or(key);
    let mut words = WORDS.iter().chain([&REDACTED]);
    let Some(&(_, mut rest)) = words.find(|(name, _)| *name == key) else {
        return key.to_owned();
    };
    let mut said = String::new();
    while let Some((before, after)) = rest.split_once('{') {
        let (name, after) = after.split_once('}').unwrap_or((after, ""));
        said.push_str(before);
        match &values[name] {
            Value::String(text) => said.push_str(text),
            value => said.push_str(&value.to_string()),
        }
        rest = after;
    }
    said + rest
}

fn unread<E>(_: E) -> Failed {
    rows::unread()
}

/// `Number(text) || undefined`
fn number(query: &Query, name: &str) -> Option<f64> {
    query.decoded(name).map(coerce::number_of)
}

pub async fn select(db: &Pool, asked: &Select<'_>) -> Result<Vec<Value>, Failed> {
    let binds: Vec<Bind<'_>> = asked
        .parameters
        .iter()
        .map(|parameter| match parameter {
            Parameter::Text(text) => Bind::Text(text),
            Parameter::TextArray(texts) => Bind::Texts(texts),
            Parameter::Integer(number) => Bind::Whole(*number),
        })
        .collect();
    values(db, &asked.sql, &binds).await
}

async fn values(db: &Pool, sql: &str, binds: &[Bind<'_>]) -> Result<Vec<Value>, Failed> {
    let rows = rows::all(db, sql, binds).await?;
    Ok(rows.into_iter().map(Value::Object).collect())
}

/// `COUNT(*)`, which the driver gives as a text.
pub fn counted(rows: &[Value]) -> Option<i64> {
    rows.first()?["count"].as_str()?.parse().ok()
}

/// `listSourceObservations`
pub async fn list(db: &Pool, query: &Query) -> Result<Value, Failed> {
    let asked = plan(ListInput {
        provider: query.decoded("provider"),
        source: query.decoded("source"),
        language: query.decoded("language"),
        product_line_id: query.decoded("productLineId"),
        series_id: query.decoded("seriesId"),
        expansion_id: query.decoded("expansionId"),
        set_id: query.decoded("setId"),
        status: query.decoded("status"),
        search: query.decoded("search"),
        limit: number(query, "limit"),
        offset: number(query, "offset"),
    });
    let total = counted(&select(db, &asked.count).await?);
    let told = assemble(total, select(db, &asked.page).await?).map_err(unread)?;
    Ok(json!({ "items": told.items, "total": told.total, "count": told.count }))
}

/// `listCatalogMergeCandidates`
pub async fn candidates(db: &Pool, query: &Query, caller: &Caller) -> Result<Value, Failed> {
    let asked = merge_candidates::plan(Some(&caller.permissions), |name| query.decoded(name));
    let asked = asked.map_err(unread)?;
    let mut parts = Vec::new();
    for part in [&asked.count, &asked.page] {
        let binds: Vec<Bind<'_>> = part
            .parameters
            .iter()
            .map(|parameter| match parameter {
                merge_candidates::Bind::Text(text) => Bind::Text(text),
                merge_candidates::Bind::Integer(number) => Bind::Whole(*number),
            })
            .collect();
        parts.push(values(db, &part.sql, &binds).await?);
    }
    let items = parts.pop().unwrap_or_default();
    let total = parts.first().and_then(|rows| counted(rows));
    let told = merge_candidates::reply(total, items).map_err(unread)?;
    Ok(json!({ "items": told.items, "total": told.total }))
}

/// `getSourceObservationDetail`
async fn one(db: &Pool, id: &str) -> Result<Option<Value>, Failed> {
    let rows = select(db, &detail::plan(id)).await?;
    detail::body(rows).map_err(unread)
}

/// The names the Catalog has for kinds of contents. Where they cannot be read, their ids are told.
async fn labels(db: &Pool) -> Labels {
    let [types, policies] = label_reads();
    // Only what the names need: a type has a weight too, which no row is read with.
    let named = |asked: Select<'static>, id| Select {
        sql: format!("SELECT {id}, key, display_name FROM ({}) one", asked.sql),
        ..asked
    };
    let read = async {
        let types = select(db, &named(types, "content_type_id")).await?;
        let policies = select(db, &named(policies, "inclusion_policy_id")).await?;
        Labels::from_projection_rows(&types, &policies).map_err(unread)
    };
    read.await.unwrap_or_default()
}

/// `sourceObservationEvidenceFor`
async fn evidence(db: &Pool, id: &str, caller: &Caller) -> Result<Option<Value>, Failed> {
    let Some(row) = one(db, id).await? else {
        return Ok(None);
    };
    let can_manage = caller.permissions.contains(&"catalog.manage");
    let told = evidence::body(id, &row, can_manage, &labels(db).await, say);
    told.map(Some).map_err(unread::<EvidenceError>)
}

fn owner(caller: &Caller) -> Owner<'_> {
    Owner {
        tenant: &caller.tenant_id,
        account: &caller.account_id,
        user: &caller.user_id,
    }
}

async fn read_jobs(db: &Pool, asked: &Read) -> Result<Vec<Value>, Failed> {
    let binds: Vec<Bind<'_>> = asked
        .params()
        .iter()
        .map(|parameter| match parameter {
            ReadParam::Text(text) => Bind::Text(text),
            ReadParam::NullableText(text) | ReadParam::NullableTimestampKey(text) => {
                Bind::Maybe(text.as_deref())
            }
            ReadParam::TextArray(texts) => Bind::Texts(texts),
            ReadParam::Int8(number) => Bind::Whole(*number),
        })
        .collect();
    values(db, asked.sql(), &binds).await
}

async fn listed(db: &Pool, asked: ListRead<'_>) -> Result<Answer, Failed> {
    let rows = read_jobs(db, asked.query()).await?;
    asked.finish(&rows).map(Answer::ok).map_err(unread)
}

fn refused(code: &str, told: &str) -> Answer {
    Answer::error(StatusCode::BAD_REQUEST, code, told)
}

/// The jobs that are under way, or those about joined sayings that a filter names.
async fn listed_jobs(db: &Pool, query: &Query, caller: &Caller) -> Result<Answer, Failed> {
    let filter = ListFilter {
        scope_record_id: query.decoded("scopeRecordId"),
        kind: query.decoded("kind"),
        status: query.decoded("status"),
        cursor: query.decoded("cursor"),
    };
    match plan_jobs(filter, owner(caller)) {
        Ok(asked) => listed(db, asked).await,
        Err(InvalidList::Filter) => Ok(refused("invalid_filter", FILTER)),
        Err(InvalidList::Cursor) => Ok(refused("invalid_cursor", CURSOR)),
    }
}

async fn failed_jobs(db: &Pool, query: &Query, caller: &Caller) -> Result<Answer, Failed> {
    let scope = query.decoded("scopeRecordId");
    match plan_failed(scope, owner(caller)) {
        Some(asked) => listed(db, asked).await,
        None => Ok(refused("scope_required", SCOPE)),
    }
}

/// The jobs about joined sayings of a set: those under way, and then those that failed.
pub async fn jobs_of(db: &Pool, query: &Query, caller: &Caller) -> Result<Vec<Value>, Failed> {
    let mut items = Vec::new();
    for mut told in [
        listed_jobs(db, query, caller).await?,
        failed_jobs(db, query, caller).await?,
    ] {
        let Value::Array(jobs) = told.body["items"].take() else {
            return Err(rows::unread());
        };
        items.extend(jobs);
    }
    Ok(items)
}

const FAMILIES: [ReadStage; 2] = [ReadStage::Observation, ReadStage::MergeCandidate];

/// A stored job as its caller sees it, when it is theirs.
pub fn own(row: &Row, caller: &Caller) -> Result<Option<Value>, Failed> {
    of_family(&Value::Object(row.clone()), caller, &FAMILIES)
}

fn of_family(
    row: &Value,
    caller: &Caller,
    families: &[ReadStage],
) -> Result<Option<Value>, Failed> {
    for stage in families {
        let told = status_from_row(*stage, owner(caller), row).map_err(unread::<InvalidJob>)?;
        if told.is_some() {
            return Ok(told);
        }
    }
    Ok(None)
}

/// A job of the caller's own, of one of these families.
pub async fn family(
    db: &Pool,
    id: &str,
    caller: &Caller,
    families: &[ReadStage],
) -> Result<Option<Value>, Failed> {
    let rows = read_jobs(db, &Read::status(id)).await?;
    let row = rows.first();
    row.map_or(Ok(None), |row| of_family(row, caller, families))
}

async fn job(db: Pool, id: String, caller: Caller) -> Result<Option<Value>, Failed> {
    family(&db, &id, &caller, &FAMILIES).await
}

const EVENTS: &str = chase_sets_api_mounts::job_events!(
    "catalog_source_observation_bulk_review_jobs",
    "catalog_source_observation_bulk_review_job_events"
);

/// Where a job of the caller's own stands, as it goes on.
pub async fn watched(db: &Pool, call: Call) -> Result<Answer, Failed> {
    jobs::follow(db, call, EVENTS, JOB_NOT_FOUND, job).await
}

/// A whole number as JavaScript writes one.
fn whole(value: &mut Value) {
    if let Some(number) = value.as_f64().and_then(rows::whole) {
        *value = json!(number);
    }
}

/// What came of a job of the caller's own that promotes.
pub async fn promotion_outcome(
    db: &Pool,
    id: &str,
    caller: &Caller,
) -> Result<Option<Value>, Failed> {
    Ok(terminal(db, id, caller).await?.flatten())
}

/// `readPromotionOutcome`. The outer is none of a job that is not the caller's own or promotes nothing.
async fn terminal(db: &Pool, id: &str, caller: &Caller) -> Result<Option<Option<Value>>, Failed> {
    let rows = read_jobs(db, &Read::status(id)).await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    let Some(asked) = admitted_last_event(owner(caller), id, row).map_err(unread)? else {
        return Ok(None);
    };
    let last = read_jobs(db, &asked).await?;
    let mut told = terminal_promotion(id, last.first()).map_err(unread)?;
    if let Some(told) = &mut told {
        for count in ["requested", "promoted", "skipped", "failed"] {
            whole(&mut told[count]);
        }
    }
    Ok(Some(told))
}

/// A job that has not ended has no outcome yet.
async fn outcome(db: &Pool, id: &str, caller: &Caller) -> Result<Option<Answer>, Failed> {
    let Some(told) = terminal(db, id, caller).await? else {
        return Ok(None);
    };
    let is_there = told.is_some();
    let mut answer = Answer::ok(json!({ "outcome": told }));
    if !is_there {
        answer.status = StatusCode::ACCEPTED;
    }
    Ok(Some(answer))
}

/// What a route of these answers, or none when it is not one of them.
pub async fn read(
    db: &Pool,
    path: &str,
    params: &Params,
    query: &Query,
    caller: &Caller,
) -> Result<Option<Answer>, Stop> {
    let missing = |told| Answer::error(StatusCode::NOT_FOUND, "not_found", told);
    let found = |told: Option<Value>, words| told.map_or_else(|| missing(words), Answer::ok);
    let (id, job_id) = ("id", "jobId");
    Ok(Some(match path {
        ALL => Answer::ok(list(db, query).await?),
        CANDIDATES => Answer::ok(candidates(db, query, caller).await?),
        ONE => found(one(db, params.get(id)).await?, NOT_FOUND),
        EVIDENCE => {
            let told = evidence(db, params.get(id), caller).await?;
            found(told, NOT_FOUND)
        }
        JOBS => listed_jobs(db, query, caller).await?,
        FAILED_JOBS => failed_jobs(db, query, caller).await?,
        JOB => {
            let told = job(db.clone(), params.get(job_id).into(), caller.clone()).await?;
            found(told, JOB_NOT_FOUND)
        }
        OUTCOME => outcome(db, params.get(job_id), caller)
            .await?
            .unwrap_or_else(|| missing(JOB_NOT_FOUND)),
        scope_promotion::ONE => {
            scope_promotion::read(db, params.get("scopeRecordId"), caller).await?
        }
        _ => return Ok(None),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_text_takes_each_value_once_and_leaves_what_a_value_says() {
        let of = |key: &str, values| say(&format!("{WORDS_OF}{key}"), &values);
        assert_eq!(
            of(
                "duplicate.catalog.reference",
                json!({ "provider": "{external}", "external": "a}b{" })
            ),
            "Catalog reference {external}:a}b{"
        );
        assert_eq!(
            of(
                "payload.summary",
                json!({ "kind": "card", "imageCount": 2, "externalReferenceCount": 0 })
            ),
            "card. Image URLs: 2. External references: 0."
        );
        assert_eq!(of("audit.unknown", json!({})), "unknown");
        assert_eq!(of(REDACTED.0, json!({})), REDACTED.1);
    }

    #[test]
    fn a_count_is_written_as_a_whole_number() {
        for (given, told) in [(json!(5.0), "5"), (json!(0.0), "0"), (json!(2.5), "2.5")] {
            let mut value = given;
            whole(&mut value);
            assert_eq!(value.to_string(), told);
        }
    }
}
