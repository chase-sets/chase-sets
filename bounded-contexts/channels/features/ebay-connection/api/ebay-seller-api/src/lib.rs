//! What a seller does with their eBay connection: the routes of `ebay-connection/api/route.ts`, for the platform
//! API's native host. README.md lists them, and those left to the TypeScript.

mod connecting;
mod connection;
#[cfg(test)]
mod incumbent_tests;
mod labels;
mod listings;
mod matches;
mod missing;
mod photos;
mod sales;
mod settings;
mod setup;
mod setup_lists;
mod signing_in;
mod stock;

pub use settings::Settings;

use chase_sets_api_mounts::{
    Access, Answer, Answering, Answers, Body, Call, Caller, Commits, Context as Mounted, Failed,
    Hosted, Mount, Refusals, Rule, Setting, Waits, coerce,
};
use chase_sets_channels_api::for_ebay::Stop as Unopened;
use chase_sets_channels_ebay::{
    Custody,
    postgres::{Credential, Grant, Ungranted, granted},
};
use chase_sets_channels_ebay_listing_check_runner::{
    Refusal,
    postgres::{
        self as checks,
        state::{Standing, standing},
    },
};
use chase_sets_event_store::{Client, Pool, Session, Trace, room::changes_only_databases};
use chase_sets_inventory_api::for_ebay::{Places, Slabs};
use chase_sets_marketplace_public_gallery::{self as gallery, Base};
use chase_sets_projection_runner::postgres::{Audit, Error, Handler, append::Context};
use chrono::{DateTime, Utc};
use http::{HeaderValue, Method, StatusCode, header};
use serde_json::{Value, json};
use std::sync::Arc;

/// The mount. Its rows are in the database of Channels.
pub const NAME: &str = "ebay-sellers";
const CHANNELS: &str = "channels";
/// What a seller has in stock.
const INVENTORY: &str = Slabs::READS[0];
/// Where a seller's listings have their photos.
const MARKETPLACE: &str = Slabs::READS[1];

const CONSENT: &str = "/api/channels/ebay/consent";
const START: &str = "/api/channels/ebay/start";
const CALLBACK: &str = "/api/channels/ebay/callback";
const DECLINED: &str = "/api/channels/ebay/declined";
const MISSING: &str = "/api/channels/ebay/missing-cards";
const CONNECTION: &str = "/api/channels/ebay/connections/{id}";
const CHECKED: &str = "/api/channels/ebay/connections/{id}/orders/checked";
const LABELS: &str = "/api/channels/ebay/connections/{id}/listing-labels";
const MATCHES: &str = "/api/channels/ebay/connections/{id}/listing-matches";
const LISTINGS: &str = "/api/channels/ebay/connections/{id}/new-listings";
const STOCK: &str = "/api/channels/ebay/connections/{id}/listing-stock";
const PHOTOS: &str = "/api/channels/ebay/connections/{id}/listing-photos";
const SETUP: &str = "/api/channels/ebay/connections/{id}/setup";

const VIEW: &str = "channels.view";
const MANAGE: &str = "channels.manage";
/// What puts a listing back on sale takes besides.
const LISTS: &str = "listings.manage";
/// What bringing a card along takes besides.
const STOCKS: [&str; 2] = ["inventory.manage", LISTS];

/// A refusal of everything under `/api/channels` says no more than its code, twice.
const fn rule(method: Method, path: &'static str, permission: &'static str, waits: Waits) -> Rule {
    Rule {
        method,
        path,
        access: Access::Permission(permission),
        refusals: Refusals {
            signed_out: Some("authentication_required"),
            forbidden: Some("authorization_forbidden"),
        },
        waits,
    }
}

const fn optional(name: &'static str) -> Setting {
    Setting {
        name,
        is_needed: false,
    }
}

pub static CONTEXT: Mounted = Mounted {
    mount: &Mount {
        name: NAME,
        rules: &[
            rule(Method::GET, CONSENT, VIEW, Waits::All),
            rule(Method::GET, MISSING, VIEW, Waits::All),
            rule(Method::GET, CONNECTION, VIEW, Waits::All),
            rule(Method::GET, MATCHES, VIEW, Waits::All),
            rule(Method::GET, LISTINGS, VIEW, Waits::All),
            rule(Method::GET, STOCK, VIEW, Waits::All),
            rule(Method::GET, PHOTOS, VIEW, Waits::All),
            rule(Method::GET, LABELS, VIEW, Waits::All),
            rule(Method::GET, SETUP, VIEW, Waits::All),
            rule(Method::POST, START, MANAGE, Waits::None),
            rule(Method::POST, CALLBACK, MANAGE, Waits::None),
            rule(Method::POST, DECLINED, MANAGE, Waits::None),
            rule(Method::POST, MISSING, MANAGE, Waits::None),
            rule(Method::POST, CHECKED, MANAGE, Waits::None),
            rule(Method::POST, MATCHES, MANAGE, Waits::None),
            rule(Method::POST, LISTINGS, MANAGE, Waits::None),
            rule(Method::POST, STOCK, MANAGE, Waits::None),
            rule(Method::POST, PHOTOS, MANAGE, Waits::None),
            rule(Method::POST, LABELS, MANAGE, Waits::None),
            rule(Method::POST, SETUP, MANAGE, Waits::None),
        ],
        relayed: &[],
        projections: chase_sets_channels_api::PROJECTIONS,
    },
    reads: &[CHANNELS, INVENTORY, MARKETPLACE],
    settings: &[
        optional(settings::CLIENT_ID),
        optional(settings::CLIENT_SECRET),
        optional(settings::RU_NAME),
        optional(settings::PRODUCTION),
        optional(settings::ENVIRONMENT),
        optional(settings::KEYRING),
        optional(settings::STAND_IN),
        optional(settings::LABELS),
        optional(settings::STOCK),
        optional(settings::PHOTOS),
        optional(gallery::PROFILE),
        optional(gallery::PHOTO_BASE),
        optional(gallery::PHOTO_STORAGE),
        optional(gallery::CATALOG_BASE),
    ],
    answers: |hosted| Arc::new(Sellers::new(hosted)),
};

/// Why a request came to nothing. What it did in the database is undone.
enum Stop {
    /// The code its caller is told.
    Refused(&'static str),
    /// The caller is told nothing of it.
    Failed(Failed),
    /// Only the TypeScript API can tell what was sent. Nothing was stored.
    Left,
}

impl From<Failed> for Stop {
    fn from(why: Failed) -> Self {
        Self::Failed(why)
    }
}

const UNAVAILABLE: Stop = Stop::Refused("unavailable");
const INVALID: Stop = Stop::Refused("invalid-request");
/// The connection, or what was allowed for it, is no longer what the seller goes by.
const STALE: &str = "stale-authorization";

struct Sellers {
    channels: Pool,
    marketplace: Pool,
    /// Where photos are served from. Without it no listing has one.
    photos: Option<Base>,
    /// The graded cards in stock.
    slabs: Slabs,
    /// Where a seller keeps them.
    places: Places,
    custody: Arc<Custody>,
    settings: settings::Rest,
}

impl Sellers {
    /// # Panics
    /// On settings the host did not look at before, which it does when it starts.
    fn new(hosted: &Hosted) -> Self {
        let settings = Settings::read(|name| hosted.setting(name));
        let settings = settings.unwrap_or_else(|(name, why)| panic!("{name} {why}"));
        Self {
            channels: hosted.database(CHANNELS),
            marketplace: hosted.database(MARKETPLACE),
            photos: Base::configured(|name| hosted.setting(name)),
            slabs: Slabs::new(hosted),
            places: Places::new(hosted),
            custody: Arc::new(settings.custody),
            settings: settings.rest,
        }
    }

    /// Whether sellers can sign in at eBay here (`service.enabled`).
    fn is_enabled(&self) -> bool {
        self.custody.ebay.is_some()
    }

    async fn handle(&self, rule: &Rule, call: Call) -> Result<Answer, Stop> {
        if rule.path == CONSENT {
            return Ok(signing_in::consent(&self.custody, &call.query));
        }
        let caller = call.signed_in()?.clone();
        let of = Of {
            account: caller.account_id.clone(),
            connection: match rule.path {
                START | CALLBACK | DECLINED | MISSING => String::new(),
                _ => call.params.get("id").to_owned(),
            },
        };
        let told = match (rule.path, &rule.method) {
            (CONNECTION, _) => connection::shown(self, of, caller.may(sales::VIEW)).await?,
            (MISSING, &Method::GET) if caller.may(MANAGE) => {
                missing::shown(&self.channels, of.account).await?
            }
            (SETUP, &Method::GET) => setup::shown(self, of).await?,
            (LABELS, &Method::GET) if caller.may(MANAGE) => labels::shown(self, of).await?,
            (MATCHES, &Method::GET) if caller.may(MANAGE) => matches::shown(self, of).await?,
            (LISTINGS, &Method::GET) if caller.may(MANAGE) => listings::shown(self, of).await?,
            (STOCK, &Method::GET) if caller.may(MANAGE) => stock::shown(self, of).await?,
            (PHOTOS, &Method::GET) if caller.may(MANAGE) => {
                photos::shown(self, of, &call.query).await?
            }
            (MISSING, &Method::POST) if caller.may(LISTS) => {
                let sent = sent(call.body).await?;
                missing::confirmed(self, of, &sent).await?
            }
            (CHECKED, _) if caller.may(sales::VIEW) && caller.may(sales::MANAGE) => {
                let sent = sent(call.body).await?;
                sales::checked(self, of, &sent).await?
            }
            (LABELS, &Method::POST) => {
                let sent = sent(call.body).await?;
                labels::changed(self, of, &caller, &sent).await?
            }
            (MATCHES | SETUP | CALLBACK, &Method::POST) => {
                let by = By {
                    caller: &caller,
                    trace: call.trace,
                    commits: &call.commits,
                };
                let sent = sent(call.body).await?;
                match rule.path {
                    MATCHES => matches::changed(self, of, &by, &sent).await?,
                    CALLBACK => connecting::called_back(self, of.account, &by, &sent).await?,
                    _ => setup::changed(self, of, &by, &sent).await?,
                }
            }
            (LISTINGS, &Method::POST) => {
                let sent = sent(call.body).await?;
                listings::changed(self, of, &caller, &sent).await?
            }
            (STOCK | PHOTOS, &Method::POST) if STOCKS.iter().all(|may| caller.may(may)) => {
                let by = By {
                    caller: &caller,
                    trace: call.trace,
                    commits: &call.commits,
                };
                let sent = sent(call.body).await?;
                match rule.path {
                    STOCK => stock::changed(self, of, &by, &sent).await?,
                    _ => photos::changed(self, of, &by, &sent).await?,
                }
            }
            (START, _) => {
                let sent = sent(call.body).await?;
                signing_in::started(self, of.account, &sent).await?
            }
            (DECLINED, _) => {
                let sent = sent(call.body).await?;
                signing_in::declined(self, of.account, &sent).await?
            }
            _ => {
                let code = "authorization_forbidden";
                return Ok(Answer::refused(StatusCode::FORBIDDEN, code, None));
            }
        };
        Ok(Answer::ok(told))
    }
}

/// A connection, and who asks about it (`Target`).
#[derive(Clone)]
struct Of {
    account: String,
    connection: String,
}

/// Who changes something that events tell of, and where those are noted.
struct By<'a> {
    caller: &'a Caller,
    trace: Option<Trace>,
    commits: &'a Commits,
}

impl By<'_> {
    /// `authorityOf`
    fn authority(&self) -> Value {
        json!({ "tenantId": self.caller.tenant_id, "userId": self.caller.user_id })
    }

    /// What an event of this request says of who made it.
    fn made(&self, account: &str) -> Context {
        let trace = self.trace.as_ref();
        Context {
            audit: Audit {
                performed_by_user_id: self.caller.user_id.clone(),
                for_account_id: account.to_owned(),
                tenant_id: self.caller.tenant_id.clone(),
            },
            trace_id: trace.map(|trace| trace.trace_id.clone()),
            span_id: trace.and_then(|trace| trace.span_id.clone()),
            parent_span_id: trace.and_then(|trace| trace.parent_span_id.clone()),
            trace_state: trace.and_then(|trace| trace.trace_state.clone()),
        }
    }

    /// What the worker's events will say of who asked.
    fn context(&self, account: &str) -> Value {
        let user = &self.caller.user_id;
        let audit = json!({ "performedByUserId": user, "forAccountId": account });
        json!({ "tenantId": self.caller.tenant_id, "audit": audit })
    }

    /// The same with the trace of this request, as the renewals of a credential keep it.
    fn traced(&self, account: &str) -> Value {
        let mut context = self.context(account);
        if let Some(trace) = &self.trace {
            let said = [
                ("traceId", Some(&trace.trace_id)),
                ("spanId", trace.span_id.as_ref()),
                ("parentSpanId", trace.parent_span_id.as_ref()),
                ("traceState", trace.trace_state.as_ref()),
            ];
            let said = said.into_iter();
            let said = said.filter_map(|(name, value)| Some((name.to_owned(), json!(value?))));
            context["trace"] = Value::Object(said.collect());
        }
        context
    }
}

/// What a body says. One that this host reads no JSON in is left to the TypeScript API.
async fn sent(body: Body) -> Result<Value, Stop> {
    // One that is too large or broke off is a failure like any other there.
    let bytes = body.read().await.map_err(|_| UNAVAILABLE)?;
    coerce::parse(&bytes).ok_or(Stop::Left)
}

/// The members of an object that has these and no other.
fn closed<'a, const N: usize>(value: &'a Value, names: [&str; N]) -> Option<[&'a Value; N]> {
    let value = value.as_object().filter(|value| value.len() == N)?;
    let found: Option<Vec<_>> = names.iter().map(|name| value.get(*name)).collect();
    found?.try_into().ok()
}

/// The digest something a seller was shown goes by.
fn token(value: &Value) -> Option<String> {
    let is_digit = |it: u8| matches!(it, b'0'..=b'9' | b'a'..=b'f');
    let value = value.as_str()?;
    (value.len() == 64 && value.bytes().all(is_digit)).then(|| value.to_owned())
}

/// What a transaction comes to, or the code of its refusal.
type Done<T> = Result<Result<T, &'static str>, Error>;

/// One transaction of Channels. What is refused leaves nothing in it.
async fn within<T, F>(db: &Pool, work: F) -> Result<T, Stop>
where
    T: Send + 'static,
    F: AsyncFnOnce(&mut Handler<'_>) -> Done<T> + Send + 'static,
{
    inside(db, CHANNELS, work).await
}

/// The same in the database of another context.
async fn inside<T, F>(db: &Pool, context: &'static str, work: F) -> Result<T, Stop>
where
    T: Send + 'static,
    F: AsyncFnOnce(&mut Handler<'_>) -> Done<T> + Send + 'static,
{
    let failed = |why| Stop::Failed(Failed::from(why));
    let mut session = db.session().await.map_err(failed)?;
    session.begin().await.map_err(failed)?;
    finished(session, context, db.wakes().is_some(), work).await
}

/// Why a change of a connection could not be begun.
fn fence_failed(why: Unopened) -> Stop {
    match why {
        Unopened::Pending => Stop::Refused("connection-change-pending"),
        Unopened::Conflict | Unopened::Failed => UNAVAILABLE,
    }
}

/// Does the rest of a transaction that was begun.
async fn finished<T, F>(
    session: Session,
    context: &'static str,
    wakes: bool,
    work: F,
) -> Result<T, Stop>
where
    T: Send + 'static,
    F: AsyncFnOnce(&mut Handler<'_>) -> Done<T> + Send + 'static,
{
    let failed = |why| Stop::Failed(Failed::from(why));
    let lent = async move |client: &Client, awaited: &dyn Fn() -> bool| {
        let mut handler = Handler::for_request(client, awaited, context, wakes);
        work(&mut handler).await
    };
    let (mut session, done) = session.lend(lent).await.map_err(failed)?;
    let done = done.map_err(|error| Failed(format!("a statement failed: {error:?}")))?;
    let done = done.map_err(Stop::Refused)?;
    session.commit().await.map_err(failed)?;
    Ok(done)
}

/// What eBay can be asked with for this seller (`withSellerSetupCredential`). Their binding stays locked until
/// the transaction ends.
async fn granted_to(handler: &Handler<'_>, custody: &Custody, of: &Of) -> Done<Grant> {
    let granted = granted(handler, custody, &of.account, &of.connection).await?;
    Ok(granted.map_err(|why| match why {
        Ungranted::Here => "unavailable",
        Ungranted::Missing => STALE,
        Ungranted::NotCurrent => "credential-not-current",
    }))
}

/// The seller's current credential, which opens, and what they chose for eBay, whose rows stay locked
/// until the transaction ends (`withSellerSetupCredential` and `readEbayMatchState`).
async fn chosen(handler: &Handler<'_>, custody: &Custody, of: &Of) -> Done<(Credential, Standing)> {
    let Of {
        account,
        connection,
    } = of;
    let credential = match granted_to(handler, custody, of).await? {
        Ok(granted) => granted.credential,
        Err(why) => return Ok(Err(why)),
    };
    match standing(handler, &credential, account, connection).await {
        Ok(standing) => Ok(Ok((credential, standing))),
        Err(checks::Stop::Refused(why)) => Ok(Err(why.as_str())),
        // A connection whose history cannot be read has nothing its seller chose.
        Err(checks::Stop::Failed(Error::Handler)) => Ok(Err(Refusal::InvalidSelection.as_str())),
        Err(checks::Stop::Failed(error)) => Err(error),
    }
}

/// `new Date()`, which keeps whole milliseconds.
fn now() -> DateTime<Utc> {
    let now = Utc::now();
    DateTime::from_timestamp_millis(now.timestamp_millis()).unwrap_or(now)
}

/// Whether a request may ask eBay for longer than an answer usually takes. One that is cut off then would leave a
/// sign-in's code used up, or locations at eBay without the choice they were made for.
fn asks_long(rule: &Rule) -> bool {
    rule.method == Method::POST && matches!(rule.path, SETUP | CALLBACK)
}

impl Answers for Sellers {
    fn is_slow(&self, rule: &Rule) -> bool {
        asks_long(rule)
    }

    fn answer(self: Arc<Self>, rule: &'static Rule, call: Call) -> Answering {
        Box::pin(async move {
            changes_only_databases();
            let code = match self.handle(rule, call).await {
                Ok(mut answer) => {
                    let none = HeaderValue::from_static("no-referrer");
                    answer.headers.push((header::REFERRER_POLICY, none));
                    return Ok(answer);
                }
                Err(Stop::Left) => return Ok(Answer::relayed()),
                Err(Stop::Refused(code)) => code,
                Err(Stop::Failed(why)) => {
                    tracing::warn!(%why, route = rule.path, "An eBay route of a seller failed.");
                    "unavailable"
                }
            };
            let body = json!({ "error": { "code": code } });
            Ok(Answer::new(StatusCode::CONFLICT, body))
        })
    }

    fn always(&self, _rule: &Rule) -> &'static [(&'static str, &'static str)] {
        &[("cache-control", "no-store")]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_asks_ebay_for_long_has_the_time_for_it() {
        let slow: Vec<_> = CONTEXT
            .mount
            .rules
            .iter()
            .filter(|rule| asks_long(rule))
            .collect();
        let slow: Vec<_> = slow.iter().map(|rule| (&rule.method, rule.path)).collect();
        assert_eq!(slow, [(&Method::POST, CALLBACK), (&Method::POST, SETUP)]);
        // A slow answer may take 60 seconds, and the databases need some of them too.
        let saving = setup::LISTING + setup::MAKING + setup::SAVING;
        assert!(saving.as_secs() + 8 <= 60);
    }

    #[test]
    fn a_body_has_exactly_its_members() {
        let of = |value: &Value| closed(value, ["a", "b"]).map(|[a, b]| (a.clone(), b.clone()));
        let both = json!({ "b": 1, "a": null });
        assert_eq!(of(&both), Some((Value::Null, json!(1))));
        for value in [
            json!({ "a": 1 }),
            json!({ "a": 1, "b": 2, "c": 3 }),
            json!({ "a": 1, "c": 3 }),
            json!(["a", "b"]),
            json!("ab"),
            Value::Null,
        ] {
            assert_eq!(of(&value), None, "{value}");
        }
    }
}
