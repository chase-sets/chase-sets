//! What a handler asks another context for while it answers a request of its own. The TypeScript asks that
//! context's route over HTTP with the caller's own credentials. Here the route runs in this process, and nobody
//! reads those credentials again: who asks is who the host has resolved already.

use crate::{
    Acting, Answer, Answers, Body, Call, Caller, Commits, Context, Failed, Hosted, Instead,
    Patience, Query, Rule, Unfresh, coerce, wait,
};
use chase_sets_event_store::{Trace, room};
use http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, header};
use serde_json::Value;
use std::sync::Arc;

/// `createForwardedAuthHeaders`: what of a request goes with what is asked for it. Whatever else its sender
/// says, such as the key of an attempt, is said to one route alone.
const FORWARDED: [HeaderName; 8] = [
    header::COOKIE,
    header::AUTHORIZATION,
    header::HOST,
    HeaderName::from_static("x-forwarded-for"),
    HeaderName::from_static("cf-connecting-ip"),
    HeaderName::from_static("x-real-ip"),
    HeaderName::from_static("x-forwarded-proto"),
    HeaderName::from_static("x-forwarded-host"),
];

/// Whoever a request is answered for, as they ask another route.
#[derive(Clone, Debug)]
pub struct Asker {
    caller: Caller,
    acting: Option<Acting>,
    headers: HeaderMap,
    trace: Option<Trace>,
}

impl Asker {
    pub fn of(call: &Call, acting: Option<&Acting>) -> Result<Self, Failed> {
        let mut headers = HeaderMap::new();
        for name in FORWARDED {
            for value in call.headers.get_all(&name) {
                headers.append(&name, value.clone());
            }
        }
        Ok(Self {
            caller: call.signed_in()?.clone(),
            acting: acting.cloned(),
            headers,
            trace: call.trace.clone(),
        })
    }
}

/// What a route is asked, besides who asks.
#[derive(Clone, Copy, Debug, Default)]
pub struct Question<'a> {
    /// For each `{name}` of its path, as it is, and in that order.
    pub path: &'a [&'a str],
    pub query: &'a [(&'a str, &'a str)],
    pub headers: &'a [(&'static str, &'a str)],
    pub body: Option<&'a Value>,
}

/// What a route answered.
#[derive(Debug)]
pub struct Told {
    pub status: StatusCode,
    /// Null for a success that says nothing.
    pub body: Value,
    /// What it stored, which its caller would read in the headers of the answer.
    pub commits: Commits,
}

/// One route of another context.
pub struct AskedRoute {
    context: &'static Context,
    rule: &'static Rule,
    answers: Arc<dyn Answers>,
    /// For what the route waits for.
    hosted: Hosted,
}

impl AskedRoute {
    /// The route with this path, as the context's rules have it.
    ///
    /// # Panics
    /// When the context has no such route, or when the host lacks a database that it reads, as
    /// [`Hosted::database`] says. So a context that asks another names what that one reads as its own.
    pub fn new(hosted: &Hosted, context: &'static Context, method: &Method, path: &str) -> Self {
        let mut rules = context.mount.rules.iter();
        let rule = rules.find(|rule| rule.method == *method && rule.path == path);
        let name = context.mount.name;
        Self {
            context,
            rule: rule.unwrap_or_else(|| panic!("{name:?} has no route {method} {path}")),
            answers: hosted.answers(context),
            hosted: hosted.for_waiting(),
        }
    }

    /// What the route answers, a refusal too. It fails where the host would answer 500, and nobody knows then
    /// what became of a change.
    pub async fn ask(&self, asker: &Asker, question: Question<'_>) -> Result<Told, Failed> {
        let commits = Commits::default();
        let told = |answer: Answer| told(answer, commits.clone());
        if let Some(refused) = self.rule.refuse(Some(&asker.caller)) {
            return told(refused);
        }
        let mut headers = asker.headers.clone();
        // The TypeScript's own client says what it is, so a route that notes whether it was told of one was.
        headers.insert(header::USER_AGENT, HeaderValue::from_static("chase-sets"));
        for (name, value) in question.headers {
            let value = HeaderValue::from_str(value);
            let value = value.map_err(|_| Failed("a header's text cannot be sent".into()))?;
            headers.insert(*name, value);
        }
        let (mount, patience) = (self.context.mount, self.hosted.patience);
        let waited = wait(mount, self.rule, &headers, &self.hosted, patience).await;
        match waited.outcome {
            Ok(()) => {}
            Err(Unfresh::Told(late)) => return told(late),
            Err(Unfresh::Failed(failed)) => return Err(failed),
        }
        let body = question.body.map(Value::to_string);
        if body.is_some() {
            let json = HeaderValue::from_static("application/json");
            headers.insert(header::CONTENT_TYPE, json);
        }
        let call = Call {
            caller: Some(asker.caller.clone()),
            params: self.rule.params(&self.path(question.path)?),
            query: Query::parse(Some(&query(question.query))),
            headers,
            body: Body::new(async move { Ok(body.unwrap_or_default().into()) }),
            trace: asker.trace.clone(),
            commits: commits.clone(),
        };
        let acting = asker.acting.clone();
        let answering = self.answers.clone().answer_acting(self.rule, call, acting);
        // Both handlers on one stack are more than a debug build's thread has.
        let answering = async move { told(room::apart(answering).await?) };
        let keeps = |told: &Result<Told, Failed>| {
            told.as_ref()
                .map_or(0, |told| room::cost_of_value(&told.body))
        };
        room::aside(answering, keeps).await
    }

    fn path(&self, named: &[&str]) -> Result<String, Failed> {
        let mut named = named.iter();
        let parts = self.rule.path.split('/').map(|part| {
            if !part.starts_with('{') {
                return Some(part.to_owned());
            }
            named.next().map(|name| coerce::encode_uri_component(name))
        });
        let path: Option<Vec<String>> = parts.collect();
        let path = path.filter(|_| named.next().is_none());
        let path = path.ok_or_else(|| Failed("a route was asked with another path".into()))?;
        Ok(path.join("/"))
    }
}

fn query(asked: &[(&str, &str)]) -> String {
    let pairs = asked.iter().map(|(name, value)| {
        let [name, value] = [name, value].map(|text| coerce::encode_uri_component(text));
        format!("{name}={value}")
    });
    pairs.collect::<Vec<_>>().join("&")
}

fn told(answer: Answer, commits: Commits) -> Result<Told, Failed> {
    let unread = |why: &str| Failed(format!("another route answered {why}"));
    let body = match answer.instead {
        // A caller is sent the same refusal either way. So a route that is asked here and may have stored what it
        // refuses has to fail instead, as Inventory's checkout reservations do.
        Instead::Nothing | Instead::Unconfirmed => answer.body,
        Instead::Written(text) => {
            serde_json::from_str(&text).map_err(|_| unread("what is no JSON"))?
        }
        Instead::Plain(text) if text.is_empty() => Value::Null,
        Instead::Plain(_) => return Err(unread("a text")),
        Instead::File(_) => return Err(unread("a file")),
        Instead::Feed(_) => return Err(unread("a stream")),
        Instead::Relayed => return Err(unread("that the TypeScript API has to")),
    };
    Ok(Told {
        status: answer.status,
        body,
        commits,
    })
}

impl Hosted {
    /// The same databases, for what is waited for alone.
    fn for_waiting(&self) -> Self {
        Self::new(
            self.databases.clone(),
            Default::default(),
            self.limits.clone(),
        )
        .with_patience(self.patience)
    }

    /// How long a route that another one asks waits for what its caller stored.
    pub fn with_patience(mut self, patience: Patience) -> Self {
        self.patience = patience;
        self
    }

    /// The handlers of a context: the same ones for whoever asks, so what they count is counted once.
    pub fn answers(&self, context: &'static Context) -> Arc<dyn Answers> {
        let name = context.mount.name;
        let made = |all: &super::Made| {
            let all = all
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            all.get(name).cloned()
        };
        if let Some(answers) = made(&self.made) {
            return answers;
        }
        // Nothing is locked meanwhile, because they may ask for the handlers of another context.
        let answers = (context.answers)(self);
        let mut all = self
            .made
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        all.entry(name).or_insert(answers).clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Access, Answering, Limits, Mount, Refusals, Waits};
    use chase_sets_event_store::Pool;
    use serde_json::json;
    use std::{collections::HashMap, time::Duration};

    const fn rule(method: Method, path: &'static str) -> Rule {
        Rule {
            method,
            path,
            access: Access::Permission("lists.view"),
            refusals: Refusals {
                signed_out: None,
                forbidden: Some("Not yours."),
            },
            waits: Waits::None,
        }
    }

    static LISTS: Context = Context {
        mount: &Mount {
            name: "lists",
            rules: &[
                rule(Method::GET, "/api/lists/{listId}/lines/{lineId}"),
                rule(Method::POST, "/api/lists"),
                rule(Method::POST, "/api/lists/{listId}/sort"),
            ],
            relayed: &[],
            projections: &[],
        },
        reads: &[],
        settings: &[],
        answers: |_| Arc::new(Lists),
    };

    struct Lists;

    impl Answers for Lists {
        fn answer(self: Arc<Self>, rule: &'static Rule, call: Call) -> Answering {
            Box::pin(async move {
                if rule.path.ends_with("sort") {
                    return Ok(Answer::relayed());
                }
                let headers = [
                    "cookie",
                    "idempotency-key",
                    "x-forwarded-for",
                    "content-type",
                    "user-agent",
                ];
                let headers = headers.map(|name| call.header(name));
                call.commits.record_ids("lists", [("evt_1".to_owned(), 7)]);
                let told = json!({
                    "caller": call.signed_in()?.account_id,
                    "path": [call.params.get("listId"), call.params.get("lineId")],
                    "query": call.query.get("a&b"),
                    "headers": headers,
                    "body": coerce::parse(&call.body.read().await.unwrap()),
                });
                Ok(match rule.method == Method::GET {
                    true => Answer::written(told.to_string()),
                    false => Answer::new(StatusCode::CREATED, told),
                })
            })
        }
    }

    fn hosted() -> Hosted {
        let limits = chase_sets_event_store::Limits {
            connections: 1,
            idle: Duration::ZERO,
            wait: Duration::from_millis(50),
            idle_transaction: None,
        };
        let pool = Pool::new("postgresql://nowhere.invalid/none", limits);
        let kept = Arc::new(Limits::new(pool.clone()));
        Hosted::new(HashMap::from([("lists", pool)]), HashMap::new(), kept)
    }

    fn asker(permission: &'static str) -> Asker {
        let mut headers = HeaderMap::new();
        for (name, value) in [
            ("cookie", "a=1"),
            ("idempotency-key", "of another route"),
            ("x-forwarded-for", "192.0.2.1"),
            ("user-agent", "a browser"),
        ] {
            headers.insert(name, HeaderValue::from_static(value));
        }
        let call = Call {
            caller: Some(Caller {
                tenant_id: "tnt_1".into(),
                user_id: "usr_1".into(),
                account_id: "acc_1".into(),
                permissions: vec![permission],
            }),
            params: Default::default(),
            query: Query::default(),
            headers,
            body: Body::empty(),
            trace: None,
            commits: Commits::default(),
        };
        Asker::of(&call, None).unwrap()
    }

    #[tokio::test]
    async fn a_route_is_asked_as_over_http() {
        let hosted = hosted();
        let line = "/api/lists/{listId}/lines/{lineId}";
        let line = AskedRoute::new(&hosted, &LISTS, &Method::GET, line);
        let question = Question {
            path: &["a/b", "ü %"],
            query: &[("a&b", "1 + 1=2")],
            ..Question::default()
        };
        let told = line.ask(&asker("lists.view"), question).await.unwrap();
        assert_eq!(told.status, StatusCode::OK);
        assert_eq!(
            told.body,
            json!({
                "caller": "acc_1", "path": ["a/b", "ü %"], "query": "1 + 1=2",
                "headers": ["a=1", null, "192.0.2.1", null, "chase-sets"], "body": null,
            })
        );
        assert_eq!(told.commits.position("lists"), Some(7));

        let new = AskedRoute::new(&hosted, &LISTS, &Method::POST, "/api/lists");
        let question = Question {
            headers: &[("idempotency-key", "k")],
            body: Some(&json!({ "name": "ü" })),
            ..Question::default()
        };
        let told = new.ask(&asker("lists.view"), question).await.unwrap();
        assert_eq!(told.status, StatusCode::CREATED);
        assert_eq!(
            told.body["headers"],
            json!(["a=1", "k", "192.0.2.1", "application/json", "chase-sets"])
        );
        assert_eq!(told.body["body"], json!({ "name": "ü" }));
    }

    #[tokio::test]
    async fn whoever_may_not_is_refused_and_what_only_the_host_can_send_is_a_failure() {
        let hosted = hosted();
        let sort = AskedRoute::new(&hosted, &LISTS, &Method::POST, "/api/lists/{listId}/sort");
        let question = Question {
            path: &["lst_1"],
            ..Question::default()
        };
        let told = sort.ask(&asker("orders.view"), question).await.unwrap();
        assert_eq!(told.status, StatusCode::FORBIDDEN);
        assert_eq!(
            told.body,
            json!({ "error": { "code": "authorization_forbidden", "message": "Not yours." } })
        );
        assert!(sort.ask(&asker("lists.view"), question).await.is_err());
        for path in [&[][..], &["lst_1", "lst_2"]] {
            let question = Question {
                path,
                ..Question::default()
            };
            assert!(sort.ask(&asker("lists.view"), question).await.is_err());
        }
    }

    #[test]
    fn a_context_has_the_same_handlers_for_whoever_asks() {
        let hosted = hosted();
        let [one, other] = [hosted.answers(&LISTS), hosted.clone().answers(&LISTS)];
        assert!(Arc::ptr_eq(&one, &other));
    }

    #[test]
    fn a_refusal_that_may_be_stored_reaches_who_asked_as_any_other() {
        let refused = || Answer::error(StatusCode::CONFLICT, "conflict", "No answer in time.");
        let [plain, unconfirmed] = [refused(), refused().unconfirmed()]
            .map(|answer| told(answer, Commits::default()).unwrap());
        assert_eq!(unconfirmed.status, StatusCode::CONFLICT);
        assert_eq!(unconfirmed.body, plain.body);
    }

    #[test]
    #[should_panic(expected = "has no route")]
    fn a_route_that_is_not_there_is_found_out_at_the_start() {
        AskedRoute::new(&hosted(), &LISTS, &Method::GET, "/api/lists");
    }
}
