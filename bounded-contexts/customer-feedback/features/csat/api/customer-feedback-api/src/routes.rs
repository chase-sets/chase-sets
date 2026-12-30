//! The routes themselves: who may call each, and the read or the change behind it. `api.ts` and the route files it
//! mounts.

use crate::{
    NAME, attention,
    cases::{self, Maker},
    dashboard, exports, privacy, retention,
};
use chase_sets_api_mounts::{
    Access, Answer, Answering, Answers, Call, Context, Failed, Hosted, Mount, Projection, Refusals,
    Rule, Subscription, Waits, coerce,
};
use chase_sets_event_store::Pool;
use http::Method;
use std::sync::Arc;

const DASHBOARD: &str = "/api/customer-feedback";
const ATTENTION: &str = "/api/customer-feedback/attention";
const EXPORT: &str = "/api/customer-feedback/export";
const EXPORTED: &str = "/api/customer-feedback/export/{exportId}";
const EXPORT_CASES: &str = "/api/customer-feedback/attention/export";
const FOLLOW_UP: &str = "/api/customer-feedback/cases/{caseId}/follow-up";
const REOPEN: &str = "/api/customer-feedback/cases/{caseId}/reopen";
const RESPONSE: &str = "/api/customer-feedback/privacy/responses/{invitationId}";
const REDACTIONS: &str = "/api/customer-feedback/privacy/responses/{invitationId}/redactions";
const HOLDS: &str = "/api/customer-feedback/privacy/responses/{invitationId}/holds";
const RELEASE: &str =
    "/api/customer-feedback/privacy/responses/{invitationId}/holds/{holdId}/release";
const AUDIT: &str = "/api/customer-feedback/privacy/audit";
const RETENTION: &str = "/api/customer-feedback/privacy/retention/runs";

const OF_CASES: Refusals = Refusals {
    signed_out: Some("Authentication required."),
    forbidden: Some("Forbidden."),
};
const OF_FILES: Refusals = Refusals {
    signed_out: None,
    forbidden: Some("You don't have permission to export customer feedback."),
};

const OF_PRIVACY: Refusals = Refusals {
    signed_out: None,
    forbidden: None,
};

/// No read names what it waits for, so each waits for everything the context projects.
const fn read(path: &'static str, access: Access, refusals: Refusals) -> Rule {
    Rule {
        method: Method::GET,
        path,
        access,
        refusals,
        waits: Waits::All,
    }
}

/// A change looks at the own events of what it changes, so it waits for nothing.
const fn change(path: &'static str, access: Access) -> Rule {
    Rule {
        method: Method::POST,
        path,
        access,
        refusals: OF_CASES,
        waits: Waits::None,
    }
}

const fn private(path: &'static str, permission: &'static str) -> Rule {
    Rule {
        method: Method::POST,
        path,
        access: Access::Permission(permission),
        refusals: OF_PRIVACY,
        waits: Waits::None,
    }
}

const fn projection(name: &'static str, subscriptions: &'static [Subscription]) -> Projection {
    Projection {
        context: NAME,
        name,
        subscriptions,
    }
}

const fn from(source: &'static str, checkpoint: &'static str) -> Subscription {
    Subscription { source, checkpoint }
}

pub static CONTEXT: Context = Context {
    mount: &Mount {
        name: NAME,
        rules: &[
            read(
                DASHBOARD,
                Access::Permission("platform-feedback.view"),
                Refusals {
                    signed_out: None,
                    forbidden: Some("You don't have access to CSAT operations."),
                },
            ),
            read(
                ATTENTION,
                Access::AnyOf(&[
                    "support.platform.view",
                    "support.platform.manage",
                    "support.notify",
                    "customer-feedback.privacy.export-sensitive-feedback",
                ]),
                OF_CASES,
            ),
            read(EXPORT, Access::Permission(exports::PERMISSION), OF_FILES),
            read(EXPORTED, Access::Permission(exports::PERMISSION), OF_FILES),
            read(
                EXPORT_CASES,
                Access::Permission(exports::PERMISSION),
                OF_CASES,
            ),
            change(
                FOLLOW_UP,
                Access::AnyOf(&["support.notify", "support.platform.manage"]),
            ),
            change(REOPEN, Access::Permission("support.platform.manage")),
            read(RESPONSE, Access::Permission(privacy::VIEW), OF_PRIVACY),
            private(REDACTIONS, privacy::REDACT),
            private(HOLDS, privacy::HOLD),
            private(RELEASE, privacy::HOLD),
            read(AUDIT, Access::Permission(privacy::AUDIT), OF_PRIVACY),
            private(RETENTION, privacy::REDACT),
        ],
        relayed: &[],
        // In the order the TypeScript API runs them, which is how it names those that are behind.
        projections: &[
            projection(
                "customer-feedback-csat-invitation-projection",
                &[from(
                    NAME,
                    "customer-feedback-csat-invitation-projection:customer-feedback:v1",
                )],
            ),
            projection(
                "customer-feedback-csat-analytics-projection",
                &[from(
                    NAME,
                    "customer-feedback-csat-analytics-projection:customer-feedback:v1",
                )],
            ),
            projection(
                "customer-feedback-feedback-case-projection",
                &[from(
                    NAME,
                    "customer-feedback-feedback-case-projection:customer-feedback:v1",
                )],
            ),
            projection(
                "customer-feedback-case-attention-projection",
                &[from(
                    NAME,
                    "customer-feedback-case-attention-projection:customer-feedback:v1",
                )],
            ),
            projection(
                "platform-policy-document-projection",
                &[from(
                    NAME,
                    "platform-policy-document-projection:customer-feedback:v1",
                )],
            ),
            projection(
                "customer-feedback-feedback-case-opening",
                &[from(
                    NAME,
                    "customer-feedback-feedback-case-opening:customer-feedback:v1",
                )],
            ),
            projection(
                "customer-feedback-notification-delivery-recording",
                &[from(
                    "notifications",
                    "customer-feedback-notification-delivery-recording:notifications:v1",
                )],
            ),
        ],
    },
    reads: &[],
    settings: &[],
    answers: |hosted| Arc::new(Routes::new(hosted)),
};

struct Routes {
    db: Pool,
}

impl Routes {
    fn new(hosted: &Hosted) -> Self {
        Self {
            db: hosted.database(NAME),
        }
    }
}

impl Answers for Routes {
    fn answer(self: Arc<Self>, rule: &'static Rule, call: Call) -> Answering {
        Box::pin(async move { self.handle(rule, call).await })
    }
}

impl Routes {
    async fn handle(&self, rule: &Rule, call: Call) -> Result<Answer, Failed> {
        let (db, query) = (&self.db, &call.query);
        match rule.path {
            DASHBOARD => dashboard::read(db, query).await,
            ATTENTION => attention::read(db, query).await,
            EXPORT => exports::invitations(db, query, &call.signed_in()?.user_id).await,
            EXPORTED => {
                let actor = &call.signed_in()?.user_id;
                exports::file(db, call.params.get("exportId"), actor).await
            }
            EXPORT_CASES => exports::cases(db, query, &call.signed_in()?.user_id).await,
            FOLLOW_UP => self.follow_up(call).await,
            REOPEN => {
                let maker = Maker::new(call.signed_in()?, call.trace.clone(), call.commits.clone());
                cases::reopen(db, call.params.get("caseId"), &maker).await
            }
            RESPONSE => {
                let actor = &call.signed_in()?.user_id;
                privacy::response(db, call.params.get("invitationId"), actor).await
            }
            AUDIT => privacy::audit(db, query).await,
            _ => self.decide(rule, call).await,
        }
    }

    /// What staff decide about what a customer wrote. Its events name no trace, as in the TypeScript.
    async fn decide(&self, rule: &Rule, call: Call) -> Result<Answer, Failed> {
        let maker = Maker::new(call.signed_in()?, None, call.commits.clone());
        let (db, body) = (&self.db, call.body);
        let of = call.params.get("invitationId");
        match rule.path {
            REDACTIONS => privacy::redact(db, of, body, &maker).await,
            HOLDS => privacy::hold(db, of, body, &maker).await,
            RELEASE => {
                let hold = call.params.get("holdId");
                privacy::release(db, of, hold, body, &maker).await
            }
            RETENTION => retention::run(db, body, &maker).await,
            _ => Err(unhandled()),
        }
    }

    async fn follow_up(&self, call: Call) -> Result<Answer, Failed> {
        let caller = call.signed_in()?.clone();
        let body = match call.body.read().await {
            Ok(body) => body,
            Err(refused) => return Ok(refused),
        };
        // One that is not JSON fails, as in the TypeScript.
        let body = coerce::parse(&body).ok_or_else(|| Failed("a body that is not JSON".into()))?;
        let maker = Maker::new(&caller, call.trace, call.commits);
        cases::follow_up(&self.db, call.params.get("caseId"), &body, &maker).await
    }
}

fn unhandled() -> Failed {
    Failed("a rule has no handler".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::{Body, Caller, Commits, Limits, Query};
    use http::{HeaderMap, StatusCode};
    use std::{collections::HashMap, time::Duration};

    /// What a route answers over a database that never does.
    async fn answered(rule: &'static Rule, query: &str) -> Result<Answer, Failed> {
        asked(rule, "fbcase_1", query, GOOD).await
    }

    /// What every change can read.
    const GOOD: &str =
        r#"{"scope":"all-sensitive","reason":"asked-for","idempotencyKey":"k","mode":"preview"}"#;

    async fn asked(
        rule: &'static Rule,
        case: &str,
        query: &str,
        body: &'static str,
    ) -> Result<Answer, Failed> {
        let limits = chase_sets_event_store::Limits {
            connections: 1,
            idle: Duration::ZERO,
            wait: Duration::from_millis(50),
            idle_transaction: None,
        };
        let pool = Pool::new("postgresql://nowhere.invalid/none", limits);
        let hosted = Hosted::new(
            HashMap::from([(NAME, pool.clone())]),
            HashMap::new(),
            Arc::new(Limits::new(pool)),
        );
        let caller = Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions: Vec::new(),
        };
        let call = Call {
            caller: Some(caller),
            params: rule.params(&rule.path.replace("{caseId}", case)),
            query: Query::parse(Some(query)),
            headers: HeaderMap::new(),
            body: Body::new(async move { Ok(body.into()) }),
            trace: None,
            commits: Commits::default(),
        };
        (CONTEXT.answers)(&hosted).answer(rule, call).await
    }

    #[tokio::test]
    async fn every_rule_has_a_handler_that_asks_the_database() {
        for rule in CONTEXT.mount.rules {
            let told = answered(rule, "reason=quality-review").await;
            assert!(told.is_err(), "{}", rule.path);
            assert_ne!(told, Err(unhandled()), "{}", rule.path);
        }
    }

    #[tokio::test]
    async fn what_cannot_be_read_is_refused_without_the_database() {
        for rule in CONTEXT.mount.rules {
            if rule.path.contains("/privacy/") {
                continue;
            }
            if rule.method == Method::POST {
                let refused = asked(rule, "ord_1", "", "null").await.unwrap();
                assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{}", rule.path);
                assert_eq!(refused.body["error"]["details"][0]["field"], "caseId");
                continue;
            }
            if rule.path == EXPORTED {
                continue;
            }
            let refused = answered(rule, "limit=ten").await.unwrap();
            assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{}", rule.path);
            let code = match rule.path {
                EXPORT | EXPORT_CASES => "export_reason_code_required",
                _ => "invalid_query",
            };
            assert_eq!(refused.body["error"]["code"], code, "{}", rule.path);
        }
        let mut rules = CONTEXT.mount.rules.iter();
        let rule = rules.find(|rule| rule.path == FOLLOW_UP).unwrap();
        for (body, told) in [
            ("{", "a body that is not JSON"),
            ("", "a body that is not JSON"),
            ("null", "a body that has no fields"),
        ] {
            let failed = asked(rule, "fbcase_1", "", body).await;
            assert_eq!(failed, Err(Failed(told.into())), "{body}");
        }
    }

    #[tokio::test]
    async fn a_body_is_refused_for_its_first_fault_without_the_database() {
        let rule = |path| {
            let mut rules = CONTEXT.mount.rules.iter();
            rules.find(|rule| rule.path == path).unwrap()
        };
        let odd = "invalid_request";
        let (scope, needed, key) = (
            "invalid_redaction_scope",
            "redaction_reason_and_idempotency_required",
            "invalid_idempotency_key",
        );
        let (held, released) = (
            "hold_reason_code_required",
            "hold_release_reason_code_required",
        );
        let (mode, batch, run) = (
            "retention_mode_required",
            "invalid_batch_limit",
            "invalid_run_id",
        );
        for (path, body, code) in [
            (REDACTIONS, "", odd),
            (REDACTIONS, "[]", odd),
            (REDACTIONS, "null", odd),
            (REDACTIONS, "{}", scope),
            (REDACTIONS, r#"{"scope":"everything"}"#, scope),
            (REDACTIONS, r#"{"scope":["all-sensitive"]}"#, scope),
            (REDACTIONS, r#"{"scope":"all-sensitive"}"#, needed),
            (
                REDACTIONS,
                r#"{"scope":"all-sensitive","reason":"asked-for","idempotencyKey":"  "}"#,
                needed,
            ),
            (
                REDACTIONS,
                r#"{"scope":"all-sensitive","reason":"asked-for","idempotencyKey":7}"#,
                needed,
            ),
            (
                REDACTIONS,
                r#"{"scope":"all-sensitive","reason":"asked-for","idempotencyKey":"a\nb"}"#,
                key,
            ),
            (HOLDS, "{}", held),
            (HOLDS, r#"{"reason":"a reason"}"#, held),
            (
                HOLDS,
                r#"{"reason":"asked-for","holdId":7}"#,
                "invalid_hold_id",
            ),
            (
                HOLDS,
                r#"{"reason":"asked-for","holdId":"a b"}"#,
                "invalid_hold_id",
            ),
            (RELEASE, "{}", released),
            (RETENTION, "7", odd),
            (RETENTION, r#"{"batchLimit":0,"runId":""}"#, mode),
            (
                RETENTION,
                r#"{"mode":"preview","batchLimit":0,"runId":""}"#,
                batch,
            ),
            (RETENTION, r#"{"mode":"execute","runId":""}"#, run),
        ] {
            let refused = asked(rule(path), "", "", body).await.unwrap();
            assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{path} {body}");
            assert_eq!(refused.body["error"]["code"], code, "{path} {body}");
        }
        for limit in ["", "0", "ten", "-1", "1.5", "1234567890"] {
            let query = format!("limit={limit}");
            let refused = answered(rule(AUDIT), &query).await.unwrap();
            assert_eq!(refused.body["error"]["code"], "invalid_limit", "{limit}");
        }
    }
}
