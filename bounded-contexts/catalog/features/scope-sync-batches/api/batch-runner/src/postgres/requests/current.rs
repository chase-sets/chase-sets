//! What the extension is given when it asks what to look at, and whether that is still wanted:
//! `current` of `source-observation-set-name-requests.ts` and `createCatalogSetNameRequestRecheck`.
use super::{Advanced, Closed, UNAVAILABLE, Wanted, advance, close};
use crate::postgres::{
    Settings, TCGPLAYER,
    planned::{Accepted, of_scope},
    start::{at, is_active},
};
use chase_sets_catalog_integration_jobs_runner::{
    job::Scope,
    postgres::{held, versions},
    profile,
};
use chase_sets_catalog_sync_scope_planner::{game, mapping::Mapping};
use chase_sets_projection_runner::postgres::{Error, Handler, lane::Halt};
use serde_json::{Value, json};

/// `assertLiveGrant`. The grant cannot be ended before this transaction has.
pub(super) const LIVE: &str = "SELECT FROM catalog_operator_session_grants
     WHERE id = $1::text::uuid AND revoked_at IS NULL AND idle_expires_at > clock_timestamp()
     FOR SHARE";
/// The open request, if it may be given to this environment now. Each is given twice at most, and not
/// again while there is time to answer it.
const READY: &str = "SELECT request_id::text, job_id, generation, product_line_id
     FROM catalog_set_name_requests
     WHERE closed_at IS NULL AND deadline > clock_timestamp()
       AND (environment IS NULL OR environment = $1) AND attempts < 2
       AND (attempt_until IS NULL OR attempt_until <= clock_timestamp())
     FOR UPDATE SKIP LOCKED";
pub(super) const JOB: &str = "SELECT job_kind, payload
     FROM catalog_source_observation_integration_durable_jobs WHERE job_id = $1";
const PARENT: &str = "SELECT payload
     FROM catalog_source_observation_integration_durable_jobs
     WHERE job_id = $1 AND job_kind = 'catalog-sync-scope'";
/// `hasSealedRequestParts`
const HAS_PARTS: &str = "SELECT EXISTS (
         SELECT FROM catalog_sealed_request_parts WHERE request_id = $1::text::uuid)";
/// The first time it is given it has 15 more minutes.
const GIVE: &str = "UPDATE catalog_set_name_requests
     SET request_id = gen_random_uuid(), environment = $3, grant_id = $4,
         attempts = attempts + 1,
         deadline = CASE WHEN attempts = 0 THEN deadline + interval '15 minutes'
             ELSE deadline END,
         attempt_until = LEAST(
             date_trunc('milliseconds', clock_timestamp()) + interval '5 minutes',
             CASE WHEN attempts = 0 THEN deadline + interval '15 minutes' ELSE deadline END)
     WHERE job_id = $1 AND generation = $2
     RETURNING request_id::text,
         to_char(attempt_until AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')";
/// `lockCurrentAcceptedProviderScopeMapping`: a review is stored before the row of its mapping follows.
const HOLD_STREAM: &str = "SELECT current_version FROM event_store_streams
     WHERE stream_id = $1 FOR SHARE";
const IS_LAST_REVIEW: &str = "SELECT EXISTS (SELECT FROM event_store_events
     WHERE stream_id = $1 AND stream_version = $2 AND recorded_at = $3::text::timestamptz
       AND payload->>'reviewStatus' = $4)";
const MAPPING_STREAM: &str = "catalog.provider-scope-mapping-";
/// `lockActiveCatalogProviderProfileVersion`. It is read after that.
const HOLD_PROFILE: &str = "SELECT FROM catalog_provider_integration_profile_versions
     WHERE provider_key = 'tcgplayer' AND ingestion_unit_key = $1 AND active
       AND lifecycle = 'active'
     FOR SHARE";

/// What the extension is to look at next, and the requests that were closed on the way to it.
#[derive(Debug, Default)]
pub struct Current {
    pub request: Option<Value>,
    pub closed: Vec<Closed>,
}

/// Gives the open request to whoever asks with this grant, after the requests had their turn: the worker's
/// may be long in coming. None for a grant that has ended.
pub async fn current(
    handler: &Handler<'_>,
    settings: &Settings,
    grant: &str,
    environment: &str,
) -> Result<Option<Current>, Error> {
    if handler.rows(LIVE, &[&grant]).await?.is_empty() {
        return Ok(None);
    }
    let mut told = Current::default();
    if settings.may_advance {
        loop {
            match advance(handler).await? {
                Advanced::Nothing => break,
                Advanced::Opened => {}
                Advanced::Closed(closed) => told.closed.push(closed),
            }
        }
    }
    let ready = handler.rows(READY, &[&environment]).await?;
    let Some(ready) = ready.first() else {
        return Ok(Some(told));
    };
    let (request, job): (String, String) = (at(ready, 0)?, at(ready, 1)?);
    let (generation, line): (i32, i32) = (at(ready, 2)?, at(ready, 3)?);
    let of = (request.as_str(), job.as_str(), generation);
    let asked = handler.rows(JOB, &[&job]).await?;
    let asked = asked.first().ok_or(Error::State)?;
    let (kind, payload): (String, Value) = (at(asked, 0)?, at(asked, 1)?);
    let is_of_products = kind == Wanted::Products.kind();

    // Whoever began to answer it has given up. Nobody else can go on with that.
    if is_of_products && has_parts(handler, &request).await? {
        let closed = close(handler, of, UNAVAILABLE, "sealed-parts-abandoned").await?;
        told.closed.push(closed);
        return Ok(Some(told));
    }
    if wanted(handler, settings, &payload).await?.is_none() {
        let closed = close(handler, of, "extension-request-stale", "recheck-refused").await?;
        told.closed.push(closed);
        return Ok(Some(told));
    }
    let binds: [&(dyn tokio_postgres::types::ToSql + Sync); 4] =
        [&job, &generation, &environment, &grant];
    let given = handler.rows(GIVE, &binds).await?;
    let given = given.first().ok_or(Error::State)?;
    let mut request = json!({
        "kind": "set-names",
        "requestId": at::<String>(given, 0)?,
        "productLineId": line,
        "expiresAt": at::<String>(given, 1)?,
    });
    if is_of_products {
        let scope = Scope::read(&payload["scope"]);
        let is_of_cards = scope.of("ingestionUnitKey").and_then(game::cards_line);
        let kind = is_of_cards.map_or("sealed-products", |_| "card-products");
        request["kind"] = kind.into();
        let set = scope.of("setId").and_then(|id| id.parse::<i64>().ok());
        request["setNameId"] = set.ok_or(Error::State)?.into();
        request["searchName"] = scope.of("setName").ok_or(Error::State)?.into();
    }
    told.request = Some(request);
    Ok(Some(told))
}

async fn has_parts(handler: &Handler<'_>, request: &str) -> Result<bool, Error> {
    let rows = handler.rows(HAS_PARTS, &[&request]).await?;
    at(rows.first().ok_or(Error::State)?, 0)
}

/// The record of the scope a request is for, if the Catalog wants it still: that scope, the mapping that
/// says where a set is found, and the profile have not changed since. For products all of that stays so
/// until the transaction ends.
pub(super) async fn wanted(
    handler: &Handler<'_>,
    settings: &Settings,
    payload: &Value,
) -> Result<Option<String>, Error> {
    let scope = Scope::read(&payload["scope"]);
    let is_of_products = Wanted::of(&scope) == Wanted::Products;
    let parent = handler
        .rows(PARENT, &[&payload["syncRunId"].as_str()])
        .await?;
    let Some(parent) = parent.first() else {
        return Ok(None);
    };
    let parent = at::<Value>(parent, 0)?["scope"].take();
    if !is_active(handler, &parent, is_of_products).await? {
        return Ok(None);
    }
    let record = parent["reference"]["scopeRecordId"].as_str();
    let record = record.unwrap_or_default();
    let mappings = of_scope(handler, record, is_of_products).await?;
    let Some(unit) = scope.of("ingestionUnitKey") else {
        return Ok(None);
    };
    let mut of_unit = mappings.iter().filter(|one| one.unit == unit);
    if is_of_products {
        let mut own = of_unit.filter(|one| one.mapping.provider_key == TCGPLAYER);
        let (Some(only), None) = (own.next(), own.next()) else {
            return Ok(None);
        };
        if !finds_the_set(handler, &scope, only).await? || !is_reviewed(handler, only).await? {
            return Ok(None);
        }
    } else {
        let line = scope.of("productLineId");
        let is_elsewhere = |one: &Accepted| {
            let own = one.mapping.product_line_id.as_deref();
            own.is_some() && own != line
        };
        if of_unit.any(is_elsewhere) {
            return Ok(None);
        }
    }
    let of = (&scope, unit, is_of_products);
    let is_current = is_profile_current(handler, settings, payload, of).await?;
    Ok(is_current.then(|| record.to_owned()))
}

/// Whether the mapping is the one that the request was made with, and names the same set as then.
async fn finds_the_set(
    handler: &Handler<'_>,
    scope: &Scope,
    accepted: &Accepted,
) -> Result<bool, Error> {
    let mapping: &Mapping = &accepted.mapping;
    let planned = format!(
        "|mapping:{}:{}",
        mapping.mapping_id, mapping.mapping_version
    );
    let is_planned_with = scope
        .of("planningFingerprint")
        .is_some_and(|by| by.ends_with(&planned));
    let line = game::products_line(&mapping.unit_key).filter(|line| mapping.names_a_set_of(*line));
    let Some(line) = line.filter(|_| is_planned_with) else {
        return Ok(false);
    };
    let sets = held(handler, &[mapping]).await?;
    Ok(mapping.found(line, &sets).is_some_and(|found| {
        let is = |member, value: String| scope.of(member) == Some(value.as_str());
        is("productLineId", found.product_line_id.to_string())
            && is("setId", found.set_name_id.to_string())
            && is("setName", found.search_name)
    }))
}

async fn is_reviewed(handler: &Handler<'_>, accepted: &Accepted) -> Result<bool, Error> {
    let stream = format!("{MAPPING_STREAM}{}", accepted.mapping.mapping_id);
    let head = handler.rows(HOLD_STREAM, &[&stream]).await?;
    let Some(head) = head.first() else {
        return Ok(false);
    };
    let version: i64 = at(head, 0)?;
    let since = &accepted.mapping.mapping_version;
    let binds: [&(dyn tokio_postgres::types::ToSql + Sync); 4] =
        [&stream, &version, since, &accepted.review];
    let rows = handler.rows(IS_LAST_REVIEW, &binds).await?;
    at(rows.first().ok_or(Error::State)?, 0)
}

/// Whether the version of the profile is active that the request was made with, and nobody stopped it.
async fn is_profile_current(
    handler: &Handler<'_>,
    settings: &Settings,
    payload: &Value,
    (scope, unit, is_of_products): (&Scope, &str, bool),
) -> Result<bool, Error> {
    let line = match is_of_products {
        true => game::products_line(unit),
        false => game::set_names_line(unit),
    };
    let is_of_line = |line: u32| scope.of("productLineId") == Some(line.to_string().as_str());
    if !line.is_some_and(is_of_line) {
        return Ok(false);
    }
    if is_of_products {
        handler.rows(HOLD_PROFILE, &[&unit]).await?;
    }
    let stored = versions(handler, TCGPLAYER)
        .await
        .map_err(|halt| match halt {
            Halt::Error(error) => error,
            _ => Error::State,
        })?;
    let asked = Scope::read(&json!({ "provider": TCGPLAYER, "ingestionUnitKey": unit }));
    let (_, active) = profile::active(&stored, &asked).map_err(|_| Error::State)?;
    let Some(active) = active.filter(|one| one.version.profile["status"] == "active") else {
        return Ok(false);
    };
    let of = &active.version;
    let own = [&of.provider, &of.key, &of.version, &of.unit].map(String::as_str);
    let members = [
        "providerKey",
        "profileKey",
        "profileVersion",
        "ingestionUnitKey",
    ];
    let made_with = members.map(|member| payload["profileSnapshot"][member].as_str());
    Ok(own.map(Some) == made_with && settings.imports.allows(of).is_ok())
}
