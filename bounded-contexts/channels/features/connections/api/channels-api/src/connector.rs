//! How a seller's browser extension is paired with a connection and is given its access: `routes.ts` of the
//! connector feed. It is a mount of its own, so that a host answers it only where it is named. README.md says what
//! the extension relies on.
//!
//! Every answer is one the extension knows. It deletes its access when it reads that this is no good, so only a
//! token with nothing to end is told so, and a database that does not answer is `unavailable`.

mod basis;
#[cfg(test)]
mod claiming_tests;
mod claims;
pub(crate) mod evidence;
mod grants;
mod history;
#[cfg(test)]
mod incumbent_tests;
mod ingest;
mod pairings;
pub(crate) mod policy;
mod report;
mod runs;
mod said;
mod skus;
mod taken;
mod work;

use crate::{
    NAME as CHANNELS,
    configuration::Which,
    routes::{PROJECTIONS, change, read},
    safe,
};
use chase_sets_api_mounts::{
    Access, Acting, Answer, Answering, Answers, Asked, Body, Call, Caller, Context, Failed, Hosted,
    LARGEST_BODY, Mount, Refusals, Relayed, Rule, Setting, Waits,
    rows::{self, Bind},
};
use chase_sets_auth_request_actor::Unresolved;
use chase_sets_auth_request_actor::oauth::{ACCESS_LASTS, CODE_LASTS, Lifetimes, REFRESH_LASTS};
use chase_sets_event_store::{DbError, Pool, Session, StoreError, now, room::Most};
use http::{HeaderValue, Method, StatusCode, header};
use serde_json::{Value, json};
use std::sync::Arc;
use url::Url;

/// The mount. Its rows are Channels' and Auth's, and what a SKU is goes to Inventory.
pub const NAME: &str = "channel-connector";
const AUTH: &str = "auth";
const INVENTORY: &str = "inventory";

const PAIRING: &str = "/api/channels/connections/{id}/connector-pairing";
const CODE: &str = "/api/channels/connections/{id}/connector-pairing/code";
const UNPAIR: &str = "/api/channels/connections/{id}/connector-pairing/unpair";
const REGISTER: &str = "/channel-connector/oauth/register";
const AUTHORIZE: &str = "/channel-connector/oauth/authorize";
const TOKEN: &str = "/channel-connector/oauth/token";
const REVOKE: &str = "/channel-connector/oauth/revoke";
const CLAIM: &str = "/channel-connector/oauth/connections/{id}/claim";
const INGEST: &str = "/channel-connector/oauth/connections/{id}/ingest";
const REPORT: &str = "/channel-connector/oauth/connections/{id}/report";
const PACE: &str = "/channel-connector/oauth/tcgplayer-staged-import-dispatch-policy";

/// The extension waits half a minute for tokens, and a lock nearly as long as that.
const BRIEFLY: &str = "SET LOCAL lock_timeout = '20s'; SET LOCAL statement_timeout = '20s'";

const AUDIT: &str = "INSERT INTO channel_connector_audit
    (request_id, connection_id, pairing_id, route, outcome, reason, occurred_at) VALUES ($1,$2,$3,$4,$5,$6,$7::timestamptz)";

const ACCEPTED: &str = "accepted";

/// Every refusal is told here, because each request is noted.
const fn rule(method: Method, path: &'static str, access: Access, waits: Waits) -> Rule {
    Rule {
        method,
        path,
        access,
        refusals: Refusals {
            signed_out: None,
            forbidden: None,
        },
        waits,
    }
}

const fn setting(name: &'static str) -> Setting {
    Setting {
        name,
        is_needed: false,
    }
}

pub static CONTEXT: Context = Context {
    mount: &Mount {
        name: NAME,
        rules: &[
            rule(Method::GET, PAIRING, Access::Optional, Waits::All),
            rule(Method::POST, CODE, Access::Optional, Waits::None),
            rule(Method::POST, UNPAIR, Access::Optional, Waits::None),
            rule(Method::POST, REGISTER, Access::Open, Waits::None),
            rule(Method::GET, AUTHORIZE, Access::Optional, Waits::None),
            rule(Method::POST, TOKEN, Access::Open, Waits::None),
            rule(Method::POST, REVOKE, Access::Open, Waits::None),
            rule(Method::GET, PACE, Access::Open, Waits::None),
            rule(Method::POST, CLAIM, Access::Open, Waits::None),
            rule(Method::POST, INGEST, Access::Open, Waits::None),
            rule(Method::POST, REPORT, Access::Open, Waits::None),
        ],
        // It is refused, which no handler of a `GET` can tell from one.
        relayed: &[
            Relayed {
                method: Method::HEAD,
                path: AUTHORIZE,
                asked: None,
            },
            // An export of a large shop is tens of megabytes.
            Relayed {
                method: Method::POST,
                path: INGEST,
                asked: Some(Asked::Larger(Most::fixed(LARGEST_BODY))),
            },
            // So is what became of very many changes.
            Relayed {
                method: Method::POST,
                path: REPORT,
                asked: Some(Asked::Larger(Most::fixed(LARGEST_BODY))),
            },
        ],
        projections: PROJECTIONS,
    },
    reads: &[CHANNELS, AUTH, INVENTORY],
    settings: &[
        setting(ACCESS_LASTS),
        setting(REFRESH_LASTS),
        setting(CODE_LASTS),
    ],
    answers: |hosted| Arc::new(Connector::new(hosted)),
};

/// Why a request is refused: the codes of `ConnectorPairingError` and `ConnectorOAuthError`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Refusal {
    InvalidRequest,
    /// The extension's access is no good, and it deletes it.
    InvalidCredential,
    NotAllowed,
    /// Anything that went wrong here. What was asked may have been done.
    Unavailable,
    NotFound,
    Expired,
    Conflict,
    /// `conflict`, of a seller who has given a code for more than one connection.
    Ambiguous,
}

impl Refusal {
    fn code(self) -> &'static str {
        match self {
            Self::InvalidRequest => "invalid-request",
            Self::InvalidCredential => "invalid-credential",
            Self::NotAllowed => "authorization-refused",
            Self::Unavailable => "unavailable",
            Self::NotFound => "connection-not-found",
            Self::Expired => "pairing-expired",
            Self::Conflict | Self::Ambiguous => "conflict",
        }
    }

    /// `safeError`
    fn answer(self) -> Answer {
        let status = match self {
            Self::InvalidRequest | Self::InvalidCredential | Self::Expired => {
                StatusCode::BAD_REQUEST
            }
            Self::NotAllowed => StatusCode::FORBIDDEN,
            Self::Unavailable => StatusCode::SERVICE_UNAVAILABLE,
            Self::NotFound => StatusCode::NOT_FOUND,
            Self::Conflict | Self::Ambiguous => StatusCode::CONFLICT,
        };
        Answer::new(status, json!({ "error": self.code() }))
    }

    /// What the extension's window is told of it, or none where it is not sent back at all.
    fn told_there(self) -> Option<&'static str> {
        match self {
            Self::NotAllowed => Some("authorization_refused"),
            Self::Ambiguous => Some("pairing_code_ambiguous"),
            Self::InvalidCredential | Self::Expired | Self::Conflict => {
                Some("pairing_code_missing")
            }
            Self::InvalidRequest | Self::Unavailable | Self::NotFound => None,
        }
    }
}

/// The extension is not told what went wrong, so the log is. What is said here never holds a value from a request or a
/// row.
fn unavailable(why: impl std::fmt::Display) -> Refusal {
    tracing::warn!(
        r#type = "channel-connector.failed",
        %why,
        "Something an extension asked for failed."
    );
    Refusal::Unavailable
}

impl From<DbError> for Refusal {
    fn from(why: DbError) -> Self {
        unavailable(why)
    }
}

impl From<StoreError> for Refusal {
    fn from(why: StoreError) -> Self {
        unavailable(why)
    }
}

impl From<Failed> for Refusal {
    fn from(why: Failed) -> Self {
        unavailable(why)
    }
}

impl From<Unresolved> for Refusal {
    fn from(why: Unresolved) -> Self {
        unavailable(why)
    }
}

/// Commits what was done, or rolls back what was not.
async fn finish<T, E: From<DbError>>(mut db: Session, done: Result<T, E>) -> Result<T, E> {
    match done {
        Ok(done) => {
            db.commit().await?;
            Ok(done)
        }
        Err(refusal) => {
            // One that cannot roll back is closed, which does.
            let _ = db.rollback().await;
            Err(refusal)
        }
    }
}

/// Which connection and pairing a request turned out to be about, for its note.
#[derive(Debug, Default, Eq, PartialEq)]
struct Identity {
    connection: Option<String>,
    pairing: Option<String>,
}

impl Identity {
    fn is(&mut self, connection: &str, pairing: Option<&str>) {
        self.connection = Some(connection.to_owned());
        self.pairing = pairing.map(str::to_owned);
    }
}

/// A person who may change the connections of an account, if they are still of it.
struct Seller {
    user: String,
    account: String,
    signed_in_at: Option<String>,
}

impl Seller {
    /// `seller`: neither an agent nor a guest is one.
    fn of(caller: Option<&Caller>, acting: Option<&Acting>) -> Result<Self, Refusal> {
        let (caller, acting) = caller.zip(acting).ok_or(Refusal::NotAllowed)?;
        let is_person = acting.grant_id.is_none() && acting.role_key != "guest-buyer";
        if !is_person || !caller.may("channels.manage") {
            return Err(Refusal::NotAllowed);
        }
        Ok(Self {
            user: caller.user_id.clone(),
            account: caller.account_id.clone(),
            signed_in_at: acting.signed_in_at.clone(),
        })
    }
}

struct Connector {
    db: Pool,
    auth: Pool,
    inventory: Pool,
    lifetimes: Option<Lifetimes>,
}

/// An answer, and what its note says of it.
type Told = (Answer, &'static str);

/// What was asked was done.
fn done(value: Value) -> Told {
    (Answer::ok(value), ACCEPTED)
}

impl Connector {
    fn new(hosted: &Hosted) -> Self {
        Self {
            db: hosted.database(CHANNELS),
            auth: hosted.database(AUTH),
            inventory: hosted.database(INVENTORY),
            lifetimes: Lifetimes::of(|name| hosted.setting(name)),
        }
    }

    /// The TypeScript API does not start with a setting it cannot read.
    fn lifetimes(&self) -> Result<Lifetimes, Refusal> {
        self.lifetimes
            .ok_or_else(|| unavailable("how long an access lasts cannot be read"))
    }

    async fn handle(
        &self,
        rule: &Rule,
        call: Call,
        acting: Option<Acting>,
    ) -> Result<Answer, Failed> {
        if rule.path == CLAIM {
            return Ok(self.claim(call).await);
        }
        if rule.path == INGEST {
            return Ok(self.ingest(call).await);
        }
        if rule.path == REPORT {
            return Ok(self.report(call).await);
        }
        let mut identity = Identity::default();
        if rule.path == PACE {
            let authorization = call.header("authorization");
            let (answer, reason) = self
                .pace(authorization.as_deref(), call.query.raw(), &mut identity)
                .await;
            let noted = self.note(noted(rule), &identity, reason).await;
            return Ok(noted.map_or_else(|_| policy::unavailable().0, |()| answer));
        }
        let acting = acting.as_ref();
        let told = match rule.path {
            AUTHORIZE => {
                let caller = call.caller.as_ref();
                self.authorized(call.query.raw(), caller, acting, &mut identity)
                    .await
            }
            PAIRING | CODE | UNPAIR => {
                // As the rest of the channels' API refuses, before what a person may do here is looked at.
                let asks = match rule.method == Method::GET {
                    true => read(PAIRING, Waits::None),
                    false => change(Method::POST, PAIRING),
                };
                match asks.refuse(call.caller.as_ref()) {
                    Some(refused) => Ok((refused, Refusal::NotAllowed.code())),
                    None => self.of_seller(rule, call, acting, &mut identity).await,
                }
            }
            _ => self.of_extension(rule, call.body, &mut identity).await,
        };
        let (answer, reason) = told.unwrap_or_else(|refusal| (refusal.answer(), refusal.code()));
        self.note(noted(rule), &identity, reason).await?;
        Ok(answer)
    }

    async fn of_seller(
        &self,
        rule: &Rule,
        call: Call,
        acting: Option<&Acting>,
        identity: &mut Identity,
    ) -> Result<Told, Refusal> {
        let seller = Seller::of(call.caller.as_ref(), acting)?;
        let which = Which {
            account: &seller.account,
            id: call.params.get("id"),
        };
        if rule.path == PAIRING {
            return Ok(done(self.detail(which, identity).await?));
        }
        let sent = said::body(call.body).await?;
        if rule.path == CODE {
            let sent = said::record(sent, &["keepPaired"])?;
            let keeps = match sent.get("keepPaired") {
                None => false,
                Some(Value::Bool(true)) => true,
                Some(_) => return Err(Refusal::InvalidRequest),
            };
            let code = self.create(which, &seller, keeps, identity).await?;
            return Ok(done(code));
        }
        let sent = said::record(sent, &["pairingId", "revision"])?;
        let revision = sent.get("revision").and_then(Value::as_f64).and_then(safe);
        let revision = revision.filter(|revision| *revision >= 1);
        let revision = revision.ok_or(Refusal::InvalidRequest)?;
        let pairing = said::string(&sent, "pairingId")?;
        self.unpair(which, &seller, (pairing, revision), identity)
            .await?;
        Ok(done(json!({ "state": "unpaired" })))
    }

    async fn of_extension(
        &self,
        rule: &Rule,
        body: Body,
        identity: &mut Identity,
    ) -> Result<Told, Refusal> {
        let sent = said::body(body).await?;
        Ok(done(match rule.path {
            REGISTER => grants::register(&self.auth, sent).await?,
            TOKEN => self.exchange(sent, identity).await?,
            REVOKE => {
                let sent = said::record(sent, &["token"])?;
                self.revoke(said::string(&sent, "token")?, identity).await?;
                json!({ "revoked": true })
            }
            _ => return Err(Refusal::Unavailable),
        }))
    }

    /// `GET /authorize`: the seller's browser comes here from the extension and is sent back to it, with a code or
    /// with why there is none. One that is not known to be ours is sent nowhere.
    async fn authorized(
        &self,
        query: &str,
        caller: Option<&Caller>,
        acting: Option<&Acting>,
        identity: &mut Identity,
    ) -> Result<Told, Refusal> {
        let asked = said::asked(query)?;
        grants::validate(&self.auth, &asked).await?;
        let code = match Seller::of(caller, acting) {
            Ok(seller) => self.authorize(&asked, &seller, identity).await,
            Err(refusal) => Err(refusal),
        };
        let (fields, reason) = match &code {
            Ok(code) => (vec![("code", &**code), ("state", &*asked.state)], ACCEPTED),
            Err(refusal) => {
                let why = refusal.told_there().ok_or(*refusal)?;
                let fields = vec![
                    ("error", "access_denied"),
                    ("state", &*asked.state),
                    ("error_description", why),
                ];
                (fields, refusal.code())
            }
        };
        Ok((sent_back(&asked.redirect, &fields)?, reason))
    }

    /// `recordConnectorAudit`: one row for each request. Without it the request is no success, whatever came of it.
    async fn note(&self, route: &str, identity: &Identity, reason: &str) -> Result<(), Failed> {
        let connection = identity.connection.as_deref();
        if reason == Refusal::Unavailable.code() {
            tracing::warn!(
                r#type = "channel-connector.unavailable",
                route,
                connection,
                "An extension was answered as unavailable."
            );
        }
        let noted = self.noted(route, identity, reason).await;
        if let Err(why) = &noted {
            tracing::warn!(
                r#type = "channel-connector.not-noted",
                %why,
                route,
                connection,
                "What an extension asked for was not noted."
            );
        }
        noted
    }

    async fn noted(&self, route: &str, identity: &Identity, reason: &str) -> Result<(), Failed> {
        let (id, at) = (grants::uuid()?, now());
        let outcome = match reason {
            ACCEPTED => ACCEPTED,
            _ => "refused",
        };
        let binds = [
            Bind::Text(&id),
            Bind::Maybe(identity.connection.as_deref()),
            Bind::Maybe(identity.pairing.as_deref()),
            Bind::Text(route),
            Bind::Text(outcome),
            Bind::Text(reason),
            Bind::Text(&at),
        ];
        rows::all(&self.db, AUDIT, &binds).await?;
        Ok(())
    }
}

/// `ConnectorAuditRoute`
fn noted(rule: &Rule) -> &'static str {
    match rule.path {
        PAIRING => "pairing-read",
        CODE => "pairing-create",
        UNPAIR => "unpair",
        REGISTER => "register",
        AUTHORIZE => "authorize",
        TOKEN => "token",
        PACE => "tcgplayer-staged-import-dispatch-policy",
        _ => "revoke",
    }
}

/// `c.redirect` to an address of ours with these fields.
fn sent_back(redirect: &str, fields: &[(&str, &str)]) -> Result<Answer, Failed> {
    let mut place = Url::parse(redirect).map_err(|_| rows::unread())?;
    place.query_pairs_mut().extend_pairs(fields);
    let place = HeaderValue::from_str(place.as_str()).map_err(|_| rows::unread())?;
    let mut answer = Answer::text(StatusCode::FOUND, "");
    answer.headers.push((header::LOCATION, place));
    Ok(answer)
}

impl Answers for Connector {
    /// A pairing that is over is closed when it is looked at, a grant is made by a `GET`, and both are noted.
    fn stores(&self, rule: &Rule) -> bool {
        rule.method == Method::GET
    }

    fn always(&self, _: &Rule) -> &'static [(&'static str, &'static str)] {
        &[("cache-control", "no-store")]
    }

    fn answer(self: Arc<Self>, rule: &'static Rule, call: Call) -> Answering {
        self.answer_acting(rule, call, None)
    }

    fn answer_acting(
        self: Arc<Self>,
        rule: &'static Rule,
        call: Call,
        acting: Option<Acting>,
    ) -> Answering {
        Box::pin(async move { self.handle(rule, call, acting).await })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn acting(role: &str, grant: Option<&str>) -> Acting {
        Acting {
            membership_id: "mem_1".into(),
            role_key: role.into(),
            session_id: Some("ses_1".into()),
            withheld: Vec::new(),
            grant_id: grant.map(str::to_owned),
            signed_in_at: None,
            scopes: None,
        }
    }

    #[test]
    fn only_a_person_who_may_change_connections_is_a_seller() {
        let caller = |permissions: &[&'static str]| Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions: permissions.to_vec(),
        };
        let may = caller(&["channels.view", "channels.manage"]);
        let of =
            |caller: Option<&Caller>, acting: Option<&Acting>| Seller::of(caller, acting).is_ok();
        assert!(of(Some(&may), Some(&acting("owner", None))));
        assert!(!of(Some(&may), Some(&acting("owner", Some("lpa_1")))));
        assert!(!of(Some(&may), Some(&acting("guest-buyer", None))));
        assert!(!of(
            Some(&caller(&["channels.view"])),
            Some(&acting("owner", None))
        ));
        assert!(!of(None, None));
    }

    /// The extension deletes its access on this one word.
    #[test]
    fn what_goes_wrong_here_never_reads_as_bad_access() {
        for refusal in [
            Refusal::from(DbError::Unavailable),
            Refusal::from(DbError::Lost),
            Refusal::from(StoreError::Conflict),
            Refusal::from(Failed("odd".into())),
        ] {
            let answer = refusal.answer();
            assert_eq!(answer.status, StatusCode::SERVICE_UNAVAILABLE);
            assert_eq!(answer.body, json!({ "error": "unavailable" }));
            assert_eq!(refusal.told_there(), None);
        }
    }

    #[test]
    fn a_browser_is_sent_back_with_what_came_of_it() {
        let fields = [("code", "cc_code_1"), ("state", "a+b&c")];
        let answer = sent_back(grants::REDIRECTS[0], &fields).unwrap();
        assert_eq!(answer.status, StatusCode::FOUND);
        let place = format!("{}?code=cc_code_1&state=a%2Bb%26c", grants::REDIRECTS[0]);
        assert_eq!(answer.headers, [(header::LOCATION, place.parse().unwrap())]);
    }
}
