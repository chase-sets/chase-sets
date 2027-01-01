//! The sign-in of the connector's drill, which only staging has: `features/sign-in/api/staging-persona-sign-in.ts`.
//!
//! Whoever knows the drill's secret is given a link for one of two seeded people. A host that is not staging's
//! does not start with the setting, and has no such route without it.

use crate::{
    admission::ENVIRONMENT,
    attempts::{Attempts, Surface, Try},
    requests::{self, Link},
    secrets,
    starting::Lifetimes,
};
use chase_sets_api_mounts::{
    Answer, Body, Call, Failed, Hosted, Limit, coerce,
    rows::{self, Bind},
};
use chase_sets_auth_request_actor::Actors;
use chase_sets_event_store::{Pool, create_id};
use chase_sets_projection_runner::js;
use http::{HeaderValue, StatusCode, header};
use serde_json::{Value, json};

pub const PERSONA: &str = "/api/auth/staging-persona-sign-in";
/// The SHA-256 of the drill's secret. It is in no answer, failure or log.
pub const VERIFIER: &str = "CONNECTOR_STAGING_PERSONA_MAGIC_LINK_VERIFIER_SHA256";
/// The one environment that has the route.
const STAGING: &str = "staging";
pub const ELSEWHERE: &str = "may only be set in staging";
pub const MALFORMED: &str = "must be a SHA-256 digest in lower case";

/// Where the drill asks from, and the name it asks for.
pub const SITE: &str = "https://marketplace.staging.chasesets.com";
const SITE_HOST: &str = "marketplace.staging.chasesets.com";
/// `stagingPersonaDestinations`: where a link leads, by what the drill calls it. The first is for one that says nothing.
pub const DESTINATIONS: [(&str, &str, &str); 2] = [
    ("marketplace", SITE, "/sign-in/magic"),
    (
        "admin",
        "https://admin.staging.chasesets.com",
        "/access/sign-in/magic",
    ),
];
/// `STAGING_PERSONAS`: what the drill calls each, their account and who they are.
pub const PERSONAS: [(&str, &str, &str); 2] = [
    (
        "card-vault",
        "acc_repr_card_vault_account",
        "usr_repr_card_vault_user",
    ),
    (
        "sealed-stockroom",
        "acc_repr_sealed_stockroom_account",
        "usr_repr_sealed_stockroom_user",
    ),
];

const fn in_ten_minutes(max: u32) -> Limit {
    Limit {
        max,
        window_ms: 10 * 60 * 1000,
        disabled: false,
    }
}
pub const MOST: [Limit; 2] = [in_ten_minutes(3), in_ten_minutes(10)];
pub const TRIES: [Surface; 2] = [
    Surface {
        name: "auth.staging-persona-sign-in.alias",
        key: "AUTH_STAGING_PERSONA_SIGN_IN_ALIAS",
    },
    Surface {
        name: "auth.staging-persona-sign-in.ip",
        key: "AUTH_STAGING_PERSONA_SIGN_IN_IP",
    },
];

/// `getAuthIdentityUser`
const WHO: &str =
    "SELECT status, auth_methods, primary_email FROM auth_identity_users WHERE user_id = $1";
/// What a link signs somebody in with, as `auth_methods` has it.
const BY_LINK: &str = "magic-link";
/// The drill sends two short names.
const MOST_SAID: usize = 64 * 1024;

/// `loadStagingPersonaMagicLinkVerifierSha256`: whether there is such a sign-in here, or why no host may start with
/// what is set. `setting` leaves out one that says nothing.
pub fn is_open(
    setting: impl Fn(&str) -> Option<String>,
) -> Result<bool, (&'static str, &'static str)> {
    digest(
        setting(VERIFIER).as_deref(),
        setting(ENVIRONMENT).as_deref(),
    )
    .map(|digest| digest.is_some())
    .map_err(|why| (VERIFIER, why))
}

fn digest<'a>(
    set: Option<&'a str>,
    environment: Option<&str>,
) -> Result<Option<&'a str>, &'static str> {
    let Some(set) = set else { return Ok(None) };
    if environment != Some(STAGING) {
        return Err(ELSEWHERE);
    }
    let is_digit = |it: u8| it.is_ascii_digit() || (b'a'..=b'f').contains(&it);
    if set.len() != 64 || !set.bytes().all(is_digit) {
        return Err(MALFORMED);
    }
    Ok(Some(set))
}

pub struct Personas {
    verifier: String,
    attempts: Attempts,
    lifetimes: Lifetimes,
}

impl Personas {
    /// None wherever there is no such sign-in, also where the host was made without asking [`is_open`].
    pub fn of(hosted: &Hosted) -> Option<Self> {
        let found = digest(hosted.setting(VERIFIER), hosted.setting(ENVIRONMENT));
        Some(Self {
            verifier: found.ok()??.to_owned(),
            attempts: Attempts::new(hosted, MOST, TRIES),
            lifetimes: Lifetimes::of(hosted),
        })
    }

    pub async fn sign_in(
        &self,
        db: &Pool,
        actors: &Actors,
        mut call: Call,
    ) -> Result<Answer, Failed> {
        if !is_from_site(&call) {
            return Ok(refused(StatusCode::FORBIDDEN, "origin-refused"));
        }
        let sent = call.header("authorization");
        let sent = sent
            .as_deref()
            .and_then(|sent| sent.strip_prefix("Bearer "));
        let sent = sent.map(js::trim).filter(|sent| !sent.is_empty());
        if !sent.is_some_and(|sent| secrets::is_same(&secrets::hashed(sent), &self.verifier)) {
            return Ok(refused(StatusCode::UNAUTHORIZED, "secret-refused"));
        }

        let body = std::mem::replace(&mut call.body, Body::empty());
        let body = match body.read_up_to(MOST_SAID).await {
            Ok(body) => coerce::parse(&body).unwrap_or(Value::Null),
            Err(unread) => return Ok(unread),
        };
        let alias = body.get("alias").and_then(Value::as_str);
        let persona = PERSONAS.iter().find(|(name, ..)| Some(*name) == alias);
        let Some(&(alias, account, user)) = persona else {
            return Ok(refused(StatusCode::FORBIDDEN, "alias-refused"));
        };
        let place = match body.get("destination") {
            None => DESTINATIONS.first(),
            Some(said) => DESTINATIONS.iter().find(|(name, ..)| said == name),
        };
        let Some((_, site, page)) = place else {
            return Ok(refused(StatusCode::FORBIDDEN, "destination-refused"));
        };

        let Some(email) = ready(db, actors, user, account).await? else {
            return Ok(refused(StatusCode::CONFLICT, "not-ready"));
        };
        let one = Try {
            who: &format!("alias:{alias}"),
            from: &call.address(),
        };
        if let Some(refused) = self.attempts.one_more(db, one).await? {
            return Ok(unkept(refused));
        }

        let token = secrets::opaque("magic");
        let expires_at = self.lifetimes.drill_ends()?;
        let link = Link {
            id: &create_id("cmd"),
            user: Some(user),
            email: &email,
            token: &token,
            is_delivered: false,
            expires_at: &expires_at,
        };
        requests::keep(db, &link).await?;
        let link = format!("{site}{page}?token={token}");
        Ok(unkept(Answer::ok(
            json!({ "alias": alias, "link": link, "expiresAt": expires_at }),
        )))
    }
}

/// What a proxy says of the site is not asked.
fn is_from_site(call: &Call) -> bool {
    let is = |name, right| call.header(name).as_deref() == Some(right);
    is("origin", SITE) && is("host", SITE_HOST)
}

/// The address of somebody who may act for the account and may sign in with a link.
async fn ready(
    db: &Pool,
    actors: &Actors,
    user: &str,
    account: &str,
) -> Result<Option<String>, Failed> {
    let found = rows::all(db, WHO, &[Bind::Text(user)]).await?;
    let Some(found) = found.first() else {
        return Ok(None);
    };
    let ways = found["auth_methods"].as_array().ok_or_else(rows::unread)?;
    if found["status"] != "active" || !ways.iter().any(|way| way == BY_LINK) {
        return Ok(None);
    }
    let acts = actors.is_member(user, account).await;
    if !acts.map_err(|why| Failed(why.to_string()))? {
        return Ok(None);
    }
    let email = found["primary_email"].as_str().unwrap_or_default();
    Ok(Some(email.to_owned()))
}

/// What is answered where there is no such sign-in.
pub fn missing() -> Answer {
    refused(StatusCode::NOT_FOUND, "not-found")
}

fn refused(status: StatusCode, why: &str) -> Answer {
    unkept(Answer::new(status, json!({ "error": why })))
}

fn unkept(mut answer: Answer) -> Answer {
    let no_store = HeaderValue::from_static("no-store");
    answer.headers.push((header::CACHE_CONTROL, no_store));
    answer
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{CONTEXT, admission, changes, routes};
    use chase_sets_api_mounts::{Commits, Limits, Query};
    use http::{HeaderMap, HeaderName};
    use std::{collections::HashMap, sync::Arc, time::Duration};

    const SECRET: &str = "cs_stg_persona_fixture";

    /// What the route answers over a database that never does, in an environment and with what is sent.
    async fn told(
        environment: Option<&str>,
        verifier: &str,
        headers: &[(&'static str, &str)],
        body: &'static str,
    ) -> Result<Answer, Failed> {
        let limits = chase_sets_event_store::Limits {
            connections: 1,
            idle: Duration::ZERO,
            wait: Duration::from_millis(50),
            idle_transaction: None,
        };
        let pool = Pool::new("postgresql://nowhere.invalid/none", limits);
        let databases = [
            crate::NAME,
            routes::IDENTITY,
            changes::MARKETPLACE,
            admission::WAITLIST,
        ];
        let databases = databases.map(|name| (name, pool.clone()));
        let environment = environment.map(|name| (ENVIRONMENT, name.to_owned()));
        let settings = environment
            .into_iter()
            .chain([(VERIFIER, verifier.to_owned())]);
        let hosted = Hosted::new(
            HashMap::from(databases),
            settings.collect(),
            Arc::new(Limits::new(pool)),
        );
        let mut rules = CONTEXT.mount.rules.iter();
        let rule = rules.find(|rule| rule.path == PERSONA).unwrap();
        let headers = headers.iter().map(|(name, value)| {
            (
                HeaderName::from_static(name),
                HeaderValue::from_str(value).unwrap(),
            )
        });
        let call = Call {
            caller: None,
            params: rule.params(rule.path),
            query: Query::parse(None),
            headers: HeaderMap::from_iter(headers),
            body: Body::new(async move { Ok(body.into()) }),
            trace: None,
            commits: Commits::default(),
        };
        (CONTEXT.answers)(&hosted).answer(rule, call).await
    }

    const BEARER: &str = "Bearer cs_stg_persona_fixture";
    const RIGHT: [(&str, &str); 3] = [
        ("origin", SITE),
        ("host", SITE_HOST),
        ("authorization", BEARER),
    ];

    #[tokio::test]
    async fn only_staging_has_the_route_whatever_is_set() {
        let digest = secrets::hashed(SECRET);
        let body = r#"{"alias":"card-vault"}"#;
        for name in [
            Some("production"),
            Some("preview"),
            Some("test"),
            Some("Staging"),
            Some(""),
            None,
        ] {
            let told = told(name, &digest, &RIGHT, body).await.unwrap();
            assert_eq!(told, missing(), "{name:?}");
            assert_eq!(told.status, StatusCode::NOT_FOUND);
        }
        for wrong in ["", &digest[1..], &digest.to_uppercase()] {
            let told = told(Some(STAGING), wrong, &RIGHT, body).await;
            assert_eq!(told.unwrap(), missing());
        }
        // There it gets as far as the database, which is not there.
        assert!(told(Some(STAGING), &digest, &RIGHT, body).await.is_err());
    }

    #[tokio::test]
    async fn each_refusal_comes_in_its_order_and_before_the_database() {
        let digest = secrets::hashed(SECRET);
        let with = |name: &str, value: &'static str| {
            RIGHT.map(|(one, right)| (one, if one == name { value } else { right }))
        };
        let admin = DESTINATIONS[1].1;
        for (headers, body, status, why) in [
            (with("origin", admin), "{", 403, "origin-refused"),
            (with("origin", ""), "{", 403, "origin-refused"),
            (
                with("host", "marketplace.chasesets.com"),
                "{",
                403,
                "origin-refused",
            ),
            (with("authorization", ""), "{", 401, "secret-refused"),
            (
                with("authorization", "Bearer  "),
                "{",
                401,
                "secret-refused",
            ),
            (
                with("authorization", "bearer cs_stg_persona_fixture"),
                "{",
                401,
                "secret-refused",
            ),
            (
                with("authorization", "Bearer cs_stg_persona_other"),
                "{",
                401,
                "secret-refused",
            ),
            (RIGHT, "{", 403, "alias-refused"),
            (RIGHT, "null", 403, "alias-refused"),
            (RIGHT, "[]", 403, "alias-refused"),
            (
                RIGHT,
                r#"{"alias":"owner","destination":7}"#,
                403,
                "alias-refused",
            ),
            (
                RIGHT,
                r#"{"alias":"card-vault","destination":null}"#,
                403,
                "destination-refused",
            ),
            (
                RIGHT,
                r#"{"alias":"card-vault","destination":"public"}"#,
                403,
                "destination-refused",
            ),
        ] {
            let told = told(Some(STAGING), &digest, &headers, body).await.unwrap();
            assert_eq!(told.status, status, "{why} {body}");
            assert_eq!(told.body, json!({ "error": why }), "{body}");
            assert_eq!(told.headers, missing().headers);
        }
        // What the secret is looked at without is the space around it.
        let spaced = with("authorization", "Bearer   cs_stg_persona_fixture  ");
        let told = told(Some(STAGING), &digest, &spaced, "{}").await.unwrap();
        assert_eq!(told.body, json!({ "error": "alias-refused" }));
    }
}
