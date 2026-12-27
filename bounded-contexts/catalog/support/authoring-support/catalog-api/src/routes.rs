//! The routes themselves: who may call each, and the handler behind it. `support/api.ts` and the
//! route files of the features it mounts.

use crate::{
    NAME, Stop, authored, bulk,
    command::Commands,
    dimensions, fields,
    references::{self, ReferenceRecord, ReferenceType},
    sent,
    table::{Row, Table},
    templates::{self, Template},
};
use chase_sets_api_mounts::{
    Access, Answer, Answering, Answers, Body, Call, Context, Failed, Mount, Projection, Refusals,
    Rule, Subscription, Waits,
};
use chase_sets_event_store::{self as store, Pool};
use http::{Method, StatusCode};
use serde_json::json;
use std::sync::Arc;

const REFUSALS: Refusals = Refusals {
    signed_out: Some("Authentication required."),
    forbidden: Some("Forbidden."),
};

const fn read(path: &'static str) -> Rule {
    Rule {
        method: Method::GET,
        path,
        access: Access::Permission("catalog.view"),
        refusals: REFUSALS,
        waits: Waits::All,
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

pub static CONTEXT: Context = Context {
    mount: &Mount {
        name: NAME,
        rules: &[
            read(dimensions::ALL),
            post(dimensions::ALL),
            post(dimensions::PREVIEW),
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
            read(fields::ONE),
            put(fields::ONE),
            post(fields::ACTIVATE),
            post(fields::DEPRECATE),
            post(fields::ARCHIVE),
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
            read(references::types::ONE),
            put(references::types::ONE),
            post(references::types::PUBLISH),
            post(references::types::DEPRECATE),
            post(references::types::ARCHIVE),
            read(references::records::ALL),
            post(references::records::ALL),
            post(references::records::PREVIEW),
            read(references::records::ONE),
            put(references::records::ONE),
            post(references::records::PUBLISH),
            post(references::records::DEPRECATE),
            post(references::records::ARCHIVE),
        ],
        relayed: &[],
        projections: projections! {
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
        },
    },
    reads: &[],
    settings: &[],
    answers: |hosted| {
        Arc::new(Routes {
            catalog: hosted.database(NAME),
        })
    },
};

struct Routes {
    catalog: Pool,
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
        let id = call.params.get("id");
        let rule = (rule.method.as_str(), rule.path);
        Ok(match rule {
            ("GET", dimensions::ALL) => Answer::ok(dimensions::TABLE.page(db, &call.query).await?),
            ("GET", dimensions::ONE) => {
                found(dimensions::detail(db, id).await?, dimensions::NOT_FOUND)
            }
            ("GET", fields::ALL) => Answer::ok(fields::TABLE.page(db, &call.query).await?),
            ("GET", fields::ONE) => found(fields::TABLE.row(db, id).await?, fields::NOT_FOUND),
            ("GET", templates::ALL) => Answer::ok(templates::TABLE.page(db, &call.query).await?),
            ("GET", templates::ONE) => {
                found(templates::TABLE.row(db, id).await?, templates::NOT_FOUND)
            }
            ("GET", types::ALL) => Answer::ok(types::TABLE.page(db, &call.query).await?),
            ("GET", types::ONE) => found(types::TABLE.row(db, id).await?, types::NOT_FOUND),
            ("GET", records::ALL) => Answer::ok(records::TABLE.page(db, &call.query).await?),
            ("GET", records::ONE) => found(records::TABLE.row(db, id).await?, records::NOT_FOUND),
            ("POST", types::PREVIEW) => preview(db, &types::TABLE, call.body).await?,
            ("POST", records::PREVIEW) => preview(db, &records::TABLE, call.body).await?,
            ("POST", dimensions::PREVIEW) => preview(db, &dimensions::TABLE, call.body).await?,
            ("POST", fields::PREVIEW) => preview(db, &fields::TABLE, call.body).await?,
            _ => return self.command(rule, call).await,
        })
    }

    async fn command(&self, rule: (&str, &str), call: Call) -> Result<Answer, Stop> {
        let caller = call.signed_in()?;
        let commands = Commands {
            db: &self.catalog,
            context: store::Context {
                tenant_id: caller.tenant_id.clone(),
                performed_by_user_id: caller.user_id.clone(),
                for_account_id: caller.account_id.clone(),
                trace: call.trace.clone(),
            },
            commits: &call.commits,
        };
        let (params, body) = (&call.params, call.body);
        let is_about = |all| rule.1.starts_with(all);
        let answer = if is_about(dimensions::ALL) {
            dimensions::command(&commands, rule, params, body).await?
        } else if is_about(fields::ALL) {
            fields::command(&commands, rule, params, body).await?
        } else if is_about(templates::ALL) {
            authored::command::<Template>(&commands, rule, params, body).await?
        } else if is_about(references::types::ALL) {
            authored::command::<ReferenceType>(&commands, rule, params, body).await?
        } else {
            authored::command::<ReferenceRecord>(&commands, rule, params, body).await?
        };
        answer.ok_or_else(|| unhandled().into())
    }
}

fn unhandled() -> Failed {
    Failed("a rule has no handler".into())
}

fn found(row: Option<Row>, missing: &str) -> Answer {
    match row {
        Some(row) => Answer::ok(row.into()),
        None => Answer::error(StatusCode::NOT_FOUND, "not_found", missing),
    }
}

/// A body that is not JSON is read as one that says nothing.
async fn preview(db: &Pool, table: &Table, body: Body) -> Result<Answer, Stop> {
    let sent = sent::any(body).await?.unwrap_or_else(|| json!({}));
    Ok(Answer::ok(bulk::preview(db, table, &sent).await?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::{Caller, Commits, Hosted, Limits, Query};
    use http::HeaderMap;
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
        let databases = HashMap::from([(NAME, pool.clone())]);
        let hosted = Hosted::new(databases, HashMap::new(), Arc::new(Limits::new(pool)));
        let call = Call {
            caller: Some(Caller {
                tenant_id: "tnt_1".into(),
                user_id: "usr_1".into(),
                account_id: "acc_1".into(),
                permissions: vec!["catalog.view", "catalog.manage"],
            }),
            params: rule.params(path),
            query: Query::default(),
            headers: HeaderMap::new(),
            body: Body::new(async { Ok(body.into()) }),
            trace: None,
            commits: Commits::default(),
        };
        (CONTEXT.answers)(&hosted).answer(rule, call).await
    }

    /// The kinds of records: their paths, an id of one, and what takes one out of draft.
    const KINDS: [(&str, &str, &str); 5] = [
        (dimensions::ALL, "dim_1", "activate"),
        (fields::ALL, "fld_1", "activate"),
        (templates::ALL, "dtp_1", "publish"),
        (references::types::ALL, "rft_1", "publish"),
        (references::records::ALL, "ref_1", "publish"),
    ];

    /// The path of a rule about one record of its kind, and a body it can read.
    fn asked(rule: &Rule) -> (String, String) {
        let mut kinds = KINDS.iter();
        let kind = kinds.find(|(all, ..)| rule.path.starts_with(all));
        let (_, id, begin) = kind.unwrap();
        let path = rule.path.replace("{id}", id).replace("{optionId}", "chc_1");
        (path, BODY.replace("begin", begin))
    }

    /// A body every route can read.
    const BODY: &str = r#"{
        "dimensionId": "dim_1", "fieldId": "fld_1", "optionId": "chc_1", "optionIds": [], "key": "a",
        "code": "a", "name": "A", "label": "A", "valueType": "string", "action": "begin",
        "behavior": { "filterable": true, "searchable": true, "sortable": true },
        "displayTemplateId": "dtp_1", "target": {}, "titleTemplate": "{item.title}",
        "referenceTypeId": "rft_1", "referenceRecordId": "ref_1", "typeKey": "a",
        "selection": { "ids": ["dim_1"] }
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
            let (permission, waits) = match rule.method {
                Method::GET => ("catalog.view", Waits::All),
                _ => ("catalog.manage", Waits::None),
            };
            assert_eq!(rule.access, Access::Permission(permission), "{}", rule.path);
            assert_eq!(rule.waits, waits, "{}", rule.path);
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
}
