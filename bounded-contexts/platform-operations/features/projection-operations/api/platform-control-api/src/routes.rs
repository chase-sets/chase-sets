//! The routes themselves: who may call each, and the handler behind it.
//! `projection-operations-routes.ts`, and the reads of Platform Operations over several contexts.

use crate::{
    NAME,
    attention::Attention,
    connections::Connections,
    economics::Economics,
    groups::Groups,
    insights,
    lookup::Lookup,
    operations::{self, Followed, Shown, Work},
    status, wakes,
};
use chase_sets_api_mounts::{
    Access, Acting, Answer, Answering, Answers, Body, Call, Caller, Context, Failed, Hosted, Mount,
    Query, Refusals, Rule, Setting, Waits, coerce, job_events,
};
use chase_sets_event_store::{Pool, Session};
use chase_sets_platform_operations_api::PROJECTIONS;
use http::{Method, StatusCode};
use serde_json::{Value, json};
use std::sync::Arc;

const OPERATIONS: &str = "/api/platform/projections/operations";
const OPERATION: &str = "/api/platform/projections/operations/{operationId}";
/// The host's `streams::ROUTES` name it too.
const EVENTS: &str = "/api/platform/projections/operations/{operationId}/events";
const CANCEL: &str = "/api/platform/projections/operations/{operationId}/cancel";
const REBUILD: &str = "/api/platform/projections/groups/{contextName}/{projectionName}/rebuild";
const REBUILD_ALL: &str = "/api/platform/projections/groups/{contextName}/rebuild";
const RETRY: &str = "/api/platform/projections/{projectionKey}/blocked-streams/{streamId}/retry";
const BLOCKED: &str = "/api/platform/projections/{projectionKey}/blocked-streams";
const ALL: &str = "/api/platform/projections";
const REFRESH: &str = "/api/platform/projections/refresh";
const CHECKPOINT: &str = "/api/platform/projections/refresh-checkpoint";
const WAKES: &str = "/api/platform/projections/wake-status";
const SOLD: &str = "/api/platform/insights/ops/summary";
const SOLD_BY_DAY: &str = "/api/platform/insights/ops/series";
pub(crate) const OFFER: &str = "/api/platform/insights/offer-economics/summary";
const REFERENCE: &str = "/api/platform/support-reference-lookup/{reference}";
const ATTENTION: &str = "/api/platform/operations-attention";
/// The host leaves it to the TypeScript API unless it can say how the Catalog's providers stand.
pub const CONNECTIONS: &str = "/api/platform/provider-connections";

pub(crate) const MAY_VIEW: &str = "projection-operations.view";
pub(crate) const MAY_OPERATE: &str = "projection-operations.operate";
pub(crate) const MAY_REBUILD: &str = "projection-operations.rebuild";
const MAY_SEE_INSIGHTS: &str = "insights-dashboards.view";
const MAY_SUPPORT: &str = "support.platform.manage";

/// Whether this deployment announces what is stored to the wake relay. On unless it says no.
const EMITTING: &str = "PLATFORM_EVENT_STORE_WAKE_NOTIFICATIONS_ENABLED";

pub(crate) const STATES: [&str; 6] = [
    "queued",
    "running",
    "succeeded",
    "failed",
    "cancel_requested",
    "cancelled",
];

/// The contexts that have projections, or whose events they are made of.
pub(crate) const READS: &[&str] = &[
    "auth",
    "authenticity",
    "catalog",
    "channels",
    "checkout",
    "collections",
    "commercial-terms",
    "customer-feedback",
    "discovery",
    "fulfillment",
    "identity",
    "inventory",
    "marketplace",
    "notifications",
    "ordering",
    "payments",
    "platform-operations",
    "pricing",
    "public-presence",
    "settlement",
];

const fn own(method: Method, path: &'static str, permission: &'static str) -> Rule {
    Rule {
        method,
        path,
        access: Access::Permission(permission),
        refusals: Refusals {
            signed_out: Some("Authentication required."),
            forbidden: Some("Forbidden."),
        },
        // They tell of the workers and not of what a caller has just stored.
        waits: Waits::None,
    }
}

/// A read of Platform Operations. It waits for that context, as all of its reads do.
const fn read(path: &'static str, access: Access, refusals: Refusals) -> Rule {
    Rule {
        method: Method::GET,
        path,
        access,
        refusals,
        waits: Waits::All,
    }
}

const fn says(signed_out: &'static str, forbidden: &'static str) -> Refusals {
    Refusals {
        signed_out: Some(signed_out),
        forbidden: Some(forbidden),
    }
}

const OF_INSIGHTS: Refusals = says(
    "Sign in to share platform feedback.",
    "You don't have access to the ops dashboard.",
);
const OF_OFFER: Refusals = says(
    "Sign in to share platform feedback.",
    "You don't have access to offer economics.",
);
const OF_REFERENCES: Refusals = says(
    "Sign in with a support account to look up references.",
    "You do not have permission to look up support references.",
);
const UNSAID: Refusals = Refusals {
    signed_out: None,
    forbidden: None,
};

pub static CONTEXT: Context = Context {
    mount: &Mount {
        name: NAME,
        rules: &[
            own(Method::GET, ALL, MAY_VIEW),
            own(Method::POST, REFRESH, MAY_OPERATE),
            own(Method::POST, CHECKPOINT, MAY_OPERATE),
            // Before the operation of that name, as in the TypeScript API.
            own(Method::GET, BLOCKED, MAY_VIEW),
            own(Method::GET, OPERATIONS, MAY_VIEW),
            own(Method::GET, OPERATION, MAY_VIEW),
            own(Method::GET, EVENTS, MAY_VIEW),
            own(Method::POST, CANCEL, MAY_OPERATE),
            own(Method::POST, REBUILD, MAY_REBUILD),
            own(Method::POST, REBUILD_ALL, MAY_REBUILD),
            own(Method::POST, RETRY, MAY_OPERATE),
            own(Method::GET, WAKES, MAY_VIEW),
            read(SOLD, Access::Permission(MAY_SEE_INSIGHTS), OF_INSIGHTS),
            read(
                SOLD_BY_DAY,
                Access::Permission(MAY_SEE_INSIGHTS),
                OF_INSIGHTS,
            ),
            read(OFFER, Access::Permission(MAY_SEE_INSIGHTS), OF_OFFER),
            read(REFERENCE, Access::Permission(MAY_SUPPORT), OF_REFERENCES),
            // It tells each caller of what they may see.
            read(ATTENTION, Access::SignedIn, UNSAID),
            // It looks at the role too, and refuses in plain text.
            read(CONNECTIONS, Access::Optional, UNSAID),
        ],
        relayed: &[],
        projections: PROJECTIONS,
    },
    reads: READS,
    settings: &[Setting {
        name: EMITTING,
        is_needed: false,
    }],
    answers: |hosted| Arc::new(Routes::new(hosted)),
};

struct Routes {
    control: Pool,
    groups: Groups,
    pricing: Pool,
    economics: Economics,
    lookup: Lookup,
    attention: Attention,
    connections: Connections,
    is_emitting: bool,
}

impl Routes {
    fn new(hosted: &Hosted) -> Self {
        Self {
            control: hosted.database(NAME),
            groups: Groups::new(hosted, READS),
            pricing: hosted.database("pricing"),
            economics: Economics::new(hosted),
            lookup: Lookup::new(hosted),
            attention: Attention::new(hosted),
            connections: Connections::new(hosted),
            is_emitting: hosted.setting(EMITTING).is_none_or(says_yes),
        }
    }

    async fn session(&self) -> Result<Session, Failed> {
        Ok(self.control.session().await?)
    }

    async fn handle(
        &self,
        rule: &Rule,
        call: Call,
        acting: Option<&Acting>,
    ) -> Result<Answer, Failed> {
        match (rule.method.as_str(), rule.path) {
            ("GET", ALL) => Ok(Answer::ok(
                status::overview(&self.control, &self.groups).await?,
            )),
            ("POST", REFRESH) => {
                let told = self.groups.refreshed().await?;
                Ok(Answer::ok(status::refreshed(&told)?))
            }
            ("POST", CHECKPOINT) => self.checkpoint(call).await,
            ("GET", BLOCKED) => {
                let key = call.params.get("projectionKey");
                let stuck = self
                    .groups
                    .stuck(key, limit(call.query.get("limit")))
                    .await?;
                Ok(Answer::ok(json!({
                    "projectionKey": key,
                    "blockedStreams": stuck.streams,
                    "poisonEvents": stuck.events,
                })))
            }
            ("GET", OPERATIONS) => self.list(&call.query).await,
            ("GET", OPERATION) => {
                let id = call.params.get("operationId");
                let found = operations::find(&mut self.session().await?, id).await?;
                Ok(match found {
                    Some(operation) => Answer::ok(json!({ "operation": operation })),
                    None => no_operation(),
                })
            }
            ("GET", EVENTS) => {
                let Caller {
                    account_id,
                    user_id,
                    ..
                } = call.signed_in()?;
                let key = format!("account:{account_id}:user:{user_id}");
                let id = call.params.get("operationId");
                Ok(match Followed::of(&self.control, id).await? {
                    Some(operation) => Answer::feed(job_events::feed(&call, key, operation)),
                    None => no_operation(),
                })
            }
            ("POST", CANCEL) => {
                let user = &call.signed_in()?.user_id;
                let id = call.params.get("operationId");
                let cancelled = operations::cancel(&mut self.session().await?, id, user).await?;
                let status = if cancelled {
                    StatusCode::OK
                } else {
                    StatusCode::CONFLICT
                };
                Ok(Answer::new(
                    status,
                    json!({ "result": { "cancelled": cancelled } }),
                ))
            }
            ("POST", REBUILD) => self.rebuild(call).await,
            ("POST", REBUILD_ALL) => self.rebuild_all(call).await,
            ("POST", RETRY) => {
                let key = call.params.get("projectionKey");
                let work = Work {
                    kind: "retry-blocked-stream",
                    context: context_of(key),
                    key: Some(key),
                    stream: Some(call.params.get("streamId")),
                    ..Work::default()
                };
                self.ask(call.signed_in()?, &work, "Retry queued.").await
            }
            ("GET", WAKES) => {
                let mut db = self.session().await?;
                Ok(Answer::ok(wakes::status(&mut db, self.is_emitting).await?))
            }
            ("GET", SOLD) => insights::summary(&self.pricing, &call.query).await,
            ("GET", SOLD_BY_DAY) => insights::series(&self.pricing, &call.query).await,
            ("GET", OFFER) => self.economics.snapshot(&call.query).await,
            ("GET", REFERENCE) => self.lookup.find(call.params.get("reference")).await,
            ("GET", ATTENTION) => {
                let caller = call.signed_in()?;
                let (control, groups) = (&self.control, &self.groups);
                self.attention.queue(control, groups, caller).await
            }
            ("GET", CONNECTIONS) => self.connections.told(call.caller.as_ref(), acting).await,
            _ => Err(unhandled()),
        }
    }

    async fn list(&self, query: &Query) -> Result<Answer, Failed> {
        let shown = Shown {
            context: query.get("contextName"),
            projection: query.get("projectionName"),
            state: query.get("state").filter(|state| STATES.contains(state)),
            user: query.get("requestedByUserId"),
        };
        let mut db = self.session().await?;
        let operations = operations::list(&mut db, &shown, limit(query.get("limit"))).await?;
        let summary = operations::summary(&mut db, &shown).await?;
        Ok(Answer::ok(
            json!({ "operations": operations, "operationSummary": summary }),
        ))
    }

    async fn checkpoint(&self, mut call: Call) -> Result<Answer, Failed> {
        let said = match said(&mut call).await? {
            Ok(said) => said,
            Err(told) => return Ok(told),
        };
        let name = |key: &str| {
            let name = said.get(key).and_then(Value::as_str)?;
            (1..=200)
                .contains(&name.encode_utf16().count())
                .then_some(name)
        };
        let (Some(target), Some(projection), Some(source)) = (
            name("targetContextName"),
            name("projectionName"),
            name("sourceContextName"),
        ) else {
            let code = "invalid_projection_checkpoint_request";
            return Ok(Answer::refused(StatusCode::BAD_REQUEST, code, None));
        };
        let told = self.groups.refreshed().await?;
        Ok(
            match status::checkpoint(&told, target, projection, source) {
                Some(position) => Answer::ok(json!({ "lastGlobalPosition": position.to_string() })),
                None => {
                    let code = "projection_checkpoint_not_found";
                    Answer::refused(StatusCode::NOT_FOUND, code, None)
                }
            },
        )
    }

    async fn rebuild(&self, mut call: Call) -> Result<Answer, Failed> {
        if let Some(told) = unconfirmed(
            &mut call,
            "rebuild",
            "Projection group rebuild requires confirm = 'rebuild'.",
        )
        .await?
        {
            return Ok(told);
        }
        let work = Work {
            kind: "rebuild-projection-group",
            context: call.params.get("contextName"),
            projection: Some(call.params.get("projectionName")),
            ..Work::default()
        };
        self.ask(call.signed_in()?, &work, "Projection group rebuild queued.")
            .await
    }

    async fn rebuild_all(&self, mut call: Call) -> Result<Answer, Failed> {
        if let Some(told) = unconfirmed(
            &mut call,
            "rebuild-all",
            "Context projection rebuild requires confirm = 'rebuild-all'.",
        )
        .await?
        {
            return Ok(told);
        }
        let work = Work {
            kind: "rebuild-context",
            context: call.params.get("contextName"),
            ..Work::default()
        };
        self.ask(call.signed_in()?, &work, "Context rebuild queued.")
            .await
    }

    async fn ask(&self, caller: &Caller, work: &Work<'_>, message: &str) -> Result<Answer, Failed> {
        let operation = operations::ask(
            &mut self.session().await?,
            work,
            &caller.user_id,
            &caller.account_id,
            &json!({ "message": message }),
        )
        .await?;
        Ok(Answer::new(
            StatusCode::ACCEPTED,
            json!({ "operation": operation }),
        ))
    }
}

fn no_operation() -> Answer {
    Answer::refused(StatusCode::NOT_FOUND, "operation_not_found", None)
}

/// What a body says. One that is not JSON fails, as in the TypeScript API, and one that does not call
/// itself JSON is not read.
async fn said(call: &mut Call) -> Result<Result<Value, Answer>, Failed> {
    let is_json = call
        .header("content-type")
        .is_some_and(|kind| kind.contains("application/json"));
    if !is_json {
        return Ok(Ok(Value::Null));
    }
    let body = std::mem::replace(&mut call.body, Body::empty());
    Ok(match body.read().await {
        Ok(sent) => {
            let said = coerce::parse(&sent);
            Ok(said.ok_or_else(|| Failed("a body is not JSON".into()))?)
        }
        Err(unread) => Err(unread),
    })
}

/// What a caller is told whose body does not say this word.
async fn unconfirmed(call: &mut Call, word: &str, message: &str) -> Result<Option<Answer>, Failed> {
    let said = match said(call).await? {
        Ok(said) => said,
        Err(told) => return Ok(Some(told)),
    };
    let is_confirmed = said.get("confirm").and_then(Value::as_str) == Some(word);
    Ok((!is_confirmed)
        .then(|| Answer::error(StatusCode::BAD_REQUEST, "confirmation_required", message)))
}

/// `readProjectionKeyContextName`
fn context_of(key: &str) -> &str {
    key.split_once('.')
        .map_or("unknown", |(context, _)| context)
}

/// `readLimit`
fn limit(asked: Option<&str>) -> i64 {
    let number = asked.map_or(50.0, coerce::number_of);
    let is_whole = number.fract() == 0.0 && (1.0..=9_007_199_254_740_991.0).contains(&number);
    if is_whole {
        number.min(500.0) as i64
    } else {
        50
    }
}

/// `isEventStoreWakeNotificationEmissionEnabled` of a setting that says something.
fn says_yes(value: &str) -> bool {
    ["1", "true", "yes", "on"]
        .iter()
        .any(|yes| value.eq_ignore_ascii_case(yes))
}

fn unhandled() -> Failed {
    Failed("a rule has no handler".into())
}

impl Answers for Routes {
    fn answer(self: Arc<Self>, rule: &'static Rule, call: Call) -> Answering {
        self.answer_acting(rule, call, None)
    }

    fn answer_acting(
        self: Arc<Self>,
        rule: &'static Rule,
        call: Call,
        acting: Option<Acting>,
    ) -> Answering {
        Box::pin(async move { self.handle(rule, call, acting.as_ref()).await })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::{Commits, Limits};
    use http::{HeaderMap, HeaderValue, header::CONTENT_TYPE};
    use std::{collections::HashMap, time::Duration};

    /// What a route answers over a database that never does.
    async fn answered(rule: &'static Rule, kind: &'static str, sent: &'static str) -> Answered {
        let limits = chase_sets_event_store::Limits {
            connections: 1,
            idle: Duration::ZERO,
            wait: Duration::from_millis(50),
            idle_transaction: None,
        };
        let pool = Pool::new("postgresql://nowhere.invalid/none", limits);
        let databases = CONTEXT.reads.iter().copied().chain([NAME]);
        let hosted = Hosted::new(
            databases.map(|name| (name, pool.clone())).collect(),
            HashMap::new(),
            Arc::new(Limits::new(pool)),
        );
        let path = rule.path.replace("{reference}", "ORD-1");
        let path = path.replace(['{', '}'], "");
        let call = Call {
            caller: Some(Caller {
                tenant_id: "tnt_1".into(),
                user_id: "usr_1".into(),
                account_id: "acc_1".into(),
                permissions: vec![MAY_REBUILD],
            }),
            params: rule.params(&path),
            query: Query::parse(None),
            headers: HeaderMap::from_iter([(CONTENT_TYPE, HeaderValue::from_static(kind))]),
            body: Body::new(async move { Ok(sent.into()) }),
            trace: None,
            commits: Commits::default(),
        };
        let answer = (CONTEXT.answers)(&hosted).answer(rule, call).await?;
        Ok((
            answer.status.as_u16(),
            answer.body["error"]["code"].as_str().unwrap().to_owned(),
        ))
    }

    type Answered = Result<(u16, String), Failed>;

    #[tokio::test]
    async fn every_rule_has_a_handler_that_asks_the_database() {
        // What waits for operators is told also when no database answers, and of the connections nothing but a
        // refusal to who has no role.
        let rules = CONTEXT.mount.rules.iter();
        for rule in rules.filter(|rule| ![ATTENTION, CONNECTIONS].contains(&rule.path)) {
            let word = match rule.path {
                REBUILD_ALL => r#"{"confirm":"rebuild-all"}"#,
                CHECKPOINT => {
                    r#"{"targetContextName":"auth","projectionName":"auth-session-projection","sourceContextName":"auth"}"#
                }
                _ => r#"{"confirm":"rebuild"}"#,
            };
            let told = answered(rule, "application/json; charset=utf-8", word).await;
            let name = format!("{} {}", rule.method, rule.path);
            assert_ne!(told, Err(unhandled()), "{name}");
            assert!(told.is_err(), "{name}");
        }
    }

    #[tokio::test]
    async fn a_rebuild_nobody_confirmed_is_refused_without_the_database() {
        let refused = Ok((400, "confirmation_required".to_owned()));
        for path in [REBUILD, REBUILD_ALL] {
            let mut rules = CONTEXT.mount.rules.iter();
            let rule = rules.find(|rule| rule.path == path).unwrap();
            for (kind, sent) in [
                ("application/json", "{}"),
                ("application/json", "null"),
                ("application/json", r#"["rebuild"]"#),
                ("application/json", r#"{"confirm":true}"#),
                ("application/json", r#"{"confirm":"Rebuild"}"#),
                ("text/plain", r#"{"confirm":"rebuild"}"#),
                ("text/plain", r#"{"confirm":"rebuild-all"}"#),
            ] {
                assert_eq!(answered(rule, kind, sent).await, refused, "{path} {sent}");
            }
            let broken = answered(rule, "application/json", r#"{"confirm":"#).await;
            assert_eq!(broken, Err(Failed("a body is not JSON".into())));
        }
    }

    #[test]
    fn a_limit_is_a_whole_number_or_fifty() {
        for (asked, meant) in [
            (None, 50),
            (Some(""), 50),
            (Some("0"), 50),
            (Some("-3"), 50),
            (Some("2.5"), 50),
            (Some("ten"), 50),
            (Some("Infinity"), 50),
            (Some("1e30"), 50),
            (Some(" 7 "), 7),
            (Some("0x10"), 16),
            (Some("1e2"), 100),
            (Some("900"), 500),
        ] {
            assert_eq!(limit(asked), meant, "{asked:?}");
        }
    }

    #[test]
    fn a_retry_is_for_the_context_its_key_begins_with() {
        for (key, context) in [
            ("catalog.items.more", "catalog"),
            (".items", ""),
            ("items:catalog:v1", "unknown"),
        ] {
            assert_eq!(context_of(key), context, "{key}");
        }
    }

    #[test]
    fn wakes_are_announced_unless_the_setting_says_no() {
        for (value, says) in [
            ("ON", true),
            ("1", true),
            ("false", false),
            ("maybe", false),
        ] {
            assert_eq!(says_yes(value), says, "{value}");
        }
    }
}
