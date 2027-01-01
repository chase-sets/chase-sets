//! The grant an operator pairs the browser extension with: who may make one, which one is there, how it ends,
//! what the extension is to look at next, and the sets and products it saw. README.md lists the routes and
//! the database access they need.

mod grants;
#[cfg(test)]
mod incumbent_tests;
mod observer;
mod requests;
mod set_names;
mod set_products;
mod turn;

use chase_sets_api_mounts::{
    Access, Acting, Answer, Answering, Answers, Call, Context, Hosted, Limit, Limiter, Mount,
    PLATFORM_ADMIN, Refusals, Rule, Setting, Waits, origin,
};
use chase_sets_catalog_scope_sync_batch_runner::postgres::{SETTINGS, Settings};
use chase_sets_event_store::{Pool, room::changes_only_databases};
use http::{HeaderValue, Method, StatusCode, header};
use serde_json::json;
use std::{
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::sync::Semaphore;

/// The mount. Its rows are the Catalog's.
pub const NAME: &str = "operator-session";
const CATALOG: &str = "catalog";
const IDENTITY: &str = "identity";

const SESSION: &str = "/api/catalog/operator-session";
const GRANT: &str = "/api/catalog/operator-session/grant";
const OWN_GRANT: &str = "/api/public/catalog/operator-session/grant";
const CURRENT: &str = "/api/public/catalog/operator-session/observation-requests/current";

const SET_NAMES: &str =
    "/api/public/catalog/operator-session/scope-observations/tcgplayer-set-names";
const SET_PRODUCTS: &str =
    "/api/public/catalog/operator-session/catalog-observations/tcgplayer-sealed-products";

/// How long ago an operator may have signed in who changes something, in minutes.
const RECENT: f64 = 10.0;
const AT_ONCE: usize = 4;
const IN_ALL: Limit = Limit {
    max: 120,
    window_ms: 60_000,
    disabled: false,
};
const OF_ONE: Limit = Limit { max: 6, ..IN_ALL };

const NONE: Refusals = Refusals {
    signed_out: None,
    forbidden: None,
};

/// The handler refuses for itself, because no refusal may be kept either.
const fn operators(method: Method, path: &'static str) -> Rule {
    Rule {
        method,
        path,
        access: Access::Optional,
        refusals: NONE,
        waits: Waits::None,
    }
}

/// The extension calls it, with the grant itself.
const fn extensions(method: Method, path: &'static str) -> Rule {
    Rule {
        method,
        path,
        access: Access::Open,
        refusals: NONE,
        waits: Waits::None,
    }
}

/// The last is what an address is believed by.
const READ: [Setting; SETTINGS.len() + 1] = {
    let mut settings = [Setting {
        name: origin::TRUST_FORWARDED,
        is_needed: false,
    }; SETTINGS.len() + 1];
    let mut at = 0;
    while at < SETTINGS.len() {
        settings[at].name = SETTINGS[at];
        at += 1;
    }
    settings
};

pub static CONTEXT: Context = Context {
    mount: &Mount {
        name: NAME,
        rules: &[
            operators(Method::GET, SESSION),
            operators(Method::DELETE, SESSION),
            operators(Method::POST, GRANT),
            extensions(Method::DELETE, OWN_GRANT),
            extensions(Method::GET, CURRENT),
            extensions(Method::POST, SET_NAMES),
            extensions(Method::POST, SET_PRODUCTS),
        ],
        relayed: &[],
        projections: &[],
    },
    reads: &[CATALOG],
    settings: &READ,
    answers: |hosted| Arc::new(OperatorSession::new(hosted)),
};

struct OperatorSession {
    catalog: Pool,
    identity: Pool,
    trusts_forwarded: bool,
    in_all: Limiter,
    of_one: Limiter,
    places: Semaphore,
    /// By what an import may be asked for. None where a setting cannot be read, or where a request to a
    /// provider needs a permit: the TypeScript API then answers what the extension asks for and sends.
    imports: Option<Arc<Settings>>,
}

/// Why a request was not carried out, as its caller is told.
struct Refused(Answer);

impl Refused {
    fn told(status: StatusCode, code: &str) -> Self {
        Self(Answer::new(status, json!({ "code": code })))
    }

    fn limited(seconds: i64) -> Self {
        let Self(answer) = Self::told(StatusCode::TOO_MANY_REQUESTS, "rate-limited");
        Self(answer.retry_after(seconds))
    }

    fn no_grant() -> Self {
        Self::told(StatusCode::UNAUTHORIZED, "grant-invalid")
    }

    /// Whatever the database did not do, or may have done without saying so.
    fn unavailable(why: &str) -> Self {
        Self::later("custody-unavailable", why)
    }

    /// Identity could not say whether the caller operates the platform.
    fn no_authority(why: &str) -> Self {
        Self::later("authority-unavailable", why)
    }

    fn later(code: &str, why: &str) -> Self {
        tracing::warn!(
            r#type = "operator-session.unavailable",
            code,
            why,
            "An operator session request could not be carried out."
        );
        Self::told(StatusCode::SERVICE_UNAVAILABLE, code)
    }
}

impl OperatorSession {
    fn new(hosted: &Hosted) -> Self {
        Self {
            catalog: hosted.database(CATALOG),
            identity: hosted.database(IDENTITY),
            trusts_forwarded: origin::trusts_forwarded(|name| hosted.setting(name)),
            in_all: Limiter::new("operator-session", IN_ALL),
            of_one: Limiter::new("operator-session-grant", OF_ONE),
            places: Semaphore::new(AT_ONCE),
            imports: Settings::read(|name| hosted.setting(name).map(str::to_owned))
                .ok()
                .map(Arc::new),
        }
    }

    async fn handle(
        &self,
        rule: &Rule,
        call: Call,
        acting: Option<&Acting>,
    ) -> Result<Answer, Refused> {
        let grant = if rule.path == OWN_GRANT {
            let grant = grants::sent(&call).ok_or_else(Refused::no_grant)?;
            // Before the limits, so that what is refused here neither counts nor takes a place.
            grants::unended(&self.catalog, &grant).await?;
            Some(grant)
        } else {
            self.may(rule, &call, acting)?;
            None
        };
        if let Some(seconds) = self.in_all.limited_as_made(NAME) {
            return Err(Refused::limited(seconds));
        }
        let _place = self.places.try_acquire().map_err(|_| Refused::limited(1))?;
        let who = call.caller.zip(acting);
        if rule.method != Method::GET {
            nothing_in(call.body).await?;
        }
        let mut turn = turn::taken(&self.catalog, turn::GRANTS).await?;
        let work = async {
            match (rule.path, &rule.method, grant) {
                (SESSION, &Method::GET, _) => grants::told(&mut turn).await,
                (SESSION, ..) => grants::end(&mut turn).await,
                (_, _, Some(grant)) => grants::end_own(&mut turn, &grant, &self.of_one).await,
                _ => {
                    let (caller, acting) = who.ok_or_else(forbidden)?;
                    grants::make(&mut turn, &self.identity, &caller, acting).await
                }
            }
        };
        match work.await {
            // Only what is certainly stored is told.
            Ok(told) => {
                turn.commit().await.map_err(turn::lost)?;
                Ok(Answer::ok(told))
            }
            Err(refused) => {
                // One that cannot be rolled back goes with its connection.
                let _ = turn.rollback().await;
                Err(refused)
            }
        }
    }

    /// `operatorSessionAdminRoutes`: only operators of the platform, and for a change only from a page of
    /// this host, soon after they signed in.
    fn may(&self, rule: &Rule, call: &Call, acting: Option<&Acting>) -> Result<(), Refused> {
        let refused = |status, code, message| Err(Refused(Answer::error(status, code, message)));
        let caller = call.caller.as_ref();
        let Some(caller) = caller.filter(|caller| !caller.account_id.is_empty()) else {
            let (code, message) = ("authentication_required", "Authentication required.");
            return refused(StatusCode::UNAUTHORIZED, code, message);
        };
        let is_read = rule.method == Method::GET;
        let needed = if is_read {
            "catalog.view"
        } else {
            "catalog.manage"
        };
        let is_operator = acting.is_some_and(|acting| acting.role_key == PLATFORM_ADMIN);
        if !is_operator || !caller.may(needed) {
            let code = "authorization_forbidden";
            return refused(StatusCode::FORBIDDEN, code, "Forbidden.");
        }
        if is_read {
            return Ok(());
        }
        let own = origin::of(|name| call.header(name), self.trusts_forwarded);
        let is_ours = own.is_some() && call.header("origin") == own;
        if !is_ours || call.header("sec-fetch-site").as_deref() == Some("cross-site") {
            return Err(forbidden());
        }
        let since = SystemTime::now().duration_since(UNIX_EPOCH);
        let now = since.map_or(0, |since| since.as_millis() as i64);
        if !acting.is_some_and(|acting| acting.signed_in_within(RECENT, now)) {
            return Err(Refused::told(StatusCode::BAD_REQUEST, "step_up_required"));
        }
        Ok(())
    }
}

fn forbidden() -> Refused {
    Refused::told(StatusCode::FORBIDDEN, "forbidden")
}

/// `requireEmptyBody`
async fn nothing_in(body: chase_sets_api_mounts::Body) -> Result<(), Refused> {
    match tokio::time::timeout(turn::PATIENCE, body.read_up_to(0)).await {
        Ok(Ok(sent)) if sent.is_empty() => Ok(()),
        // No room to read a body at all is the host's to tell.
        Ok(Err(answer)) if answer.status == StatusCode::SERVICE_UNAVAILABLE => Err(Refused(answer)),
        Ok(_) => Err(Refused::told(StatusCode::BAD_REQUEST, "invalid-request")),
        Err(_) => Err(Refused::told(
            StatusCode::REQUEST_TIMEOUT,
            "request-timeout",
        )),
    }
}

impl Answers for OperatorSession {
    fn answer(self: Arc<Self>, rule: &'static Rule, call: Call) -> Answering {
        self.answer_acting(rule, call, None)
    }

    /// Whoever asks what to look at next is given it, and nobody else for some minutes.
    fn stores(&self, rule: &Rule) -> bool {
        rule.path == CURRENT
    }

    fn answer_acting(
        self: Arc<Self>,
        rule: &'static Rule,
        call: Call,
        acting: Option<Acting>,
    ) -> Answering {
        Box::pin(async move {
            let answered = match (rule.path, &self.imports) {
                (CURRENT, Some(imports)) => self.current(call, imports).await,
                (SET_NAMES, Some(imports)) => self.set_names(call, imports).await,
                (SET_PRODUCTS, Some(imports)) => {
                    match self.ends_sealed(set_products::ended(&call)).await {
                        Ok(false) => self.set_products(call, imports).await,
                        Ok(true) => {
                            changes_only_databases();
                            return Ok(Answer::relayed());
                        }
                        Err(refused) => Err(refused),
                    }
                }
                (CURRENT | SET_NAMES | SET_PRODUCTS, None) => {
                    changes_only_databases();
                    return Ok(Answer::relayed());
                }
                _ => self.handle(rule, call, acting.as_ref()).await,
            };
            let mut answer = answered.unwrap_or_else(|Refused(answer)| answer);
            let no_store = HeaderValue::from_static("no-store");
            answer.headers.push((header::CACHE_CONTROL, no_store));
            Ok(answer)
        })
    }
}
