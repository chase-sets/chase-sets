//! Publishing an item, what would stand in the way of publishing many, and an item with whether it
//! could be published. `features/catalog-items/api/runtime.ts`.

use crate::{
    Refused, Stop,
    bulk::{distinct, selected},
    command::{Commands, conflict},
    item::Item,
    items::{TABLE, previewed},
    must,
    queue::{Done, Work},
    sent,
    table::{Row, iso_utc},
};
use chase_sets_api_mounts::{
    Answer, Body, Failed, Params,
    rows::{self, Bind},
};
use chase_sets_catalog_authoring_jobs_runner::{
    Refusal,
    item::{STREAM, UNCREATED},
    postgres::{
        Error,
        found::{self, Found, Rows, find, judge},
    },
    publication::{self, PRECONDITION, PUBLISH_NONE, PUBLISHED, Readiness, Rules, allowed, titled},
};
use chase_sets_event_store::{Pool, StoreError};
use http::StatusCode;
use serde_json::{Value, json};
use std::{collections::HashMap, sync::LazyLock};

pub const NOT_FOUND: &str = "Catalog item not found.";

/// Reads each statement on a connection of its own.
pub struct Reads<'a>(pub &'a Pool);

impl Rows for Reads<'_> {
    async fn rows(
        &self,
        sql: &'static str,
        binds: &[found::Bind<'_>],
    ) -> Result<Vec<chase_sets_event_store::Row>, Error> {
        let session = self.0.session().await;
        let mut session = session.map_err(|_| Error::Database)?;
        let rows = session.query(sql, binds).await;
        rows.map_err(|_| Error::Database)
    }
}

/// `catalogItemDetailPageResponseColumns`
static DETAIL: LazyLock<String> = LazyLock::new(|| {
    let time = |name| iso_utc(name, name);
    let (resolved, updated) = (time("display_identity_resolved_at"), time("updated_at"));
    format!(
        "SELECT catalog_item_id, language_code, title_i18n, title, subtitle_i18n, subtitle, display_template_key, display_identity_hash, {resolved}, description_i18n, description, blueprint_id, blueprint, status, field_values, categories, external_catalog_item_references, external_product_references, tags, image_urls, product_asset_sets, image_fallback, {updated} FROM catalog_admin_catalog_item_detail_pages WHERE catalog_item_id = $1"
    )
});

/// `getCatalogItemDetailWithReadiness`
pub async fn detail(db: &Pool, id: &str) -> Result<Option<Row>, Failed> {
    let Some(mut row) = rows::all(db, &DETAIL, &[Bind::Text(id)]).await?.pop() else {
        return Ok(None);
    };
    let found = found(db, &[id.to_owned()]).await;
    let readiness = found.get(id);
    let readiness = readiness.map_or(&Readiness::Unavailable, |found| &found.readiness);
    let code = readiness.refusal().map(|(_, code)| code);
    let draft = row.get("status").is_some_and(|status| status == "draft");
    let needs = found.get(id).filter(|_| draft);
    let publication = json!({
        "status": readiness.name(),
        "reason_code": code,
        "missing_tokens": readiness.missing(),
        "retryable": code.is_some(),
        "precondition": needs.map_or(Value::Null, |found| found.row.precondition()),
    });
    row.insert("display_identity_publication".into(), publication);
    Ok(Some(row))
}

/// The items there are of these, judged. What cannot be read leaves an item out, or its display
/// identity unavailable.
async fn found(db: &Pool, ids: &[String]) -> HashMap<String, Found> {
    let mut found = find(&Reads(db), ids).await.unwrap_or_default();
    // Those it could not judge say so themselves.
    judge(&Reads(db), &mut found).await.ok();
    let found = found.into_iter();
    found.map(|found| (found.id.clone(), found)).collect()
}

/// `previewBulkPublish`
pub async fn preview(db: &Pool, sent: &Value) -> Result<Value, Stop> {
    let (mode, ids) = selected(db, &TABLE, sent).await?;
    // A list may hold none.
    must(mode == "filter" || !ids.is_empty(), PUBLISH_NONE)?;
    let mut found = find(&Reads(db), &ids).await.map_err(unread)?;
    judge(&Reads(db), &mut found).await.ok();
    let found = found.iter();
    let found: HashMap<_, _> = found.map(|found| (found.id.as_str(), found)).collect();
    let candidates = ids.iter().map(|id| {
        let found = found.get(id.as_str());
        publication::candidate(id, found.map(|found| (&found.row, &found.readiness)))
    });
    Ok(previewed(mode, &ids, candidates.collect()))
}

/// The publication of many items, which are named one by one.
pub fn confirmed(sent: &Value) -> Result<Work, Refused> {
    let ids = sent.get("itemIds").and_then(Value::as_array).into_iter();
    let ids = ids.flatten().filter_map(Value::as_str).map(str::to_owned);
    let ids: Vec<String> = ids.collect();
    let ids: Vec<String> = distinct(&ids).into_iter().map(str::to_owned).collect();
    must(!ids.is_empty(), PUBLISH_NONE)?;
    Ok(Work {
        kind: "catalog.authoring.items.publish".into(),
        action: "publish".into(),
        ids,
        done: Done::Each,
    })
}

fn unread(_: Error) -> Failed {
    Failed("the items to publish could not be read".into())
}

/// The version a caller wants an item to have. None for whichever it has.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Wanted {
    Any,
    None,
    Version(i64),
}

impl Wanted {
    fn of(body: &Value) -> Result<Self, Refused> {
        if body.is_null() {
            return Err(Refused("The request body must not be null.".into()));
        }
        Self::sent(body.get("expectedVersion"))
    }

    /// `toExpectedVersion`
    pub fn sent(given: Option<&Value>) -> Result<Self, Refused> {
        let told = "expectedVersion must be a non-negative integer, any, or no_stream.";
        Ok(match given {
            None => Self::Any,
            Some(given) if given == "any" => Self::Any,
            Some(given) if given == "no_stream" => Self::None,
            Some(given) => Self::Version(sent::version(given).ok_or_else(|| Refused(told.into()))?),
        })
    }

    /// Whether an item at this version, which is there, is the one that is wanted.
    fn is(self, version: i64) -> Result<(), Answer> {
        match self {
            Self::None => Err(conflict("Expected no stream but stream already exists.")),
            Self::Version(wanted) if wanted != version => Err(conflict(
                "Expected stream version does not match current version.",
            )),
            _ => Ok(()),
        }
    }
}

/// `PublishCatalogItem`: an item is published only with the display identity it has now.
pub async fn publish(commands: &Commands<'_>, params: &Params, body: Body) -> Result<Answer, Stop> {
    let id = sent::id(Some(params.get("id")), "cat", "itemId")?;
    let wanted = Wanted::of(&sent::json(body).await?)?;
    let stream = format!("{STREAM}{id}");
    let seen = commands.look::<Item>(&stream).await?;
    let item = seen.now.as_ref();
    let item = item.ok_or_else(|| Refused(UNCREATED.into()))?;
    let state = item.to_publish().ok_or(StoreError::History)?;
    let reads = Reads(commands.db);
    let rules = match &state.blueprint {
        Some(blueprint) if state.status == "draft" => found::rules(&reads, blueprint)
            .await
            .map_err(|_| identity(&Readiness::Unavailable))?,
        _ => Rules::default(),
    };
    allowed(&state, &rules).map_err(told)?;
    let shown = async || {
        let found = find(&reads, std::slice::from_ref(&id)).await;
        let found = found.ok().and_then(|mut found| found.pop());
        let mut found = found.ok_or_else(|| identity(&Readiness::Unavailable))?;
        let item = found.item.as_ref();
        let shows = found.row.shows(item, &state, found.collation);
        shows.map_err(told)?;
        judge(&reads, std::slice::from_mut(&mut found)).await.ok();
        Ok::<_, Stop>(found)
    };
    let mut found = shown().await?;
    if found.readiness == Readiness::Outdated {
        match found.refresh(&reads).await {
            Ok(true) => found = shown().await?,
            Ok(false) => return Err(identity(&Readiness::Outdated)),
            Err(_) => return Err(identity(&Readiness::Unavailable)),
        }
    }
    let resolved = found.resolved.as_ref();
    let resolved = resolved.filter(|_| found.readiness == Readiness::Current);
    titled(resolved.ok_or_else(|| identity(&found.readiness))?).map_err(told)?;
    wanted.is(seen.version).map_err(Stop::Told)?;
    let naming = found.naming();
    let naming = naming.map_err(|_| identity(&Readiness::Unavailable))?;
    let published = (PUBLISHED, json!({ "blueprintId": state.blueprint }));
    let events = naming.into_iter().chain([published]);
    Ok(Answer::ok(
        commands.change(&stream, &id, seen, events).await?,
    ))
}

/// Why an item stays a draft, as its publisher reads it.
fn told(refused: publication::Refused) -> Stop {
    match refused {
        publication::Refused::Identity(readiness) => identity(&readiness),
        publication::Refused::Unmet(unmet) => refusal(json!({
            "code": PRECONDITION,
            "reason_code": PRECONDITION,
            "message": unmet.words,
            "missingFieldIds": unmet.missing,
        })),
        publication::Refused::Rule(Refusal(words)) => Refused(words).into(),
        publication::Refused::Unread => StoreError::History.into(),
    }
}

/// `CatalogItemPublicationError`. None is made of a display identity that is in order.
fn identity(readiness: &Readiness) -> Stop {
    let (message, code) = readiness.refusal().unwrap_or_default();
    refusal(json!({
        "code": code,
        "message": message,
        "readiness": readiness.name(),
        "missingTokens": readiness.missing(),
    }))
}

fn refusal(error: Value) -> Stop {
    Stop::Told(Answer::new(StatusCode::CONFLICT, json!({ "error": error })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_version_is_whole_or_a_word_for_one() {
        let sent = |given: Value| Wanted::sent(Some(&given)).map_err(|refused| refused.0);
        assert_eq!(Wanted::sent(None), Ok(Wanted::Any));
        for body in [json!({}), json!([]), json!("any")] {
            assert_eq!(Wanted::of(&body), Ok(Wanted::Any), "{body}");
        }
        assert_eq!(
            Wanted::of(&json!({ "expectedVersion": 3 })),
            Ok(Wanted::Version(3))
        );
        assert!(Wanted::of(&Value::Null).is_err());
        for (given, wanted) in [
            (json!("any"), Wanted::Any),
            (json!("no_stream"), Wanted::None),
            (json!(0), Wanted::Version(0)),
            (json!(3.0), Wanted::Version(3)),
        ] {
            assert_eq!(sent(given), Ok(wanted));
        }
        let told = "expectedVersion must be a non-negative integer, any, or no_stream.";
        for given in [
            json!(null),
            json!(-1),
            json!(1.5),
            json!("1"),
            json!(9_007_199_254_740_992_i64),
        ] {
            assert_eq!(sent(given.clone()), Err(told.into()), "{given}");
        }
        assert_eq!(Wanted::Any.is(3), Ok(()));
        assert_eq!(Wanted::Version(3).is(3), Ok(()));
        for (wanted, told) in [
            (
                Wanted::Version(2),
                "Expected stream version does not match current version.",
            ),
            (
                Wanted::None,
                "Expected no stream but stream already exists.",
            ),
        ] {
            assert_eq!(wanted.is(3), Err(conflict(told)));
        }
    }

    #[test]
    fn items_are_named_to_be_published() {
        let work = confirmed(&json!({ "itemIds": [" cat_1", 7, "", "cat_2", "cat_1"] })).unwrap();
        assert_eq!(work.ids, ["cat_1", "cat_2"]);
        for none in [
            json!(null),
            json!({}),
            json!({ "itemIds": "cat_1" }),
            json!({ "itemIds": [" "], "selection": { "ids": ["cat_1"] } }),
        ] {
            assert_eq!(
                confirmed(&none),
                Err(Refused(PUBLISH_NONE.into())),
                "{none}"
            );
        }
    }

    #[test]
    fn a_publisher_is_told_what_stands_in_the_way() {
        let answered = |stop: Stop| match stop {
            Stop::Told(answer) => answer,
            Stop::Failed(failed) => panic!("{failed:?}"),
        };
        let conflicted =
            |error: Value| Answer::new(StatusCode::CONFLICT, json!({ "error": error }));
        let unmet = publication::Unmet {
            code: "fields-missing",
            words: "Missing.".into(),
            missing: vec!["fld_1".into()],
        };
        assert_eq!(
            answered(told(publication::Refused::Unmet(unmet))),
            conflicted(json!({
                "code": "publication-precondition", "reason_code": "publication-precondition",
                "message": "Missing.", "missingFieldIds": ["fld_1"],
            }))
        );
        let degraded = Readiness::Degraded(vec!["name".into()]);
        assert_eq!(
            answered(told(publication::Refused::Identity(degraded))),
            conflicted(json!({
                "code": "display-identity-degraded",
                "message": "Display identity is degraded. Missing: name.",
                "readiness": "degraded", "missingTokens": ["name"],
            }))
        );
        let rule = publication::Refused::from(UNCREATED);
        assert_eq!(answered(told(rule)), Refused(UNCREATED.into()).answer());
        assert!(matches!(
            told(publication::Refused::Unread),
            Stop::Failed(_)
        ));
    }
}
