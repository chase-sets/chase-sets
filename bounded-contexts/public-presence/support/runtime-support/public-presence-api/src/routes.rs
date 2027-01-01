//! The routes themselves: who may call each, and the read or the change behind it. `api.ts`.

use crate::{
    NAME,
    addresses::{self, Addresses},
    admission,
    analytics::Analytics,
    campaign, cohort, emails, joining,
    policy_values::{self, Commercial, Operations, Owners, Settlement},
    promo, referral,
    signup::Maker,
    standing,
    waitlist::{self, Count},
    waves::{self, Refusal},
};
use chase_sets_api_mounts::{
    Access, Answer, Answering, Answers, Call, Context, Failed, Hosted, Limit, Limiter, Limits,
    Mount, Projection, Refusals, Rule, Subscription, Waits, coerce, rows,
};
use chase_sets_event_store::{Pool, now};
use chase_sets_projection_runner::js;
use http::{Method, StatusCode};
use serde_json::{Value, json};
use std::sync::Arc;

const JOIN: &str = "/api/public-presence/waitlist";
const COUNT: &str = "/api/public-presence/waitlist/count";
const STANDING: &str = "/api/public-presence/waitlist/{signupId}/referral-summary";
const COHORT: &str = "/api/public-presence/waitlist/{signupId}/cohort-quality";
const EMAILS: &str = "/api/public-presence/waitlist/emails";
const DID: &str = "/api/public-presence/analytics/waitlist";
const PROMO_BAR: &str = "/api/public-presence/promo-bar-messages";
const POLICIES: &str = "/api/public-presence/policy-values";
const WAITLIST: &str = "/api/public-presence/admin/waitlist";
const METRICS: &str = "/api/public-presence/admin/waitlist/metrics";
const EXPORT: &str = "/api/public-presence/admin/waitlist/export";
const CAMPAIGN: &str = "/api/public-presence/admin/waitlist/campaign-analytics";
const ADMIT: &str = "/api/public-presence/admin/waitlist/waves/{waveNumber}/admit";
const LINK: &str = "/api/public-presence/admin/waitlist/referral-link/provision";
const MESSAGES: &str = "/api/public-presence/admin/promo-bar-messages";
const MESSAGE: &str = "/api/public-presence/admin/promo-bar-messages/{messageId}";
const ACTIVATE: &str = "/api/public-presence/admin/promo-bar-messages/{messageId}/activate";
const DEACTIVATE: &str = "/api/public-presence/admin/promo-bar-messages/{messageId}/deactivate";

/// How often one address may sign somebody up, unless a policy says otherwise: `RATE_LIMIT_MAX` in
/// `RATE_LIMIT_WINDOW_MS`.
pub const JOINING: (&str, Limit) = (
    "public-presence.waitlist.submit",
    Limit {
        max: 20,
        window_ms: 600_000,
        disabled: false,
    },
);

pub const TOO_MANY: &str = "Too many waitlist requests. Try again in a few minutes.";

/// For everyone. A read here names nothing it waits for, so it waits for everything the context
/// projects.
const fn open(method: Method, path: &'static str, waits: Waits) -> Rule {
    Rule {
        method,
        path,
        access: Access::Open,
        refusals: Refusals {
            signed_out: None,
            forbidden: None,
        },
        waits,
    }
}

const fn of_staff(method: Method, path: &'static str, access: Access, waits: Waits) -> Rule {
    Rule {
        method,
        path,
        access,
        refusals: Refusals {
            signed_out: Some("Sign in to review waitlist signups."),
            forbidden: Some("You do not have access to waitlist signups."),
        },
        waits,
    }
}

const VIEW: Access = Access::Permission("public-presence.view");

const fn read(path: &'static str, waits: Waits) -> Rule {
    of_staff(Method::GET, path, VIEW, waits)
}

/// A change of a message is written to its row alone, so it waits for nothing.
const fn change(method: Method, path: &'static str) -> Rule {
    of_staff(method, path, VIEW, Waits::None)
}

/// Who may have a link made.
static MAKES: Rule = change(Method::POST, LINK);

pub static CONTEXT: Context = Context {
    mount: &Mount {
        name: NAME,
        rules: &[
            open(Method::GET, COUNT, Waits::All),
            open(Method::GET, STANDING, Waits::All),
            open(Method::GET, PROMO_BAR, Waits::All),
            open(Method::GET, POLICIES, Waits::All),
            read(
                WAITLIST,
                Waits::On(&["public-presence-waitlist-projection"]),
            ),
            read(EXPORT, Waits::All),
            read(METRICS, Waits::All),
            read(CAMPAIGN, Waits::All),
            read(MESSAGES, Waits::All),
            change(Method::POST, MESSAGES),
            change(Method::PUT, MESSAGE),
            change(Method::DELETE, MESSAGE),
            change(Method::POST, ACTIVATE),
            change(Method::POST, DEACTIVATE),
            // These are decided by the events of a signup, and wait for nothing either.
            open(Method::POST, JOIN, Waits::None),
            open(Method::POST, COHORT, Waits::None),
            // What an address chose is looked up where it is stored, and no projection follows it.
            open(Method::POST, EMAILS, Waits::None),
            of_staff(
                Method::POST,
                ADMIT,
                Access::Permission("public-presence.manage"),
                Waits::None,
            ),
            // What a visitor did is counted, and nothing of it is stored.
            open(Method::POST, DID, Waits::None),
            // It refuses for itself, since each of its answers says that nobody keeps it.
            of_staff(Method::POST, LINK, Access::Optional, Waits::None),
        ],
        relayed: &[],
        projections: PROJECTIONS,
    },
    reads: &["commercial-terms", "settlement", "platform-operations"],
    settings: &[],
    answers: |hosted| Arc::new(Routes::new(hosted)),
};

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

/// In the order the TypeScript API runs them, which is how it names those that are behind.
const PROJECTIONS: &[Projection] = &[
    projection(
        "platform-policy-document-projection",
        &[from(
            NAME,
            "platform-policy-document-projection:public-presence:v1",
        )],
    ),
    projection(
        "public-presence-waitlist-projection",
        &[from(
            NAME,
            "public-presence-waitlist-projection:public-presence:v1",
        )],
    ),
    projection(
        "public-presence-waitlist-transactional-email-projection",
        &[
            from(
                NAME,
                "public-presence-waitlist-transactional-email-projection:public-presence:v1",
            ),
            from(
                "identity",
                "public-presence-waitlist-transactional-email-projection:identity:v1",
            ),
        ],
    ),
];

struct Routes {
    db: Pool,
    owners: Owners,
    count: Count,
    limits: Arc<Limits>,
    joining: Limiter,
    /// Who asks where a signup stands, and who tells what one sells.
    asking: Addresses,
    telling: Addresses,
    /// Who tells what a visitor did, and who stops or resumes the waitlist's emails.
    doing: Addresses,
    choosing: Addresses,
    analytics: Analytics,
}

impl Routes {
    fn new(hosted: &Hosted) -> Self {
        Self {
            db: hosted.database(NAME),
            owners: Owners {
                commercial: Commercial(hosted.database("commercial-terms")),
                settlement: Settlement(hosted.database("settlement")),
                operations: Operations(hosted.database("platform-operations")),
            },
            count: Count::default(),
            limits: hosted.limits.clone(),
            joining: Limiter::new(JOINING.0, JOINING.1),
            asking: Addresses::up_to(addresses::ASKED),
            telling: Addresses::up_to(addresses::ASKED),
            doing: Addresses::up_to(addresses::DONE),
            choosing: Addresses::up_to(addresses::CHOSEN),
            analytics: Analytics::for_service(),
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
        let db = &self.db;
        match rule.path {
            LINK => Ok(referral::unkept(self.link(call).await)),
            _ if matches!(rule.waits, Waits::None) => self.change(rule, call).await,
            COUNT => self.count.read(db).await,
            STANDING => {
                if self.asking.is_over(&call.address()) {
                    return Ok(too_many());
                }
                standing::read(db, call.params.get("signupId")).await
            }
            PROMO_BAR => promo::shown(db).await,
            POLICIES => policy_values::told(&self.owners).await,
            WAITLIST => waitlist::list(db, &call.query).await,
            EXPORT => waitlist::export(db, &call.query).await,
            METRICS => match waves::in_force(db, &now()).await? {
                Ok(policy) => waitlist::metrics(db, &policy.waves).await,
                Err(Refusal::Told(message)) => Ok(cohort::refused(&message)),
                Err(Refusal::Thrown) => Err(rows::unread()),
            },
            CAMPAIGN => campaign::read(db).await,
            MESSAGES => promo::all(db).await,
            _ => Err(unhandled()),
        }
    }

    async fn link(&self, call: Call) -> Answer {
        if let Some(refused) = MAKES.refuse(call.caller.as_ref()) {
            return refused;
        }
        let proof = call.header("x-chase-sets-csrf");
        let maker = Maker::new(call.caller.as_ref(), call.commits);
        referral::provision(&self.db, proof.as_deref(), call.body, &maker).await
    }

    async fn change(&self, rule: &Rule, call: Call) -> Result<Answer, Failed> {
        let (db, id) = (&self.db, call.params.get("messageId"));
        match (&rule.method, rule.path) {
            (&Method::DELETE, MESSAGE) => return promo::delete(db, id).await,
            (_, ACTIVATE) => return promo::show(db, id, true).await,
            (_, DEACTIVATE) => return promo::show(db, id, false).await,
            (_, JOIN) => {
                let address = call.address();
                let over = self.joining.limited(&self.limits, &address).await;
                if over.is_some() {
                    return Ok(too_many());
                }
            }
            (_, COHORT) if self.telling.is_over(&call.address()) => return Ok(too_many()),
            (_, EMAILS) if self.choosing.is_over(&call.address()) => return Ok(too_many()),
            (_, DID) if self.doing.is_over(&call.address()) => return Ok(too_many()),
            // Whom or what a path names comes before what is said of it.
            (_, COHORT) if !standing::is_id(call.params.get("signupId")) => {
                return Ok(cohort::refused(standing::NO_ID));
            }
            (_, ADMIT) if admission::wave(call.params.get("waveNumber")).is_none() => {
                return Ok(cohort::refused(admission::NO_WAVE));
            }
            _ => {}
        }
        let body = match call.body.read().await {
            Ok(body) => body,
            Err(refused) => return Ok(refused),
        };
        if rule.path == DID {
            return Ok(self.analytics.told(&body));
        }
        let body = match rule.path {
            // The first wave needs no report, so a request without a body is whole.
            ADMIT if js::trim(&String::from_utf8_lossy(&body)).is_empty() => json!({}),
            JOIN | COHORT | EMAILS | ADMIT => match coerce::parse(&body).filter(Value::is_object) {
                Some(body) => body,
                None => return Ok(cohort::refused(standing::NO_ID)),
            },
            _ => said(&body),
        };
        let maker = Maker::new(call.caller.as_ref(), call.commits);
        match (&rule.method, rule.path) {
            (_, JOIN) => joining::join(db, &body, &maker).await,
            (_, COHORT) => cohort::tell(db, call.params.get("signupId"), &body, &maker).await,
            (_, EMAILS) => emails::choose(db, &body, &maker).await,
            (_, ADMIT) => admission::admit(db, call.params.get("waveNumber"), &body, &maker).await,
            (&Method::POST, MESSAGES) => promo::create(db, &body).await,
            (&Method::PUT, MESSAGE) => promo::update(db, id, &body).await,
            _ => Err(unhandled()),
        }
    }
}

/// Of a message, a body that is no JSON says nothing, as in the TypeScript. One with half of a surrogate pair is
/// null, which is refused: nothing of it could be stored, and nobody may be told that it was.
fn said(body: &[u8]) -> Value {
    let is_half = || {
        body.windows(3)
            .any(|three| three.eq_ignore_ascii_case(b"\\ud"))
    };
    coerce::parse(body).unwrap_or_else(|| if is_half() { Value::Null } else { json!({}) })
}

fn too_many() -> Answer {
    Answer::error(StatusCode::TOO_MANY_REQUESTS, "rate_limited", TOO_MANY)
}

fn unhandled() -> Failed {
    Failed("a rule has no handler".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::message;
    use chase_sets_api_mounts::{Body, Caller, Commits, Limits, Query, Unread};
    use http::{HeaderMap, HeaderValue};
    use std::{collections::HashMap, time::Duration};

    /// Handlers over a database that never answers.
    fn handlers() -> Arc<dyn Answers> {
        let limits = chase_sets_event_store::Limits {
            connections: 1,
            idle: Duration::ZERO,
            wait: Duration::from_millis(50),
            idle_transaction: None,
        };
        let pool = Pool::new("postgresql://nowhere.invalid/none", limits);
        let hosted = Hosted::new(
            CONTEXT
                .reads
                .iter()
                .chain(&[NAME])
                .map(|name| (*name, pool.clone()))
                .collect(),
            HashMap::new(),
            Arc::new(Limits::new(pool)),
        );
        (CONTEXT.answers)(&hosted)
    }

    fn rule(path: &str) -> &'static Rule {
        let mut rules = CONTEXT.mount.rules.iter();
        rules.find(|rule| rule.path == path).unwrap()
    }

    fn call(rule: &Rule, path: &str, query: &str) -> Call {
        saying(rule, path, query, "")
    }

    fn saying(rule: &Rule, path: &str, query: &str, body: &'static str) -> Call {
        Call {
            caller: Some(Caller {
                tenant_id: "tnt_1".into(),
                user_id: "usr_1".into(),
                account_id: "acc_1".into(),
                permissions: Vec::new(),
            }),
            params: rule.params(path),
            query: Query::parse(Some(query)),
            headers: HeaderMap::new(),
            body: Body::new(async move { Ok(body.into()) }),
            trace: None,
            commits: Commits::default(),
        }
    }

    #[tokio::test]
    async fn every_rule_has_a_handler_that_asks_the_database() {
        for rule in CONTEXT.mount.rules {
            let path = rule.path.replace("{signupId}", "wls_1");
            let path = path.replace("{messageId}", "pbm_1");
            let path = path.replace("{waveNumber}", "1");
            let said = r#"{ "title": "a", "email": "a@b.c", "wanted": false,
                "key": "0000000000000000000000000000000000000000000000000000000000000000" }"#;
            let call = saying(rule, &path, "", said);
            let told = handlers().answer(rule, call).await;
            if rule.path == LINK {
                // This one tells nobody why it failed.
                assert_eq!(told.unwrap().status, StatusCode::FORBIDDEN);
                continue;
            }
            if rule.path == DID {
                // Nothing of what a visitor did is stored.
                let mut told = told.unwrap();
                assert_eq!(told.status, StatusCode::BAD_REQUEST);
                assert_eq!(
                    told.take_plain().as_deref(),
                    Some(crate::analytics::REFUSED)
                );
                continue;
            }
            assert!(told.is_err(), "{path}");
            assert_ne!(told, Err(unhandled()), "{path}");
        }
    }

    #[tokio::test]
    async fn a_link_is_refused_in_order_and_no_answer_is_kept() {
        let rule = rule(LINK);
        let asked = r#"{ "signupId": "wls_1",
            "tuple": { "utm_source": "creator", "utm_medium": "a", "utm_campaign": "b" } }"#;
        for (may, proof, body, status, code) in [
            (None, "1", asked, 401, "authentication_required"),
            (Some(&[][..]), "1", asked, 403, "authorization_forbidden"),
            (
                Some(&["public-presence.manage"][..]),
                "1",
                asked,
                403,
                "authorization_forbidden",
            ),
            (
                Some(&["public-presence.view"][..]),
                "",
                "{",
                403,
                "csrf_required",
            ),
            (
                Some(&["public-presence.view"][..]),
                "true",
                asked,
                403,
                "csrf_required",
            ),
            (
                Some(&["public-presence.view"][..]),
                "1",
                "{",
                400,
                "referral_link_provisioning_failed",
            ),
            (
                Some(&["public-presence.view"][..]),
                "1",
                asked,
                400,
                "referral_link_provisioning_failed",
            ),
        ] {
            let mut call = saying(rule, LINK, "", body);
            match may {
                Some(may) => call.caller.as_mut().unwrap().permissions = may.to_vec(),
                None => call.caller = None,
            }
            if !proof.is_empty() {
                let proof = HeaderValue::from_static(proof);
                call.headers.insert("x-chase-sets-csrf", proof);
            }
            let told = handlers().answer(rule, call).await.unwrap();
            assert_eq!(told.status, status, "{code}");
            assert_eq!(told.body["error"]["code"], code);
            let named = told
                .headers
                .iter()
                .map(|(name, value)| (name.as_str(), value.to_str().unwrap()));
            let wanted = [("cache-control", "no-store"), ("pragma", "no-cache")];
            assert!(named.eq(wanted), "{code}");
        }
    }

    #[tokio::test]
    async fn a_body_that_is_no_message_is_refused_without_the_database() {
        let mut asked = 0;
        for rule in CONTEXT.mount.rules {
            if ![(Method::POST, MESSAGES), (Method::PUT, MESSAGE)]
                .contains(&(rule.method.clone(), rule.path))
            {
                continue;
            }
            for body in ["", "{", "null", "[]", r#"{ "title": " " }"#] {
                let call = saying(rule, rule.path, "", body);
                let refused = handlers().answer(rule, call).await.unwrap();
                assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{body}");
                let error = &refused.body["error"];
                assert_eq!(error["code"], "validation_failed", "{body}");
                assert_eq!(error["message"], message::NO_TITLE, "{body}");
                asked += 1;
            }
        }
        assert_eq!(asked, 10);
    }

    #[tokio::test]
    async fn what_cannot_be_read_is_refused_without_the_database() {
        for query in ["limit=ten", "offset=1.5"] {
            let rule = rule(WAITLIST);
            let refused = handlers().answer(rule, call(rule, WAITLIST, query)).await;
            let refused = refused.unwrap();
            assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{query}");
            assert_eq!(refused.body["error"]["code"], "invalid_query", "{query}");
        }
        let rule = rule(STANDING);
        for id in ["wls_", "wls_A", "wls_1%20", "1", "xwls_1", "wls_1%0A"] {
            let path = STANDING.replace("{signupId}", id);
            let refused = handlers().answer(rule, call(rule, &path, "")).await;
            let refused = refused.unwrap();
            assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{id}");
            assert_eq!(refused.body["error"]["code"], "validation_failed", "{id}");
        }
    }

    #[tokio::test]
    async fn a_change_that_cannot_be_is_refused_without_the_database() {
        for (path, at, body, status, code) in [
            (COHORT, "wls_A", "{}", 400, "validation_failed"),
            (COHORT, "1", "", 400, "validation_failed"),
            (COHORT, "wls_1", "null", 400, "validation_failed"),
            (COHORT, "wls_1", "", 400, "validation_failed"),
            (COHORT, "wls_1", "[]", 400, "validation_failed"),
            (
                COHORT,
                "wls_1",
                r#"{ "storeUrl": "\uD800" }"#,
                400,
                "validation_failed",
            ),
            (EMAILS, "", "", 400, "validation_failed"),
            (EMAILS, "", "[]", 400, "validation_failed"),
            (EMAILS, "", r#"{ "key": "a" }"#, 400, "validation_failed"),
            (
                EMAILS,
                "",
                r#"{ "key": 1, "wanted": true }"#,
                400,
                "validation_failed",
            ),
            (ADMIT, "4", "{}", 400, "validation_failed"),
            (ADMIT, "one", "null", 400, "validation_failed"),
            (ADMIT, "1", "null", 400, "validation_failed"),
            (ADMIT, "1", "[]", 400, "validation_failed"),
            (ADMIT, "2", "{", 400, "validation_failed"),
            (
                ADMIT,
                "2",
                r#"{ "checkoutFailureRatePercent": { "toString": 1 } }"#,
                400,
                "validation_failed",
            ),
        ] {
            let rule = rule(path);
            let (start, rest) = path.split_once('{').unwrap_or((path, ""));
            let (_, end) = rest.split_once('}').unwrap_or_default();
            let call = saying(rule, &format!("{start}{at}{end}"), "", body);
            let refused = handlers().answer(rule, call).await.unwrap();
            assert_eq!(refused.status, status, "{path} of {at}");
            assert_eq!(refused.body["error"]["code"], code, "{path} of {at}");
        }
    }

    /// A key that cannot be one is answered like any other, and 300 may be told from one address.
    #[tokio::test]
    async fn a_key_nobody_has_is_answered_like_one_somebody_has() {
        let handlers = handlers();
        let rule = rule(EMAILS);
        for (wanted, status) in [("true", "on"), ("false", "off")].iter().cycle().take(300) {
            let body = match *wanted {
                "true" => r#"{ "key": "none", "wanted": true }"#,
                _ => r#"{ "key": "none", "wanted": false }"#,
            };
            let call = saying(rule, EMAILS, "", body);
            let told = handlers.clone().answer(rule, call).await.unwrap();
            assert_eq!(told, Answer::ok(json!({ "status": status })));
        }
        let over = handlers.answer(rule, call(rule, EMAILS, "")).await.unwrap();
        assert_eq!(over, too_many());
    }

    /// A path that names nothing is refused before a body that cannot be read.
    #[tokio::test]
    async fn a_path_that_names_nothing_is_told_before_the_body_is_read() {
        for (path, status) in [
            ("/api/public-presence/waitlist/wls_A/cohort-quality", 400),
            ("/api/public-presence/waitlist/wls_1/cohort-quality", 413),
            ("/api/public-presence/admin/waitlist/waves/4/admit", 400),
            ("/api/public-presence/admin/waitlist/waves/1/admit", 413),
        ] {
            let of = match path.contains("/waves/") {
                true => ADMIT,
                false => COHORT,
            };
            let rule = rule(of);
            let mut call = call(rule, path, "");
            call.body = Body::new(async { Err(Unread::TooLarge) });
            let refused = handlers().answer(rule, call).await.unwrap();
            assert_eq!(refused.status, status, "{path}");
        }
    }

    /// What a machine fills in and an address that is none are told before the database is asked, and the
    /// requests of one address are counted before their bodies are read.
    #[tokio::test]
    async fn an_address_signs_somebody_up_twenty_times() {
        let handlers = handlers();
        let rule = rule(JOIN);
        let ask = async |address: &'static str, body: &'static str| {
            let mut call = saying(rule, JOIN, "", body);
            let address = HeaderValue::from_static(address);
            call.headers.insert("x-forwarded-for", address);
            let told = handlers.clone().answer(rule, call).await.unwrap();
            (told.status.as_u16(), told.body["error"].clone())
        };
        let refused = |code: &str, message: &str| json!({ "code": code, "message": message });
        let none = refused("validation_failed", standing::NO_ID);
        let said = [
            ("", none.clone()),
            ("[]", none.clone()),
            (r#"{ "email": { "toString": 1 } }"#, none.clone()),
            (
                r#"{ "website": "a", "email": { "toString": 1 } }"#,
                refused("spam_rejected", standing::NO_ID),
            ),
            (
                r#"{ "website": " " }"#,
                refused("validation_failed", joining::NO_EMAIL),
            ),
        ];
        for (body, wanted) in said.iter().cycle().take(20) {
            assert_eq!(
                ask("192.0.2.1, 10.0.0.1", body).await,
                (400, wanted.clone())
            );
        }
        let over = refused("rate_limited", TOO_MANY);
        assert_eq!(ask("192.0.2.1", "{").await, (429, over));
        assert_eq!(ask("192.0.2.2", "{").await, (400, none));
    }

    /// An id that cannot be one counts too, and asking does not count as telling.
    #[tokio::test]
    async fn an_address_asks_sixty_times_and_tells_as_often() {
        let handlers = handlers();
        for path in [STANDING, COHORT] {
            let rule = rule(path);
            let ask = async |address: &'static str| {
                let mut call = call(rule, &path.replace("{signupId}", "none"), "");
                let address = HeaderValue::from_static(address);
                call.headers.insert("x-forwarded-for", address);
                handlers.clone().answer(rule, call).await.unwrap()
            };
            for _ in 0..60 {
                assert_eq!(ask("192.0.2.1, 10.0.0.1").await.status, 400);
            }
            let refused = ask("192.0.2.1").await;
            assert_eq!(refused.status, StatusCode::TOO_MANY_REQUESTS);
            assert_eq!(refused.body["error"]["code"], "rate_limited");
            assert!(refused.headers.is_empty());
            assert_eq!(ask("192.0.2.2").await.status, 400);
        }
    }
}
