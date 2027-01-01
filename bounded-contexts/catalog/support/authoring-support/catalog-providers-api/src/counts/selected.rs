//! What has to be counted of the scopes that were chosen, and what a quote of it is held to: `resolve` of
//! `createScopeSyncCountRuntime`.

use crate::{
    batch::Selection,
    batches::{MOST, chosen, unread},
    confirm::HELD,
    daily::Connection,
    routes::Asking,
};
use catalog_scope_sync_count_quote::{CountSelectionResolution, count_fingerprint};
use chase_sets_api_mounts::{Answer, Failed, rows};
use chase_sets_catalog_api::{Refused, decisions::compare, requests::Stop};
use chase_sets_catalog_integration_jobs_runner::{
    postgres::{PROFILES, stored},
    run,
};
use chase_sets_catalog_scope_sync_batch_runner::postgres::counts;
use chase_sets_catalog_sync_scope_planner::{
    profile::Profile,
    scrydex::{Count, Kind, PROVIDER},
};
use chase_sets_event_store::{Row, Type};
use chase_sets_projection_runner::{
    js,
    postgres::{Error, row::node_row},
};
use http::StatusCode;
use serde_json::{Map, Value, json, value::to_raw_value};
use tokio::sync::Mutex;

/// Every column of a scope, because a quote is held to all of them, and its day as the midnight it begins with.
pub const RECORDS: &str = r#"scope_record_id, product_domain, scope_kind, reference_type_key, reference_record_id,
    reference_record_key, name_i18n, name, parent_scope_record_id, product_line_scope_record_id,
    series_scope_record_id, to_char(release_date, 'YYYY-MM-DD"T00:00:00.000Z"') AS release_date,
    official_set_code, language_editions, attributes, relationships, lifecycle_status, updated_at"#;
/// Each as the TypeScript has it, because a quote is held to all of them: `resolveAcceptedMappings`.
const MAPPINGS: &str = r#"SELECT *,
        to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at
     FROM catalog_provider_scope_mappings
     WHERE scope_record_id = ANY($1) AND review_status IN ('accepted', 'auto-accepted')
     ORDER BY scope_record_id ASC, provider_key ASC, unit_key ASC"#;
/// What a unit has to be open for, before its sets are quoted.
const NEEDED: [&str; 3] = ["provider-transport", "provider-option-query", "import"];
const INCOMPLETE: &str = "Count quote requires the complete active selection.";

pub type Stored = Map<String, Value>;

struct Target {
    scope: String,
    is_sealed: bool,
    told: Value,
}

pub async fn resolved(
    asking: &Asking,
    selection: &Selection,
) -> Result<CountSelectionResolution, Stop> {
    let mut db = asking.catalog.session().await?;
    let records = named(chosen(&mut db, RECORDS, selection).await?)?;
    if records.len() > MOST {
        return Err(Stop::Told(Answer::relayed()));
    }
    let is_active = |record: &Stored| text(record, "lifecycle_status") == Some("active");
    let is_whole = match selection {
        Selection::Ids(ids) => ids.len() == records.len(),
        Selection::Matching { .. } => true,
    };
    if !is_whole || !records.iter().all(is_active) {
        return Err(Refused(INCOMPLETE.into()).into());
    }
    let ids: Vec<&str> = records.iter().filter_map(id).collect();
    let mappings = if ids.is_empty() {
        Vec::new()
    } else {
        named(db.query(MAPPINGS, &[(&ids, Type::TEXT_ARRAY)]).await?)?
    };
    let profiles = db.query_into(PROFILES, &[(&PROVIDER, Type::TEXT)], |rows| {
        let versions = rows.iter().map(|row| {
            let stored = stored(row).ok()?.ok()?;
            Some(run::planned(&stored))
        });
        versions.collect::<Option<Vec<_>>>()
    });
    let profiles = profiles.await?.ok_or_else(|| unread(Error::State))?;

    let db = Connection(Mutex::new(db));
    let mut targets: Vec<Target> = Vec::new();
    for record in &records {
        for mapping in mappings.iter().filter(|mapping| id(mapping) == id(record)) {
            let Some(wanted) = wanted(record, mapping, &profiles)? else {
                continue;
            };
            let is_stopped = |capability: &&str| {
                let controls = &asking.controls;
                !controls
                    .stopping(capability, PROVIDER, &wanted.unit)
                    .is_empty()
            };
            if NEEDED.iter().any(is_stopped) {
                // The TypeScript API says by what.
                return Err(Stop::Told(Answer::relayed()));
            }
            let count = Count {
                language: selection.language().unwrap_or("en").to_owned(),
                ..wanted
            };
            let standing = counts::standing(&db, &asking.environment, &count).await;
            let standing = standing.map_err(unread)?;
            let scope = id(record).unwrap_or_default().to_owned();
            let target = Target {
                is_sealed: count.kind == Kind::OnePieceSealed,
                told: json!({
                    "scopeRecordId": scope,
                    "query": standing.query,
                    "source": standing.source,
                    "blocked": standing.is_blocked,
                }),
                scope,
            };
            let is_same = |one: &&mut Target| {
                one.scope == target.scope && one.told["query"] == target.told["query"]
            };
            match targets.iter_mut().find(is_same) {
                Some(one) => *one = target,
                None => targets.push(target),
            }
        }
    }
    targets.sort_by(|a, b| compare(&a.scope, &b.scope).then(a.is_sealed.cmp(&b.is_sealed)));

    let versions = profiles.iter().map(|profile| {
        json!({
            "key": profile.key(),
            "version": profile.version(),
            "lifecycle": profile.record["lifecycle"],
            "active": profile.record["active"],
        })
    });
    let membership = json!({
        "selection": selection.value(),
        "records": records,
        "mappings": mappings,
        "profiles": versions.collect::<Vec<_>>(),
    });
    let raw = |value: &Value| to_raw_value(value).map_err(|_| rows::unread());
    let fingerprint = count_fingerprint(&*raw(&membership)?).map_err(|_| rows::unread())?;
    let targets = targets.iter().map(|target| raw(&target.told));
    Ok(CountSelectionResolution {
        membership_fingerprint: fingerprint,
        targets: targets.collect::<Result<_, _>>()?,
    })
}

fn named(rows: Vec<Row>) -> Result<Vec<Stored>, Failed> {
    let rows = rows.iter().map(node_row);
    rows.collect::<Result<_, _>>().map_err(|_| rows::unread())
}

fn text<'a>(row: &'a Stored, name: &str) -> Option<&'a str> {
    row.get(name).and_then(Value::as_str)
}

fn id(row: &Stored) -> Option<&str> {
    text(row, "scope_record_id")
}

/// `CountAcquisitionRefused`, where a scope is why.
fn unquotable(reason: &str) -> Stop {
    let [code, message] = HELD;
    let told = json!({ "error": { "code": code, "message": message, "reason": reason } });
    Stop::Told(Answer::new(StatusCode::CONFLICT, told))
}

/// What is counted of a set by one of its mappings, if anything is. Its language is not said yet.
pub fn wanted(
    record: &Stored,
    mapping: &Stored,
    profiles: &[Profile],
) -> Result<Option<Count>, Stop> {
    if text(mapping, "provider_key") != Some(PROVIDER)
        || text(mapping, "disposition") == Some("no-equivalent")
    {
        return Ok(None);
    }
    let unit = text(mapping, "unit_key").unwrap_or_default();
    let (form, list) = if unit.contains(":single-card:") {
        ("single-card", "cards")
    } else if unit.contains(":sealed-product:") {
        ("sealed-product", "sealed-products")
    } else {
        return Ok(None);
    };
    let domain = text(record, "product_domain").unwrap_or_default();
    let kind = match (domain, form) {
        ("one-piece", "single-card") => Kind::OnePieceCards,
        ("one-piece", _) => Kind::OnePieceSealed,
        ("lorcana", "single-card") => Kind::LorcanaCards,
        ("lorcana", _) => return Err(unquotable("unsupported-product-form")),
        _ => return Err(unquotable("unsupported-product-domain")),
    };
    if unit != format!("{PROVIDER}:{domain}:{form}:source-observation-import") {
        return Err(unquotable("unexpected-unit-key"));
    }
    let mut own = profiles.iter().filter(|profile| {
        profile.is_active() && profile.can("provider-option-query") && profile.unit == unit
    });
    let Some(profile) = own.next() else {
        return Err(unquotable("active-option-query-profile-missing"));
    };
    if own.next().is_some() {
        return Err(unquotable("active-option-query-profile-ambiguous"));
    }
    let lists = profile.record["profile"]["optionQueries"].as_array();
    let mut lists = lists.ok_or_else(rows::unread)?.iter();
    if !lists.any(|one| one["queryKind"] == list) {
        return Err(unquotable("profile-option-query-missing"));
    }
    let own = |name: &str| {
        let text = text(mapping, name).map(js::trim);
        text.filter(|text| !text.is_empty())
    };
    let set_id = own("set_id");
    let set_name = own("set_name").filter(|name| {
        // An id goes into an address, and a name into a search.
        profile.supports("set-name") && !name.contains(['\\', '"'])
    });
    let set = set_id.or(set_name).filter(|set| ![".", ".."].contains(set));
    let Some(set) = set else {
        return Err(unquotable("provider-set-id-missing"));
    };
    if !["set", "expansion"].contains(&text(record, "scope_kind").unwrap_or_default()) {
        return Err(unquotable("unsupported-scope-kind"));
    }
    Ok(Some(Count {
        unit: unit.to_owned(),
        profile_key: profile.key().to_owned(),
        profile_version: profile.version().to_owned(),
        kind,
        language: String::new(),
        set: set.to_owned(),
    }))
}
