//! The routes themselves: who may call each, and the handler behind it. `api.ts`.

use crate::{
    NAME,
    feed::{self, Page},
    preferences,
};
use chase_sets_api_mounts::{
    Access, Answer, Answering, Answers, Call, Context, Failed, Hosted, Mount, Projection, Refusals,
    Rule, Subscription, Waits,
};
use chase_sets_event_store::Pool;
use http::{Method, StatusCode};
use serde_json::json;
use std::sync::Arc;

const CENTER: &str = "/api/notifications/center";
const UNREAD: &str = "/api/notifications/center/unread-count";
const READ: &str = "/api/notifications/center/{deliveryId}/read";
const READ_ALL: &str = "/api/notifications/center/read-all";
const PREFERENCES: &str = "/api/notifications/preferences";
const PREFERENCE: &str = "/api/notifications/preferences/{key}";

pub(crate) const NO_PAGE: &str = "The limit and the offset must be numbers.";
pub(crate) const NO_SETTING: &str = "Notification preference is not supported.";
pub(crate) const UNSAID: &str = "The request body does not say whether the preference is on.";

const fn own(method: Method, path: &'static str, waits: Waits) -> Rule {
    Rule {
        method,
        path,
        access: Access::Permission("accounts.view"),
        refusals: Refusals {
            signed_out: Some("Authentication required."),
            forbidden: Some("Forbidden."),
        },
        waits,
    }
}

const fn from(source: &'static str, checkpoint: &'static str) -> Subscription {
    Subscription { source, checkpoint }
}

pub static CONTEXT: Context = Context {
    mount: &Mount {
        name: NAME,
        rules: &[
            own(Method::GET, CENTER, Waits::All),
            own(Method::GET, UNREAD, Waits::All),
            own(Method::POST, READ, Waits::None),
            own(Method::POST, READ_ALL, Waits::None),
            own(Method::GET, PREFERENCES, Waits::All),
            own(Method::POST, PREFERENCE, Waits::None),
        ],
        relayed: &[],
        projections: &[
            Projection {
                context: NAME,
                name: "notifications-source-facts-outbox-projection",
                subscriptions: &[
                    from(
                        "pricing",
                        "notifications-source-facts-outbox-projection:pricing:v1",
                    ),
                    from(
                        "ordering",
                        "notifications-source-facts-outbox-projection:ordering:v1",
                    ),
                    from(
                        "fulfillment",
                        "notifications-source-facts-outbox-projection:fulfillment:v2",
                    ),
                    from(
                        "inventory",
                        "notifications-source-facts-outbox-projection:inventory:v1",
                    ),
                    from(
                        "settlement",
                        "notifications-source-facts-outbox-projection:settlement:v1",
                    ),
                    from(
                        "marketplace",
                        "notifications-source-facts-outbox-projection:marketplace:v1",
                    ),
                    from(
                        "customer-feedback",
                        "notifications-source-facts-outbox-projection:customer-feedback:v1",
                    ),
                    from(
                        "platform-operations",
                        "notifications-source-facts-outbox-projection:platform-operations:v1",
                    ),
                ],
            },
            Projection {
                context: NAME,
                name: "notifications-payment-dispute-outbox-projection",
                subscriptions: &[from(
                    "payments",
                    "notifications-payment-dispute-outbox-projection:payments:v1",
                )],
            },
        ],
    },
    // Only for the waits, which look there for the events of a change that become a notification.
    reads: &[
        "pricing",
        "ordering",
        "fulfillment",
        "inventory",
        "settlement",
        "marketplace",
        "customer-feedback",
        "payments",
    ],
    settings: &[],
    answers: |hosted| Arc::new(Routes::new(hosted)),
};

struct Routes {
    notifications: Pool,
}

impl Routes {
    fn new(hosted: &Hosted) -> Self {
        Self {
            notifications: hosted.database(NAME),
        }
    }

    async fn handle(&self, rule: &Rule, call: Call) -> Result<Answer, Failed> {
        let account = call.signed_in()?.account_id.clone();
        match (rule.method.as_str(), rule.path) {
            ("GET", CENTER) => {
                let Some(page) = Page::asked(&call.query) else {
                    return Ok(Answer::error(
                        StatusCode::BAD_REQUEST,
                        "invalid_query",
                        NO_PAGE,
                    ));
                };
                let mut db = self.notifications.session().await?;
                Ok(Answer::ok(feed::read(&mut db, &account, &page).await?))
            }
            ("GET", UNREAD) => {
                let mut db = self.notifications.session().await?;
                let unread = feed::unread(&mut db, &account).await?;
                Ok(Answer::ok(json!({ "unread": unread })))
            }
            ("POST", READ) => {
                self.mark_read(&account, Some(call.params.get("deliveryId")))
                    .await
            }
            ("POST", READ_ALL) => self.mark_read(&account, None).await,
            ("GET", PREFERENCES) => {
                let mut db = self.notifications.session().await?;
                let items = preferences::list(&mut db, &account).await?;
                Ok(Answer::ok(json!({ "items": items })))
            }
            ("POST", PREFERENCE) => self.prefer(&account, call).await,
            _ => Err(unhandled()),
        }
    }

    /// Answers with the feed the write leaves, so its caller need not ask again.
    async fn mark_read(&self, account: &str, delivery: Option<&str>) -> Result<Answer, Failed> {
        let mut db = self.notifications.session().await?;
        feed::mark_read(&mut db, account, delivery).await?;
        let feed = feed::read(&mut db, account, &Page::NEWEST).await?;
        Ok(Answer::ok(json!({ "status": "read", "feed": feed })))
    }

    async fn prefer(&self, account: &str, call: Call) -> Result<Answer, Failed> {
        let refused = |code, message| Ok(Answer::error(StatusCode::BAD_REQUEST, code, message));
        let Some(key) = preferences::key(call.params.get("key")) else {
            return refused("invalid_preference", NO_SETTING);
        };
        let sent = match call.body.read().await {
            Ok(sent) => sent,
            Err(unread) => return Ok(unread),
        };
        let Some(enabled) = preferences::enabled(&sent) else {
            return refused("invalid_request", UNSAID);
        };
        let mut db = self.notifications.session().await?;
        preferences::set(&mut db, account, key, enabled).await?;
        Ok(Answer::ok(
            json!({ "item": { "key": key, "enabled": enabled } }),
        ))
    }
}

fn unhandled() -> Failed {
    Failed("a rule has no handler".into())
}

impl Answers for Routes {
    fn answer(self: Arc<Self>, rule: &'static Rule, call: Call) -> Answering {
        Box::pin(async move { self.handle(rule, call).await })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::{Body, Caller, Commits, Limits, Query, Unread};
    use http::HeaderMap;
    use std::{collections::HashMap, time::Duration};

    /// What a route answers over a database that never does.
    async fn answered(rule: &'static Rule, path: &str, query: &str, body: Body) -> Answered {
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
        let call = Call {
            caller: Some(Caller {
                tenant_id: "tnt_1".into(),
                user_id: "usr_1".into(),
                account_id: "acc_1".into(),
                permissions: vec!["accounts.view"],
            }),
            params: rule.params(path),
            query: Query::parse(Some(query)),
            headers: HeaderMap::new(),
            body,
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

    fn rule(path: &str) -> &'static Rule {
        let mut rules = CONTEXT.mount.rules.iter();
        rules.find(|rule| rule.path == path).unwrap()
    }

    fn body(text: &'static str) -> Body {
        Body::new(async move { Ok(text.into()) })
    }

    #[tokio::test]
    async fn every_rule_has_a_handler_that_asks_the_database() {
        for rule in CONTEXT.mount.rules {
            let path = rule.path.replace("{deliveryId}", "dlv_1");
            let path = path.replace("{key}", "web");
            let told = answered(rule, &path, "", body(r#"{"enabled":true}"#)).await;
            let name = format!("{} {}", rule.method, rule.path);
            assert_ne!(told, Err(unhandled()), "{name}");
            assert!(told.is_err(), "{name}");
        }
    }

    #[test]
    fn every_route_is_for_an_account_and_only_reads_wait() {
        for rule in CONTEXT.mount.rules {
            assert_eq!(rule.access, Access::Permission("accounts.view"));
            let waits = if rule.method == Method::GET {
                Waits::All
            } else {
                Waits::None
            };
            assert_eq!(rule.waits, waits, "{}", rule.path);
        }
    }

    #[tokio::test]
    async fn a_page_no_number_names_is_refused_without_the_database() {
        for query in ["limit=ten", "offset=ten", "offset=1e30"] {
            let told = answered(rule(CENTER), CENTER, query, Body::empty()).await;
            assert_eq!(told, Ok((400, "invalid_query".into())), "{query}");
        }
    }

    #[tokio::test]
    async fn a_setting_there_is_not_is_refused_before_the_body_is_read() {
        let unread = Body::new(async { panic!("the body was read") });
        let path = PREFERENCE.replace("{key}", "sms");
        let told = answered(rule(PREFERENCE), &path, "", unread).await;
        assert_eq!(told, Ok((400, "invalid_preference".into())));
    }

    #[tokio::test]
    async fn a_body_that_is_refused_or_never_arrives_changes_nothing() {
        let path = PREFERENCE.replace("{key}", "web");
        for (sent, status, code) in [
            (body("{}"), 400, "invalid_request"),
            (body(r#"{"enabled":tr"#), 400, "invalid_request"),
            (
                Body::new(async { Err(Unread::Broken) }),
                400,
                "invalid_request",
            ),
            (
                Body::new(async { Err(Unread::TooLarge) }),
                413,
                "payload_too_large",
            ),
        ] {
            let told = answered(rule(PREFERENCE), &path, "", sent).await;
            assert_eq!(told, Ok((status, code.into())));
        }
    }
}
