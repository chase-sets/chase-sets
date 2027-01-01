//! The routes themselves: who may call each, what a read waits for, and the handler behind it.
//! `api.ts`, `route.ts`, `query-route.ts`, `recovery-route.ts` and the valuation's `route.ts`.

use crate::{
    NAME, Stop,
    analytics::{self, Analytics},
    discovery::{self, Claim, Discovery, Kept, Wanted},
    intents::Guest,
    reads,
    recovery::{self, Recovery},
    valuation,
};
use chase_sets_api_mounts::{
    Access, Answer, Answering, Answers, Body, Call, Context, Failed, Hosted, Limit, Limiter,
    Limits, Mount, Projection, Refusals, Rule, Subscription, Waits, coerce,
};
use chase_sets_event_store::{self as store, now, room::changes_only_databases};
use chase_sets_projection_runner::js;
use http::{Method, StatusCode};
use serde_json::{Value, json};
use std::sync::Arc;

const GUEST: &str = "/api/collections/guest/saved-list-intents";
const LISTS: &str = "/api/collections/saved-lists";
const LIST: &str = "/api/collections/saved-lists/{listId}";
const VALUATION: &str = "/api/collections/saved-lists/{listId}/valuation";
const RECENT: &str = "/api/collections/account/lists/recent";
const ADDITIONS: &str = "/api/collections/account/list-additions";
const INTENT: &str = "/api/collections/account/saved-list-intents/{id}";
const CLAIM: &str = "/api/collections/account/saved-list-intents/{id}/claim";
const OPERATIONS: &str = "/api/collections/account/list-operations";
const OPERATION: &str = "/api/collections/account/list-operations/{id}";
const CONFIRM: &str = "/api/collections/account/list-operations/{id}/confirm";
const BEGIN_SEND: &str = "/api/collections/account/list-operations/{id}/begin-send";
const APPLY: &str = "/api/collections/account/list-operations/{id}/apply";
const RESERVE: &str = "/api/collections/account/list-operations/anonymous";

/// The id a guest's browser keeps.
const GUEST_ID: &str = "x-collections-anonymous-saved-list-id";

const NOT_MANAGED: Option<&str> = Some("This account cannot manage Saved Lists.");
const NOT_VALUED: Option<&str> = Some("This account cannot view Saved List estimates.");

const CATALOG_PRODUCTS: &str = "collections-catalog-product-projection";
const PICKER: &str = "collections-saved-list-picker-projection";
const SAVED_LISTS: &str = "collections-saved-list-projection";
const SHARED_PAGES: &str = "collections.saved-list-shared-page-projection";
const VALUATIONS: &str = "collections-saved-list-valuation-projection";
const LISTS_AND_PRODUCTS: Waits = Waits::On(&[SAVED_LISTS, CATALOG_PRODUCTS]);

const fn for_account(
    method: Method,
    path: &'static str,
    forbidden: Option<&'static str>,
    waits: Waits,
) -> Rule {
    Rule {
        method,
        path,
        access: Access::Permission("accounts.view"),
        refusals: Refusals {
            signed_out: None,
            forbidden,
        },
        waits,
    }
}

pub static CONTEXT: Context = Context {
    mount: &Mount {
        name: NAME,
        rules: &[
            Rule {
                method: Method::POST,
                path: GUEST,
                access: Access::Open,
                refusals: Refusals {
                    signed_out: None,
                    forbidden: None,
                },
                waits: Waits::None,
            },
            for_account(Method::GET, LISTS, NOT_MANAGED, LISTS_AND_PRODUCTS),
            for_account(Method::GET, LIST, NOT_MANAGED, LISTS_AND_PRODUCTS),
            for_account(Method::GET, VALUATION, NOT_VALUED, Waits::All),
            for_account(Method::GET, RECENT, NOT_MANAGED, Waits::All),
            for_account(Method::POST, ADDITIONS, NOT_MANAGED, Waits::None),
            for_account(Method::GET, INTENT, NOT_MANAGED, Waits::All),
            for_account(Method::POST, CLAIM, NOT_MANAGED, Waits::None),
            for_account(Method::GET, OPERATIONS, None, Waits::All),
            for_account(Method::POST, OPERATIONS, None, Waits::None),
            for_account(Method::GET, OPERATION, None, Waits::All),
            for_account(Method::POST, CONFIRM, None, Waits::None),
            for_account(Method::POST, BEGIN_SEND, None, Waits::None),
            for_account(Method::POST, APPLY, None, Waits::None),
            for_account(Method::POST, RESERVE, None, Waits::None),
        ],
        relayed: &[],
        projections: &[
            // The context's own handler set comes before its subscriptions.
            Projection {
                context: NAME,
                name: SHARED_PAGES,
                subscriptions: &[Subscription {
                    source: NAME,
                    checkpoint: "collections.saved-list-shared-page-projection:collections:v1",
                }],
            },
            Projection {
                context: NAME,
                name: CATALOG_PRODUCTS,
                subscriptions: &[Subscription {
                    source: "catalog",
                    checkpoint: "collections-catalog-product-projection:catalog:v1",
                }],
            },
            Projection {
                context: NAME,
                name: PICKER,
                subscriptions: &[Subscription {
                    source: NAME,
                    checkpoint: "collections-saved-list-picker-projection:collections:v1",
                }],
            },
            Projection {
                context: NAME,
                name: SAVED_LISTS,
                subscriptions: &[Subscription {
                    source: NAME,
                    checkpoint: "collections-saved-list-projection:collections:v1",
                }],
            },
            Projection {
                context: NAME,
                name: VALUATIONS,
                subscriptions: &[
                    Subscription {
                        source: NAME,
                        checkpoint: "collections-saved-list-valuation-projection:collections:v1",
                    },
                    Subscription {
                        source: "pricing",
                        checkpoint: "collections-saved-list-valuation-projection:pricing:v1",
                    },
                ],
            },
        ],
    },
    // Pricing's only for the waits, which look there for the events of a change that a valuation handles.
    reads: &["catalog", "pricing"],
    settings: &[],
    answers: |hosted| Arc::new(Routes::new(hosted)),
};

struct Routes {
    discovery: Discovery,
    recovery: Recovery,
    analytics: Analytics,
    limits: Arc<Limits>,
    captures_by_address: Limiter,
    captures: Limiter,
}

impl From<Stop<discovery::Refusal>> for Stop<Answer> {
    fn from(stop: Stop<discovery::Refusal>) -> Self {
        stop.map(discovery::Refusal::answer)
    }
}

impl From<Stop<recovery::Refusal>> for Stop<Answer> {
    fn from(stop: Stop<recovery::Refusal>) -> Self {
        stop.map(recovery::Refusal::answer)
    }
}

/// What a body that asks for nothing these routes do is answered.
fn invalid() -> Stop<Answer> {
    Stop::Refused(discovery::Refusal::Request.answer())
}

/// The guest a request names, which the routes about guests' additions ask for before anything
/// else.
fn guest(call: &Call) -> Result<Guest, Stop<Answer>> {
    Guest::named(call.header(GUEST_ID)).ok_or_else(|| {
        Stop::Refused(Answer::error(
            StatusCode::BAD_REQUEST,
            "anonymous_saved_list_required",
            "This Saved List addition is no longer available. Save the Product again.",
        ))
    })
}

/// The address a request says it comes from: `publicClientRequestKey`. A guest's id is the
/// browser's own to choose, so guests are counted by this.
fn address(call: &Call) -> String {
    let named = |name| {
        let header = call.header(name)?;
        let first = header.split(',').next().unwrap_or_default();
        let whole = if name == "x-forwarded-for" {
            first
        } else {
            &header
        };
        let address = js::trim(whole);
        (!address.is_empty()).then(|| address.to_owned())
    };
    let mut names = ["x-forwarded-for", "cf-connecting-ip", "x-real-ip"].into_iter();
    names.find_map(named).unwrap_or_else(|| "local".into())
}

/// A body, or an empty object for one that is not JSON.
async fn sent(body: Body) -> Result<Value, Stop<Answer>> {
    let bytes = body.read().await.map_err(Stop::Refused)?;
    Ok(coerce::parse(&bytes).unwrap_or_else(|| json!({})))
}

/// A body of the recovery operations, which refuse one that is no object before anyone is asked.
async fn exact(body: Body) -> Result<Value, Stop<Answer>> {
    let bytes = body.read().await.map_err(Stop::Refused)?;
    coerce::parse(&bytes)
        .filter(Value::is_object)
        .ok_or_else(|| Stop::Refused(recovery::Refusal::Invalid.answer()))
}

impl Routes {
    fn new(hosted: &Hosted) -> Self {
        let (collections, catalog) = (hosted.database(NAME), hosted.database("catalog"));
        let per_ten_minutes = |surface, max| {
            let limit = Limit {
                max,
                window_ms: 10 * 60 * 1_000,
                disabled: false,
            };
            Limiter::new(surface, limit)
        };
        Self {
            discovery: Discovery {
                collections: collections.clone(),
                catalog: catalog.clone(),
            },
            recovery: Recovery {
                collections,
                catalog,
            },
            analytics: Analytics::for_service(),
            limits: hosted.limits.clone(),
            captures_by_address: per_ten_minutes("collections.saved-list.anonymous-capture", 30),
            captures: per_ten_minutes("collections.saved-list.anonymous-capture-surface", 3_000),
        }
    }

    async fn handle(&self, rule: &Rule, call: Call) -> Result<Answer, Stop<Answer>> {
        if rule.access == Access::Open {
            return self.keep(call).await;
        }
        let caller = call.signed_in()?;
        let context = store::Context {
            tenant_id: caller.tenant_id.clone(),
            performed_by_user_id: caller.user_id.clone(),
            for_account_id: caller.account_id.clone(),
            trace: call.trace.clone(),
        };
        let account = context.for_account_id.as_str();
        let (list, id) = (call.params.get("listId"), call.params.get("id"));
        let lists = &self.discovery.collections;
        let (discovery, recovery) = (&self.discovery, &self.recovery);
        match (rule.method.as_str(), rule.path) {
            ("GET", LISTS) => {
                Ok(reads::page(&mut lists.session().await?, account, &call.query).await?)
            }
            ("GET", LIST) => {
                Ok(reads::detail(&mut lists.session().await?, list, account, &call.query).await?)
            }
            ("GET", VALUATION) => self.value(list, account).await,
            ("GET", RECENT) => {
                let items = reads::recent(&mut lists.session().await?, account).await?;
                Ok(Answer::ok(json!({ "items": items, "count": items.len() })))
            }
            ("POST", ADDITIONS) => {
                let body = sent(call.body).await?;
                let wanted = Wanted::given(&body).ok_or_else(invalid)?;
                changes_only_databases();
                let (added, signals) = discovery.add(wanted, &context, &call.commits).await?;
                for signal in signals {
                    self.analytics.record(signal);
                }
                Ok(Answer::ok(added))
            }
            ("GET", INTENT) => {
                let guest = guest(&call)?;
                Ok(Answer::ok(discovery.prepare(&guest, id, account).await?))
            }
            ("POST", CLAIM) => {
                let guest = guest(&call)?;
                let body = sent(call.body).await?;
                let claim = Claim::given(&body).ok_or_else(invalid)?;
                let claimed = discovery.claim(&guest, id, claim, &context, &call.commits);
                Ok(Answer::ok(claimed.await?))
            }
            ("GET", OPERATIONS) => {
                let cursor = call.query.get("cursor");
                Ok(Answer::ok(recovery.list(cursor, account).await?))
            }
            ("POST", OPERATIONS) => {
                let prepared = recovery.prepare(&exact(call.body).await?, account).await?;
                Ok(Answer::new(StatusCode::CREATED, prepared))
            }
            ("GET", OPERATION) => Ok(Answer::ok(recovery.get(id, account).await?)),
            ("POST", CONFIRM) => {
                let body = exact(call.body).await?;
                Ok(Answer::ok(recovery.confirm(id, &body, account).await?))
            }
            ("POST", BEGIN_SEND) => {
                let body = exact(call.body).await?;
                Ok(Answer::ok(recovery.begin_send(id, &body, account).await?))
            }
            ("POST", APPLY) => {
                let body = exact(call.body).await?;
                let applied = recovery.apply(id, &body, &context, &call.commits).await?;
                Ok(Answer::ok(applied))
            }
            ("POST", RESERVE) => {
                let guest = Guest::named(call.header(GUEST_ID));
                let body = exact(call.body).await?;
                let reserved = recovery.reserve(guest.as_ref(), &body, account).await?;
                Ok(Answer::new(StatusCode::CREATED, reserved))
            }
            _ => Err(unhandled().into()),
        }
    }

    async fn keep(&self, call: Call) -> Result<Answer, Stop<Answer>> {
        let guest = guest(&call)?;
        let mut wait = self
            .captures_by_address
            .limited(&self.limits, &address(&call))
            .await;
        if wait.is_none() {
            wait = self.captures.limited(&self.limits, "all").await;
        }
        if let Some(seconds) = wait {
            let refused = Answer::error(
                StatusCode::TOO_MANY_REQUESTS,
                "rate_limited",
                "Too many Saved List requests were made. Wait a moment and try again.",
            );
            return Err(Stop::Refused(refused.retry_after(seconds)));
        }
        let body = sent(call.body).await?;
        let kept = Kept::given(&body).ok_or_else(invalid)?;
        let kept = self.discovery.keep(&guest, &kept).await?;
        Ok(Answer::new(StatusCode::CREATED, kept))
    }

    async fn value(&self, list: &str, account: &str) -> Result<Answer, Stop<Answer>> {
        if !list.starts_with("svl_") {
            return Ok(Answer::error(
                StatusCode::BAD_REQUEST,
                "invalid_saved_list_id",
                "Saved List ID is invalid.",
            ));
        }
        let mut db = self.discovery.collections.session().await?;
        let Some((valued, coverage)) = valuation::of(&mut db, list, account, &now()).await? else {
            return Ok(Answer::error(
                StatusCode::NOT_FOUND,
                "saved_list_not_found",
                "Saved List estimate not found.",
            ));
        };
        self.analytics.record(analytics::of_valuation(&coverage));
        Ok(Answer::ok(valued))
    }
}

fn unhandled() -> Failed {
    Failed("a rule has no handler".into())
}

impl Answers for Routes {
    fn answer(self: Arc<Self>, rule: &'static Rule, call: Call) -> Answering {
        Box::pin(async move {
            match self.handle(rule, call).await {
                Ok(answer) | Err(Stop::Refused(answer)) => Ok(answer),
                Err(Stop::Failed(failed)) => Err(failed),
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::{Caller, Commits, Query};
    use chase_sets_event_store::Pool;
    use http::{HeaderMap, HeaderValue};
    use std::{collections::HashMap, time::Duration};
    use tokio::task::JoinSet;

    /// The routes over databases that never answer.
    fn routes() -> Arc<dyn Answers> {
        let limits = store::Limits {
            connections: 1,
            idle: Duration::ZERO,
            wait: Duration::from_millis(50),
            idle_transaction: None,
        };
        let pool = Pool::new("postgresql://nowhere.invalid/none", limits);
        let databases = HashMap::from([(NAME, pool.clone()), ("catalog", pool.clone())]);
        let limits = Arc::new(Limits::new(pool));
        (CONTEXT.answers)(&Hosted::new(databases, HashMap::new(), limits))
    }

    fn call(rule: &Rule, headers: HeaderMap, body: &'static str) -> Call {
        Call {
            caller: (rule.access != Access::Open).then(|| Caller {
                tenant_id: "tnt_1".into(),
                user_id: "usr_1".into(),
                account_id: "acc_1".into(),
                permissions: vec!["accounts.view"],
            }),
            params: rule.params(&rule.path.replace(['{', '}'], "")),
            query: Query::default(),
            headers,
            body: Body::new(async { Ok(body.into()) }),
            trace: None,
            commits: Commits::default(),
        }
    }

    #[tokio::test]
    async fn every_rule_has_a_handler() {
        let routes = routes();
        for rule in CONTEXT.mount.rules {
            let answered = routes
                .clone()
                .answer(rule, call(rule, HeaderMap::new(), "{}"))
                .await;
            assert_ne!(answered, Err(unhandled()), "{} {}", rule.method, rule.path);
        }
    }

    #[test]
    fn only_the_guest_s_route_is_open_and_only_reads_wait() {
        for rule in CONTEXT.mount.rules {
            let access = if rule.path == GUEST {
                Access::Open
            } else {
                Access::Permission("accounts.view")
            };
            assert_eq!(rule.access, access, "{}", rule.path);
            let is_read = rule.method == Method::GET;
            assert_eq!(rule.waits != Waits::None, is_read, "{}", rule.path);
        }
    }

    fn sent_with(headers: &[(&'static str, &str)]) -> HeaderMap {
        let headers = headers
            .iter()
            .map(|&(name, value)| (name.parse().unwrap(), HeaderValue::from_str(value).unwrap()));
        headers.collect()
    }

    /// Asks to keep something that is no JSON.
    async fn code(routes: &Arc<dyn Answers>, headers: &[(&'static str, &str)]) -> (u16, Value) {
        let rule = &CONTEXT.mount.rules[0];
        let call = call(rule, sent_with(headers), "{");
        let answer = routes.clone().answer(rule, call).await.unwrap();
        (answer.status.as_u16(), answer.body["error"]["code"].clone())
    }

    /// The 31st request from an address is turned away before its body is read, whichever guest it
    /// names. A request that names none is not counted.
    #[tokio::test]
    async fn a_guest_is_named_and_their_address_counted_before_a_body_is_read() {
        let routes = routes();
        let (here, there) = (
            ("x-forwarded-for", "192.0.2.1, 10.0.0.1"),
            ("x-forwarded-for", "192.0.2.2, 10.0.0.1"),
        );
        let nameless = (400, json!("anonymous_saved_list_required"));
        for _ in 0..31 {
            assert_eq!(code(&routes, &[here]).await, nameless);
        }
        assert_eq!(code(&routes, &[here, (GUEST_ID, "usr_1")]).await, nameless);
        let (read, over) = (
            (400, json!("invalid-request")),
            (429, json!("rate_limited")),
        );
        for n in 0..30 {
            let guest = format!("anon_{n}");
            assert_eq!(code(&routes, &[here, (GUEST_ID, &guest)]).await, read);
        }
        assert_eq!(code(&routes, &[here, (GUEST_ID, "anon_0")]).await, over);
        assert_eq!(code(&routes, &[here, (GUEST_ID, "anon_new")]).await, over);
        assert_eq!(code(&routes, &[here]).await, nameless);
        assert_eq!(code(&routes, &[there, (GUEST_ID, "anon_0")]).await, read);
    }

    /// 3,000 are read from all addresses together. What an address asks beyond its own limit does
    /// not use them up.
    #[tokio::test]
    async fn an_address_over_its_limit_leaves_the_rest_to_the_others() {
        let routes = routes();
        let refused = async |addresses: Vec<String>| {
            let mut asked = JoinSet::new();
            for address in addresses {
                let routes = routes.clone();
                asked.spawn(async move {
                    let headers = [("x-forwarded-for", &*address), (GUEST_ID, "anon_1")];
                    code(&routes, &headers).await.0
                });
            }
            let answered = asked.join_all().await;
            answered.into_iter().filter(|status| *status == 429).count()
        };
        assert_eq!(refused(vec!["192.0.2.1".into(); 130]).await, 100);
        let others = (0..2_970).map(|n| format!("2001:db8::{n:x}"));
        assert_eq!(refused(others.collect()).await, 0);
        assert_eq!(refused(vec!["192.0.2.2".into()]).await, 1);
    }

    #[test]
    fn an_address_is_the_first_one_named() {
        for (headers, expected) in [
            (&[][..], "local"),
            (&[("x-forwarded-for", " 192.0.2.1 , 10.0.0.1")], "192.0.2.1"),
            (
                &[
                    ("x-forwarded-for", " , 10.0.0.1"),
                    ("x-real-ip", "192.0.2.4"),
                ],
                "192.0.2.4",
            ),
            (
                &[
                    ("x-real-ip", "192.0.2.4"),
                    ("cf-connecting-ip", " 192.0.2.3 "),
                ],
                "192.0.2.3",
            ),
            (&[("cf-connecting-ip", "a,b")], "a,b"),
            (&[("x-real-ip", " ")], "local"),
        ] {
            let call = call(&CONTEXT.mount.rules[0], sent_with(headers), "");
            assert_eq!(address(&call), expected);
        }
    }

    #[tokio::test]
    async fn a_recovery_operation_refuses_a_body_that_is_no_object() {
        let routes = routes();
        let told = async |path: &str, body: &'static str| {
            let of_path = |rule: &&Rule| rule.path == path && rule.method == Method::POST;
            let rule = CONTEXT.mount.rules.iter().find(of_path).unwrap();
            let call = call(rule, HeaderMap::new(), body);
            let answer = routes.clone().answer(rule, call).await;
            answer.map(|answer| (answer.status.as_u16(), answer.body.to_string()))
        };
        let refused = r#"{"error":{"code":"saved-list-recovery-invalid-request"}}"#;
        for path in [OPERATIONS, CONFIRM, BEGIN_SEND, APPLY, RESERVE] {
            for body in ["", "{", "null", "[]", "[{}]", "1", "\"{}\""] {
                assert_eq!(
                    told(path, body).await,
                    Ok((400, refused.into())),
                    "{path} {body}"
                );
            }
            assert!(told(path, "{}").await.is_err(), "{path} asks its database");
        }
    }
}
