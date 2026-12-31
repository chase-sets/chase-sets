//! Where a seller ships from and how they make their labels, asked before a checkout, and which labels
//! an operator lets them make: `seller-checkout-readiness`, with `domain/shipping-setup.ts`.

use crate::{NAME, Row, recovery::hex};
use chase_sets_api_mounts::{
    Answer, Caller, Commits, coerce,
    rows::{Bind, all},
};
use chase_sets_event_store::{
    AppendIdentified, Context, DbError, Expected, Identified, NewEvent, Pool, Session, StoreError,
    Stored, Trace, Type, append_identified, create_id,
};
use chase_sets_fulfillment_order_source_runner::creation::address;
use chase_sets_projection_runner::{js, postgres::row::node_row};
use http::{HeaderValue, StatusCode, header};
use serde_json::{Map, Value, json};

/// `loadSellerShippingState`
const LATEST: &str = "\
SELECT s.current_version, e.stream_version, e.recorded_at, e.event_type, e.payload
FROM event_store_streams s LEFT JOIN event_store_events e
  ON e.stream_id = s.stream_id AND e.stream_version = s.current_version
WHERE s.stream_id = $1";

/// What is held while a setup is changed, by the name of its stream or of a receipt.
const LOCK: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";

const RECEIPT: &str = "\
SELECT stream_id, stream_version, stream_version AS current_version, recorded_at, event_type, payload
FROM event_store_events
WHERE event_id = $1";

/// `isActiveAccount`
const STATUS: &str = "SELECT status FROM fulfillment_account_pages WHERE account_id = $1";

const SETUP: &str = "fulfillment.seller-shipping.setup-recorded.v1";
const SUPPORT: &str = "fulfillment.seller-shipping.support-recorded.v1";
const INVALIDATED: &str = "fulfillment.seller-shipping.anonymous-invalidated.v1";

const LAUNCH_POLICY: &str = "fulfillment.seller-shipping-support.launch.v1";
/// `sellerCheckoutLabelPreferences`
const PREFERENCES: [&str; 2] = ["prepaid-label", "seller-label-later"];
const ENABLED: &str = "enabled";
const REVOKED: &str = "revoked";
const MISSING: &str = "missing";
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// Why there is no answer: the code its caller is told.
pub(crate) type Said = &'static str;

const INVALID: Said = "invalid-input";
pub(crate) const FORBIDDEN: Said = "forbidden";
const UNAVAILABLE: Said = "source-unavailable";
const TAKEN_OVER: Said = "invalidated";
const CONFLICTING: Said = "conflicting-operation";
const NOT_BEGUN: Said = "support-not-initialized";

/// `fulfillmentSystemContext`: who acts for a guest, and when shipping turns on by itself.
const SYSTEM_TENANT: &str = "tnt_fulfillment";
const SYSTEM_USER: &str = "usr_fulfillment_system";
const SYSTEM_ACCOUNT: &str = "acc_fulfillment_system";
/// What is told of shipping that turned on by itself.
const BY_ITSELF: &str = "The seller saved a shipping setup and their account is active.";

type Fields = Map<String, Value>;

/// Whose setup it is: an account's, or that of a list a guest sells from.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Owner<'a> {
    Account(&'a str),
    Anonymous(&'a str),
}

impl<'a> Owner<'a> {
    pub fn account(id: &'a str) -> Option<Self> {
        named(id, "acc_").map(Self::Account)
    }

    pub fn anonymous(id: &'a str) -> Option<Self> {
        named(id, "anon_").map(Self::Anonymous)
    }

    /// `parseShippingOwner`
    fn stored(value: Option<&'a Value>) -> Option<Self> {
        let fields = value?.as_object().filter(|fields| fields.len() == 2)?;
        let id = |name: &str| fields.get(name)?.as_str();
        match fields.get("kind")?.as_str()? {
            "account" => Self::account(id("accountId")?),
            "anonymous" => Self::anonymous(id("anonymousSellListId")?),
            _ => None,
        }
    }

    fn stream(self) -> String {
        let (kind, id) = match self {
            Self::Account(id) => ("account", id),
            Self::Anonymous(id) => ("anonymous", id),
        };
        format!("fulfillment.seller-shipping-{kind}:{id}")
    }

    fn told(self) -> Value {
        match self {
            Self::Account(id) => json!({ "kind": "account", "accountId": id }),
            Self::Anonymous(id) => json!({ "kind": "anonymous", "anonymousSellListId": id }),
        }
    }
}

/// `shippingId`
fn named<'a>(id: &'a str, prefix: &str) -> Option<&'a str> {
    let rest = id.strip_prefix(prefix)?;
    let is_id = !rest.is_empty()
        && id.len() <= 160
        && rest.bytes().all(is_word)
        && id != "acc_anonymous_sell_list";
    is_id.then_some(id)
}

fn is_word(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-')
}

/// `closedObject`: the fields of an object that has no others.
fn closed<'a>(value: Option<&'a Value>, known: &[&str]) -> Option<&'a Fields> {
    let fields = value?.as_object()?;
    let is_closed = fields.keys().all(|key| known.contains(&key.as_str()));
    is_closed.then_some(fields)
}

/// `parseShippingOrigin`
fn origin(value: Option<&Value>) -> Option<Value> {
    let needed = ["name", "line1", "city", "state", "postalCode", "country"];
    let known = [&needed[..], &["line2"]].concat();
    let fields = closed(value, &known)?;
    let is_short = |text: &str| js::length(text) <= 200;
    let has_all = needed.iter().all(|name| {
        let text = fields.get(*name).and_then(Value::as_str);
        text.is_some_and(is_short)
    });
    let is_told = match fields.get("line2") {
        None | Some(Value::Null) => true,
        Some(line) => line.as_str().is_some_and(is_short),
    };
    if !has_all || !is_told {
        return None;
    }
    let address = address(value).ok()?;
    let told = [
        "name",
        "line1",
        "line2",
        "city",
        "state",
        "postalCode",
        "country",
    ];
    let told = told.map(|name| (name.to_owned(), address[name].clone()));
    Some(Value::Object(told.into_iter().collect()))
}

/// `parseLabelPreference`
fn preference(value: Option<&Value>) -> Option<&'static str> {
    let value = value?.as_str()?;
    PREFERENCES.into_iter().find(|known| *known == value)
}

/// Whether each kind of label is supported, in the order of [`PREFERENCES`].
type Support = [bool; 2];

/// `parseShippingSupport`
fn support(value: Option<&Value>) -> Option<Support> {
    let fields = closed(value, &["launchPolicyId", PREFERENCES[0], PREFERENCES[1]])?;
    let of = |name: &str| match fields.get(name)?.as_str()? {
        ENABLED => Some(true),
        REVOKED => Some(false),
        _ => None,
    };
    let is_launched = fields.get("launchPolicyId")? == LAUNCH_POLICY;
    let support = [of(PREFERENCES[0])?, of(PREFERENCES[1])?];
    is_launched.then_some(support)
}

fn supported(support: Support) -> Value {
    let of = |is_enabled: bool| if is_enabled { ENABLED } else { REVOKED };
    json!({
        "launchPolicyId": LAUNCH_POLICY,
        PREFERENCES[0]: of(support[0]),
        PREFERENCES[1]: of(support[1]),
    })
}

/// A field that is there and null is none, and anything else must be read.
fn nullable<'a, T>(
    value: Option<&'a Value>,
    read: impl FnOnce(Option<&'a Value>) -> Option<T>,
) -> Option<Option<T>> {
    match value? {
        Value::Null => Some(None),
        value => read(Some(value)).map(Some),
    }
}

#[derive(Debug, PartialEq)]
struct Setup<'a> {
    origin: Value,
    preference: &'static str,
    location: &'a str,
}

impl Setup<'_> {
    fn told(&self) -> Value {
        json!({
            "origin": self.origin,
            "labelPreference": self.preference,
            "shipFromLocationId": self.location,
        })
    }
}

#[derive(Debug, PartialEq)]
struct State<'a> {
    owner: Owner<'a>,
    revision: f64,
    setup: Option<Setup<'a>>,
    support: Option<Support>,
    merged_into: Option<&'a str>,
}

impl<'a> State<'a> {
    /// What an owner of whom nothing is stored has.
    fn none(owner: Owner<'a>) -> Self {
        Self {
            owner,
            revision: 0.0,
            setup: None,
            support: None,
            merged_into: None,
        }
    }

    /// What is stored of it.
    fn told(&self) -> Value {
        json!({
            "owner": self.owner.told(),
            "revision": self.revision,
            "setup": self.setup.as_ref().map(Setup::told),
            "support": self.support.map(supported),
            "mergedIntoAccountId": self.merged_into,
        })
    }

    /// `parseShippingState`
    fn stored(value: Option<&'a Value>) -> Option<Self> {
        let known = [
            "owner",
            "revision",
            "setup",
            "support",
            "mergedIntoAccountId",
        ];
        let fields = closed(value, &known)?;
        let owner = Owner::stored(fields.get("owner"))?;
        let revision = fields.get("revision")?.as_f64()?;
        let setup = nullable(fields.get("setup"), |setup| {
            let fields = closed(setup, &["origin", "labelPreference", "shipFromLocationId"])?;
            Some(Setup {
                origin: origin(fields.get("origin"))?,
                preference: preference(fields.get("labelPreference"))?,
                location: named(fields.get("shipFromLocationId")?.as_str()?, "sfl_")?,
            })
        })?;
        let support = nullable(fields.get("support"), support)?;
        let merged_into = nullable(fields.get("mergedIntoAccountId"), |account| {
            named(account?.as_str()?, "acc_")
        })?;
        let is_merged_account = matches!(owner, Owner::Account(_)) && merged_into.is_some();
        (!is_merged_account).then_some(Self {
            owner,
            revision,
            setup,
            support,
            merged_into,
        })
    }

    /// `validateRecordedOperation`: whether what was asked explains what was stored.
    fn follows(&self, kind: &str, payload: &Fields) -> Option<()> {
        let is_unaudited = payload.get("audit")?.is_null();
        let operation = payload.get("operation");
        match kind {
            SETUP => {
                let operation = closed(operation, &["kind", "setup"])?;
                let asked = closed(operation.get("setup"), &["origin", "labelPreference"])?;
                let stored = self.setup.as_ref()?;
                let is_same = origin(asked.get("origin"))? == stored.origin
                    && preference(asked.get("labelPreference"))? == stored.preference;
                (operation.get("kind")? == "setup"
                    && is_unaudited
                    && self.merged_into.is_none()
                    && is_same)
                    .then_some(())
            }
            INVALIDATED => {
                let operation = closed(operation, &["kind", "targetAccountId"])?;
                let target = named(operation.get("targetAccountId")?.as_str()?, "acc_")?;
                (operation.get("kind")? == "invalidate"
                    && is_unaudited
                    && matches!(self.owner, Owner::Anonymous(_))
                    && self.merged_into == Some(target))
                .then_some(())
            }
            SUPPORT => self.follows_operator(operation, payload.get("audit")),
            _ => None,
        }
    }

    /// The same for what an operator changed, which is audited.
    fn follows_operator(&self, operation: Option<&Value>, audit: Option<&Value>) -> Option<()> {
        let known = [
            "kind",
            "owner",
            "action",
            "labelPreference",
            "reason",
            "operationId",
            "userId",
            "membershipId",
        ];
        let operation = closed(operation, &known)?;
        let known = [
            "userId",
            "membershipId",
            "owner",
            "before",
            "after",
            "reason",
            "operationId",
            "revision",
        ];
        let audit = closed(audit, &known)?;
        let asked = |name: &str| operation.get(name)?.as_str();
        let is_said =
            |text: &str, most: usize| !js::trim(text).is_empty() && js::length(text) <= most;
        let id = asked("operationId")?;
        let is_asked = asked("kind")? == "support"
            && self.merged_into.is_none()
            && Owner::stored(operation.get("owner"))? == self.owner
            && is_said(asked("reason")?, 500)
            && is_said(asked("membershipId")?, 160)
            && (1..=160).contains(&id.len())
            && id.bytes().all(is_word);
        named(asked("userId")?, "usr_")?;
        let before = nullable(audit.get("before"), support)?;
        let preferred = operation.get("labelPreference")?;
        let after = match (asked("action")?, before) {
            ("initialize", None) if preferred.is_null() => [true, true],
            (action @ ("enable" | "revoke"), Some(mut after)) => {
                let changed = preference(Some(preferred))?;
                for (known, is_enabled) in PREFERENCES.iter().zip(&mut after) {
                    if *known == changed {
                        *is_enabled = action == "enable";
                    }
                }
                after
            }
            _ => return None,
        };
        let is_audited = ["userId", "membershipId", "reason", "operationId"]
            .iter()
            .all(|name| audit.get(*name) == operation.get(*name))
            && Owner::stored(audit.get("owner"))? == self.owner
            && support(audit.get("after"))? == after
            && audit.get("revision")?.as_f64()? == self.revision;
        (is_asked && is_audited && self.support? == after).then_some(())
    }
}

/// `decodeSellerShippingRow`: what is so since a row was stored, and when that was.
fn decoded<'a>(row: &'a Row, owner: Owner<'_>) -> Option<(State<'a>, &'a str)> {
    let payload = closed(row.get("payload"), &["state", "operation", "audit"])?;
    let state = State::stored(payload.get("state"))?;
    let revision = |column: &str| row.get(column)?.as_str()?.parse::<i64>().ok();
    let version = revision("current_version")?;
    let is_current = version >= 1
        && version as f64 <= MAX_SAFE_INTEGER
        && revision("stream_version")? == version
        && state.revision == version as f64
        && state.owner == owner;
    if !is_current {
        return None;
    }
    state.follows(row.get("event_type")?.as_str()?, payload)?;
    // A year of more than four digits is written longer.
    let recorded_at = row.get("recorded_at")?.as_str();
    let recorded_at = recorded_at.filter(|time| time.len() == 24)?;
    Some((state, recorded_at))
}

/// `setupResult` of what is stored.
fn told(row: &Row, owner: Owner<'_>) -> Option<Value> {
    let (state, recorded_at) = decoded(row, owner)?;
    let status = match (&state.setup, state.support) {
        _ if state.merged_into.is_some() => "invalidated",
        (Some(setup), Some(support)) => {
            let mut known = PREFERENCES.iter().zip(support);
            let (_, is_enabled) = known.find(|(known, _)| **known == setup.preference)?;
            if is_enabled { ENABLED } else { REVOKED }
        }
        _ => MISSING,
    };
    let setup = state.setup.filter(|_| state.merged_into.is_none());
    Some(json!({
        "setup": setup.as_ref().map(Setup::told),
        "revision": state.revision,
        "recordedAt": recorded_at,
        "supportStatus": status,
    }))
}

/// The answer to a request that is refused: `app.onError`.
pub fn refused(code: Said) -> Answer {
    let status = match code {
        FORBIDDEN => StatusCode::FORBIDDEN,
        INVALID => StatusCode::BAD_REQUEST,
        TAKEN_OVER | CONFLICTING | NOT_BEGUN => StatusCode::CONFLICT,
        _ => StatusCode::SERVICE_UNAVAILABLE,
    };
    unkept(Answer::refused(status, code, None))
}

/// Nothing keeps an answer of this route.
pub fn unkept(mut answer: Answer) -> Answer {
    let no_store = HeaderValue::from_static("no-store");
    answer.headers.push((header::CACHE_CONTROL, no_store));
    answer
}

pub fn invalid() -> Answer {
    refused(INVALID)
}

fn unavailable() -> Answer {
    refused(UNAVAILABLE)
}

pub fn forbidden() -> Answer {
    refused(FORBIDDEN)
}

pub async fn read(db: &Pool, owner: Option<Owner<'_>>) -> Answer {
    let Some(owner) = owner else {
        return invalid();
    };
    let stream = owner.stream();
    let rows = all(db, LATEST, &[Bind::Text(&stream)]).await;
    let told = rows.ok().and_then(|rows| match rows.first() {
        Some(row) => told(row, owner),
        None => Some(json!({
            "setup": null,
            "revision": null,
            "recordedAt": null,
            "supportStatus": MISSING,
        })),
    });
    let Some(told) = told else {
        return unavailable();
    };
    if let Some(account) = awaiting(owner, &told) {
        match is_active(db, account).await {
            // The TypeScript API turns shipping on for this account and stores that.
            Some(true) => return Answer::relayed(),
            Some(false) => {}
            None => return unavailable(),
        }
    }
    unkept(Answer::ok(told))
}

/// `accountAwaitingShipping`: the account that saved a setup while nobody has turned shipping on or
/// off for it.
fn awaiting<'a>(owner: Owner<'a>, told: &Value) -> Option<&'a str> {
    let Owner::Account(account) = owner else {
        return None;
    };
    (!told["setup"].is_null() && told["supportStatus"] == MISSING).then_some(account)
}

/// None when the database does not say.
async fn is_active(db: &Pool, account: &str) -> Option<bool> {
    let rows = all(db, STATUS, &[Bind::Text(account)]).await.ok()?;
    let status = rows.first().and_then(|row| row.get("status"));
    Some(status.is_some_and(|status| status == "active"))
}

/// A caller who acts for their own account.
pub(crate) fn acting_for(caller: &Caller, trace: Option<Trace>) -> Context {
    Context {
        tenant_id: caller.tenant_id.clone(),
        performed_by_user_id: caller.user_id.clone(),
        for_account_id: caller.account_id.clone(),
        trace,
    }
}

/// `fulfillmentSystemContext`, which belongs to no request and so has no trace.
fn by_the_system() -> Context {
    Context {
        tenant_id: SYSTEM_TENANT.into(),
        performed_by_user_id: SYSTEM_USER.into(),
        for_account_id: SYSTEM_ACCOUNT.into(),
        trace: None,
    }
}

/// `saveSetup`: stores where an owner ships from. `caller` is none for a guest.
pub async fn save(
    db: &Pool,
    commits: &Commits,
    owner: Owner<'_>,
    caller: Option<&Caller>,
    trace: Option<Trace>,
    body: &[u8],
) -> Answer {
    let Some((origin, preference)) = coerce::parse(body).as_ref().and_then(asked_setup) else {
        return invalid();
    };
    let context = caller.map_or_else(by_the_system, |caller| acting_for(caller, trace));
    let setup = json!({ "origin": origin, "labelPreference": preference });
    let change = Change {
        owner,
        context: &context,
        operation: json!({ "kind": "setup", "setup": setup }),
        receipt: None,
    };
    let location = create_id("sfl");
    let made = change.make(db, commits, |now| {
        if now.merged_into.is_some() {
            return Err(TAKEN_OVER);
        }
        let is_so = |saved: &Setup| saved.origin == origin && saved.preference == preference;
        if now.setup.as_ref().is_some_and(is_so) {
            return Ok(None);
        }
        let setup = Setup {
            origin: origin.clone(),
            preference,
            location: &location,
        };
        Ok(Some(Next {
            kind: SETUP,
            state: json!(setup.told()),
            field: "setup",
            audit: Value::Null,
        }))
    });
    match made.await {
        Ok(row) => told(&row, owner).map_or_else(unavailable, |told| unkept(Answer::ok(told))),
        Err(said) => refused(said),
    }
}

/// `invalidateAnonymousOwner`: a guest's setup goes no further once an account has its list. One that said
/// nothing yet cannot begin to either.
pub async fn take_over(
    db: &Pool,
    commits: &Commits,
    context: &Context,
    guest: &str,
) -> Result<(), Said> {
    let owner = Owner::anonymous(guest).ok_or(INVALID)?;
    let account = named(&context.for_account_id, "acc_").ok_or(INVALID)?;
    let change = Change {
        owner,
        context,
        operation: json!({ "kind": "invalidate", "targetAccountId": account }),
        receipt: None,
    };
    let made = change.make(db, commits, |now| match now.merged_into {
        Some(taken_by) if taken_by == account => Ok(None),
        Some(_) => Err(CONFLICTING),
        None => Ok(Some(Next {
            kind: INVALIDATED,
            field: "mergedIntoAccountId",
            state: account.into(),
            audit: Value::Null,
        })),
    });
    made.await.map(drop)
}

/// `resolveOrigin`, and `readReadiness` of the setup it accepts, which is null otherwise. Both are of one read,
/// so they are of one revision. Shipping is turned on first for an account that waits for that.
pub async fn resolve(
    db: &Pool,
    commits: &Commits,
    seller: &str,
    origin: &Value,
    label: &str,
) -> (Value, Value) {
    let blocked = |fact: &str| (json!({ "status": "blocked", "fact": fact }), Value::Null);
    let asked = json!({ "origin": origin, "labelPreference": label });
    let owner = Owner::account(seller).or_else(|| Owner::anonymous(seller));
    let (Some((origin, label)), Some(owner)) = (asked_setup(&asked), owner) else {
        return blocked(CONFLICT);
    };
    match started(db, commits, owner).await {
        Ok(None) => blocked(MISSING),
        Ok(Some(row)) => resolved(&row, owner, &origin, label).unwrap_or_else(blocked),
        Err(_) => blocked(UNREAD),
    }
}

/// What a setup that cannot be used is blocked by.
const CONFLICT: &str = "conflicting";
const STALE: &str = "stale";
const UNREAD: &str = "unavailable";

/// `loadStarted`
async fn started(db: &Pool, commits: &Commits, owner: Owner<'_>) -> Result<Option<Row>, Said> {
    let rows = all(db, LATEST, &[Bind::Text(&owner.stream())]).await;
    let rows = rows.map_err(|why| {
        tracing::warn!("a shipping setup could not be read: {}", why.0);
        UNAVAILABLE
    })?;
    let Some(row) = rows.into_iter().next() else {
        return Ok(None);
    };
    let is_due = match awaiting(owner, &told(&row, owner).ok_or(UNAVAILABLE)?) {
        Some(account) => is_active(db, account).await.ok_or(UNAVAILABLE)?,
        None => false,
    };
    if !is_due {
        return Ok(Some(row));
    }
    // Nothing is asked for but what every change does first.
    let change = Change {
        owner,
        context: &by_the_system(),
        operation: Value::Null,
        receipt: None,
    };
    change.make(db, commits, |_| Ok(None)).await.map(Some)
}

/// Whether what is stored is what a seller says now, and which labels they can make with it.
fn resolved(
    row: &Row,
    owner: Owner<'_>,
    origin: &Value,
    label: &str,
) -> Result<(Value, Value), &'static str> {
    let (state, recorded_at) = decoded(row, owner).ok_or(UNREAD)?;
    let setup = state.setup.as_ref().ok_or(MISSING)?;
    if state.merged_into.is_some() {
        return Err(STALE);
    }
    if setup.origin != *origin || setup.preference != label {
        return Err(CONFLICT);
    }
    let known = PREFERENCES.iter().position(|known| *known == label);
    let fact = match state.support.zip(known) {
        None => Some(MISSING),
        Some((support, known)) => (!support[known]).then_some(UNREAD),
    };
    let dimension = |reason: &str| match fact {
        None => json!({ "status": "ready", "reason": "ready" }),
        Some(fact) => json!({ "status": "blocked", "reason": reason, "fact": fact }),
    };
    let key = json!({
        "owner": owner.told(),
        "shipFromLocationId": setup.location,
        "labelPreference": label,
    });
    let origin = json!({
        "status": "accepted",
        "key": key,
        "sourceRevision": state.revision,
        "sourceTimestamp": recorded_at,
    });
    let readiness = json!({
        "schemaVersion": "fulfillment.seller-checkout-readiness.v1",
        "label": dimension("label-not-ready"),
        "provider": dimension("provider-not-ready"),
        "sourceRevision": state.revision,
        "sourceTimestamp": recorded_at,
    });
    Ok((origin, readiness))
}

/// `parseShippingSetup`
fn asked_setup(body: &Value) -> Option<(Value, &'static str)> {
    let asked = closed(Some(body), &["origin", "labelPreference"])?;
    let origin = origin(asked.get("origin"))?;
    Some((origin, preference(asked.get("labelPreference"))?))
}

/// `readSupport`: which labels an account may make, and which it chose. Never where it ships from.
pub async fn read_support(db: &Pool, account: &str) -> Answer {
    let Some(owner) = Owner::account(account) else {
        return invalid();
    };
    let Ok(rows) = all(db, LATEST, &[Bind::Text(&owner.stream())]).await else {
        return unavailable();
    };
    let state = match rows.first().map(|row| decoded(row, owner)) {
        Some(Some((state, _))) => state,
        Some(None) => return unavailable(),
        None => State::none(owner),
    };
    let support = state.support.map(|support| {
        let mut told = supported(support);
        if let Some(told) = told.as_object_mut() {
            told.shift_remove("launchPolicyId");
        }
        told
    });
    unkept(Answer::ok(json!({
        "labelPreference": state.setup.map(|setup| setup.preference),
        "support": support,
    })))
}

/// What an operator asks to change.
#[derive(Debug, PartialEq)]
struct Asked<'a> {
    owner: Owner<'a>,
    action: &'a str,
    /// Which kind of label, unless shipping is turned on for the first time.
    label: Option<&'static str>,
    reason: &'a str,
    operation: &'a str,
}

impl<'a> Asked<'a> {
    fn of(body: &'a Value) -> Option<Self> {
        let known = [
            "owner",
            "action",
            "labelPreference",
            "reason",
            "operationId",
        ];
        let body = closed(Some(body), &known)?;
        let owner = Owner::stored(body.get("owner"))?;
        let action = body.get("action")?.as_str()?;
        let label = match action {
            "initialize" if !body.contains_key("labelPreference") => None,
            "enable" | "revoke" => Some(preference(body.get("labelPreference"))?),
            _ => return None,
        };
        let given = body.get("reason")?.as_str()?;
        let (reason, operation) = (js::trim(given), body.get("operationId")?.as_str()?);
        let is_said = !reason.is_empty()
            && js::length(given) <= 500
            && (1..=160).contains(&operation.len())
            && operation.bytes().all(is_word);
        is_said.then_some(Self {
            owner,
            action,
            label,
            reason,
            operation,
        })
    }

    fn support(&self, before: Option<Support>) -> Result<Support, Said> {
        let Some(label) = self.label else {
            return match before {
                Some(_) => Err(CONFLICTING),
                None => Ok([true, true]),
            };
        };
        let mut support = before.ok_or(NOT_BEGUN)?;
        for (known, is_enabled) in PREFERENCES.iter().zip(&mut support) {
            if *known == label {
                *is_enabled = self.action == "enable";
            }
        }
        Ok(support)
    }
}

/// `changeSupport`, for an operator who may.
pub async fn change_support(
    db: &Pool,
    commits: &Commits,
    caller: &Caller,
    membership: &str,
    trace: Option<Trace>,
    body: &Value,
) -> Answer {
    if js::trim(membership).is_empty() || js::length(membership) > 160 {
        return forbidden();
    }
    let asked = named(&caller.user_id, "usr_").and_then(|_| Asked::of(body));
    let Some(asked) = asked else {
        return invalid();
    };
    let said = json!({
        "reason": asked.reason,
        "operationId": asked.operation,
        "userId": caller.user_id,
        "membershipId": membership,
    });
    let change = Change {
        owner: asked.owner,
        context: &acting_for(caller, trace),
        operation: supporting(asked.owner, asked.action, asked.label, &said),
        receipt: Some(receipt_id(asked.operation)),
    };
    let made = change.make(db, commits, |now| {
        if now.merged_into.is_some() {
            return Err(TAKEN_OVER);
        }
        let support = asked.support(now.support)?;
        Ok(Some(supported_next(now, support, &said)))
    });
    let row = match made.await {
        Ok(row) => row,
        Err(said) => return refused(said),
    };
    match decoded(&row, asked.owner) {
        Some((state, recorded_at)) => unkept(Answer::ok(json!({
            "support": state.support.map(supported),
            "revision": state.revision,
            "recordedAt": recorded_at,
        }))),
        None => unavailable(),
    }
}

/// `supportReceiptId`: the event an operation of an operator is stored as.
fn receipt_id(operation: &str) -> String {
    format!(
        "evt_{}",
        hex(format!("seller-shipping-support:{operation}"))
    )
}

fn with(mut fields: Value, said: &Value) -> Value {
    if let (Some(fields), Some(said)) = (fields.as_object_mut(), said.as_object()) {
        fields.extend(said.clone());
    }
    fields
}

fn supporting(owner: Owner<'_>, action: &str, label: Option<&str>, said: &Value) -> Value {
    let asked = json!({
        "kind": "support",
        "owner": owner.told(),
        "action": action,
        "labelPreference": label,
    });
    with(asked, said)
}

fn supported_next(now: &State<'_>, support: Support, said: &Value) -> Next {
    let audit = json!({
        "owner": now.owner.told(),
        "before": now.support.map(supported),
        "after": supported(support),
        "revision": now.revision + 1.0,
    });
    Next {
        kind: SUPPORT,
        field: "support",
        state: supported(support),
        audit: with(audit, said),
    }
}

/// The event a change becomes: what its state has instead of what was there.
struct Next {
    kind: &'static str,
    field: &'static str,
    state: Value,
    audit: Value,
}

/// One change of what is stored for an owner, and who makes it.
struct Change<'a> {
    owner: Owner<'a>,
    context: &'a Context,
    operation: Value,
    /// The id of its event, where the same operation may be sent again.
    receipt: Option<String>,
}

/// Why a change was not made. The log has what its caller is not told.
fn failed(why: &StoreError) -> Said {
    tracing::error!(%why, "A shipping setup could not be stored.");
    UNAVAILABLE
}

fn unread(why: DbError) -> Said {
    failed(&StoreError::Db(why))
}

async fn first(session: &mut Session, sql: &str, of: &str) -> Result<Option<Row>, Said> {
    let rows = session.query(sql, &[(&of, Type::TEXT)]).await;
    let rows = rows.map_err(unread)?;
    let row = rows.first().map(node_row).transpose();
    row.map_err(|_| UNAVAILABLE)
}

impl Change<'_> {
    /// `mutate`: the row that is stored last then, whether or not this change stored it.
    async fn make(
        &self,
        db: &Pool,
        commits: &Commits,
        decide: impl FnOnce(&State<'_>) -> Result<Option<Next>, Said>,
    ) -> Result<Row, Said> {
        let mut session = db.session().await.map_err(unread)?;
        session.begin().await.map_err(unread)?;
        let made = self.within(&mut session, decide).await;
        let (row, stored) = match made {
            Ok(made) => made,
            Err(said) => {
                // A connection that cannot roll back is closed, which does.
                let _ = session.rollback().await;
                return Err(said);
            }
        };
        session.commit().await.map_err(unread)?;
        commits.record(NAME, &stored);
        Ok(row)
    }

    async fn within(
        &self,
        session: &mut Session,
        decide: impl FnOnce(&State<'_>) -> Result<Option<Next>, Said>,
    ) -> Result<(Row, Vec<Stored>), Said> {
        let stream = self.owner.stream();
        for held in self.receipt.iter().chain([&stream]) {
            let of: [_; 1] = [(held as _, Type::TEXT)];
            session.execute(LOCK, &of).await.map_err(unread)?;
        }
        if let Some(receipt) = &self.receipt
            && let Some(row) = first(session, RECEIPT, receipt).await?
        {
            let known = ["state", "operation", "audit"];
            let payload = closed(row.get("payload"), &known).ok_or(INVALID)?;
            let is_same = row.get("stream_id") == Some(&stream.into())
                && payload.get("operation") == Some(&self.operation);
            return if is_same {
                Ok((row, Vec::new()))
            } else {
                Err(CONFLICTING)
            };
        }

        let mut stored = Vec::new();
        let mut row = first(session, LATEST, &stream).await?;
        let next = {
            let now = match &row {
                Some(row) => decoded(row, self.owner).ok_or(UNAVAILABLE)?.0,
                None => State::none(self.owner),
            };
            if now.revision >= MAX_SAFE_INTEGER {
                return Err(UNAVAILABLE);
            }
            decide(&now)?.map(|next| (now.revision, now.told(), next))
        };
        if let Some((revision, state, next)) = next {
            let id = self.receipt.clone();
            let id = id.unwrap_or_else(|| create_id("evt"));
            let event = next.after(revision, state, self.operation.clone());
            stored.extend(append(session, &stream, revision, self.context, id, event).await?);
            row = first(session, LATEST, &stream).await?;
        }
        let row = row.ok_or(UNAVAILABLE)?;
        let begun = self.begin_shipping(session, &row, &stream).await?;
        if begun.is_empty() {
            return Ok((row, stored));
        }
        stored.extend(begun);
        let row = first(session, LATEST, &stream).await?;
        Ok((row.ok_or(UNAVAILABLE)?, stored))
    }

    /// `startShipping`: turns shipping on for an active account that saved a setup, unless somebody
    /// turned it on or off before.
    async fn begin_shipping(
        &self,
        session: &mut Session,
        row: &Row,
        stream: &str,
    ) -> Result<Vec<Stored>, Said> {
        let (now, _) = decoded(row, self.owner).ok_or(UNAVAILABLE)?;
        let Owner::Account(account) = self.owner else {
            return Ok(Vec::new());
        };
        if now.setup.is_none() || now.support.is_some() {
            return Ok(Vec::new());
        }
        let status = first(session, STATUS, account).await?;
        if status.is_none_or(|row| row.get("status") != Some(&"active".into())) {
            return Ok(Vec::new());
        }
        let operation = format!("system_{}", hex(stream));
        let said = json!({
            "userId": SYSTEM_USER,
            "membershipId": "system",
            "reason": BY_ITSELF,
            "operationId": operation,
        });
        let next = supported_next(&now, [true, true], &said);
        let asked = supporting(self.owner, "initialize", None, &said);
        let event = next.after(now.revision, now.told(), asked);
        let context = by_the_system();
        let id = receipt_id(&operation);
        append(session, stream, now.revision, &context, id, event).await
    }
}

impl Next {
    /// The event that follows a state of this revision.
    fn after(self, revision: f64, mut state: Value, operation: Value) -> NewEvent {
        state[self.field] = self.state;
        state["revision"] = json!(revision + 1.0);
        NewEvent {
            kind: self.kind,
            payload: json!({ "state": state, "operation": operation, "audit": self.audit }),
            metadata: Value::Null,
        }
    }
}

async fn append(
    session: &mut Session,
    stream: &str,
    revision: f64,
    context: &Context,
    id: String,
    event: NewEvent,
) -> Result<Vec<Stored>, Said> {
    let append = AppendIdentified {
        stream,
        expected: Expected::Version(revision as i64),
        context,
        events: &[Identified { id, event }],
    };
    let stored = append_identified(session, &[append]).await;
    let stored = stored.map_err(|why| failed(&why))?;
    Ok(stored.into_iter().flatten().collect())
}
#[cfg(test)]
mod tests {
    use super::*;

    const OWNER: Owner<'_> = Owner::Account("acc_1");

    fn asked() -> Value {
        json!({
            "origin": {
                "name": " Seller ", "line1": "1 Main St", "line2": " ", "city": "Austin", "state": "TX",
                "postalCode": "78701", "country": "us",
            },
            "labelPreference": "seller-label-later",
        })
    }

    /// A setup as its save stores it, in an account whose support was set up before.
    fn saved() -> Value {
        let mut setup = asked();
        setup["shipFromLocationId"] = json!("sfl_1");
        json!({
            "state": {
                "owner": { "kind": "account", "accountId": "acc_1" },
                "revision": 3,
                "setup": setup,
                "support": { "launchPolicyId": LAUNCH_POLICY, "prepaid-label": "enabled", "seller-label-later": "revoked" },
                "mergedIntoAccountId": null,
            },
            "operation": { "kind": "setup", "setup": asked() },
            "audit": null,
        })
    }

    /// The same after an operator took one kind of label back.
    fn revoked() -> Value {
        let mut stored = saved();
        let before = json!({ "launchPolicyId": LAUNCH_POLICY, "prepaid-label": "enabled", "seller-label-later": "enabled" });
        let (owner, after) = (
            stored["state"]["owner"].clone(),
            stored["state"]["support"].clone(),
        );
        stored["operation"] = json!({
            "kind": "support", "owner": owner, "action": "revoke", "labelPreference": "seller-label-later",
            "reason": "Asked for", "operationId": "op-1", "userId": "usr_1", "membershipId": "mem_1",
        });
        stored["audit"] = json!({
            "userId": "usr_1", "membershipId": "mem_1", "owner": owner, "before": before, "after": after,
            "reason": "Asked for", "operationId": "op-1", "revision": 3.0,
        });
        stored
    }

    /// A guest's setup after its list became an account's.
    fn invalidated() -> Value {
        let mut stored = saved();
        stored["state"]["owner"] = json!({ "kind": "anonymous", "anonymousSellListId": "anon_1" });
        stored["state"]["mergedIntoAccountId"] = json!("acc_2");
        stored["operation"] = json!({ "kind": "invalidate", "targetAccountId": "acc_2" });
        stored
    }

    fn told_of(kind: &str, payload: &Value, owner: Owner<'_>) -> Option<Value> {
        let row = json!({
            "current_version": "3", "stream_version": "3", "recorded_at": "2026-12-01T00:00:00.000Z",
            "event_type": kind, "payload": payload,
        });
        told(row.as_object().unwrap(), owner)
    }

    #[test]
    fn a_setup_is_told_with_its_support() {
        let told = told_of(SETUP, &saved(), OWNER).unwrap();
        assert_eq!(
            js::stringify(&told),
            r#"{"setup":{"origin":{"name":"Seller","line1":"1 Main St","line2":null,"city":"Austin","state":"TX","postalCode":"78701","country":"US"},"labelPreference":"seller-label-later","shipFromLocationId":"sfl_1"},"revision":3,"recordedAt":"2026-12-01T00:00:00.000Z","supportStatus":"revoked"}"#
        );
        assert_eq!(told_of(SUPPORT, &revoked(), OWNER), Some(told));
        let guest = told_of(INVALIDATED, &invalidated(), Owner::Anonymous("anon_1")).unwrap();
        assert_eq!(
            (&guest["setup"], &guest["supportStatus"]),
            (&Value::Null, &json!("invalidated"))
        );
        let status = |field: &str, value: Value| {
            let mut stored = saved();
            stored["state"][field] = value;
            told_of(SETUP, &stored, OWNER).map(|told| told["supportStatus"].clone())
        };
        assert_eq!(status("support", Value::Null), Some(json!("missing")));
        assert_eq!(status("setup", Value::Null), None);
    }

    #[test]
    fn a_seller_can_use_the_setup_they_saved_and_no_other() {
        let of = |kind: &str, payload: Value, owner| {
            let row = json!({
                "current_version": "3", "stream_version": "3",
                "recorded_at": "2026-12-01T00:00:00.000Z", "event_type": kind, "payload": payload,
            });
            let (origin, label) = asked_setup(&asked()).unwrap();
            resolved(row.as_object().unwrap(), owner, &origin, label)
        };
        let (origin, readiness) = of(SETUP, saved(), OWNER).unwrap();
        assert_eq!(
            js::stringify(&origin),
            r#"{"status":"accepted","key":{"owner":{"kind":"account","accountId":"acc_1"},"shipFromLocationId":"sfl_1","labelPreference":"seller-label-later"},"sourceRevision":3,"sourceTimestamp":"2026-12-01T00:00:00.000Z"}"#
        );
        let blocked = |readiness: &Value, fact: &str| {
            let of = |reason| json!({ "status": "blocked", "reason": reason, "fact": fact });
            assert_eq!(readiness["label"], of("label-not-ready"));
            assert_eq!(readiness["provider"], of("provider-not-ready"));
            assert_eq!(readiness["sourceRevision"], 3.0);
        };
        blocked(&readiness, "unavailable");
        let mut unsupported = saved();
        unsupported["state"]["support"] = Value::Null;
        blocked(&of(SETUP, unsupported, OWNER).unwrap().1, "missing");
        let mut enabled = saved();
        enabled["state"]["support"]["seller-label-later"] = json!("enabled");
        let ready = of(SETUP, enabled, OWNER).unwrap().1;
        assert_eq!(
            ready["label"],
            json!({ "status": "ready", "reason": "ready" })
        );
        assert_eq!(ready["provider"], ready["label"]);

        let mut moved = saved();
        for path in ["/state/setup/origin/city", "/operation/setup/origin/city"] {
            *moved.pointer_mut(path).unwrap() = json!("Dallas");
        }
        assert_eq!(of(SETUP, moved, OWNER), Err(CONFLICT));
        let mut unsaid = revoked();
        unsaid["state"]["setup"] = Value::Null;
        assert_eq!(of(SUPPORT, unsaid, OWNER), Err(MISSING));
        let guest = Owner::Anonymous("anon_1");
        assert_eq!(of(INVALIDATED, invalidated(), guest), Err(STALE));
        assert_eq!(of(SETUP, saved(), guest), Err(UNREAD));
    }

    /// Whom the TypeScript API turns shipping on for, if the account is active.
    #[test]
    fn only_an_account_with_a_setup_and_no_support_awaits_shipping() {
        let without = |mut stored: Value, field: &str| {
            stored["state"][field] = Value::Null;
            stored
        };
        let told = |kind: &str, stored: Value, owner| told_of(kind, &stored, owner).unwrap();
        let saved_only = told(SETUP, without(saved(), "support"), OWNER);
        assert_eq!(awaiting(OWNER, &saved_only), Some("acc_1"));
        let guest = Owner::Anonymous("anon_1");
        let mut of_guest = without(saved(), "support");
        of_guest["state"]["owner"] =
            json!({ "kind": "anonymous", "anonymousSellListId": "anon_1" });
        for (owner, told) in [
            (OWNER, told(SETUP, saved(), OWNER)),
            (OWNER, told(SUPPORT, revoked(), OWNER)),
            (OWNER, told(SUPPORT, without(revoked(), "setup"), OWNER)),
            (OWNER, json!({ "setup": null, "supportStatus": MISSING })),
            (guest, told(SETUP, of_guest, guest)),
            (guest, told(INVALIDATED, invalidated(), guest)),
        ] {
            assert_eq!(awaiting(owner, &told), None, "{told}");
        }
    }

    /// Each stored value that is off makes the whole unreadable.
    #[test]
    fn what_nothing_writes_is_not_told() {
        let all = [
            (SETUP, saved(), OWNER),
            (SUPPORT, revoked(), OWNER),
            (INVALIDATED, invalidated(), Owner::Anonymous("anon_1")),
        ];
        for (kind, stored, owner) in &all {
            for other in [SETUP, SUPPORT, INVALIDATED, "other"] {
                let is_own = other == *kind;
                assert_eq!(
                    told_of(other, stored, *owner).is_some(),
                    is_own,
                    "{kind} as {other}"
                );
            }
            assert_eq!(told_of(kind, stored, Owner::Account("acc_9")), None);
        }
        let long = "x".repeat(201);
        for (which, path, value) in [
            (0, "/later", json!(1)),
            (0, "/state/later", json!(1)),
            (0, "/state/revision", json!(2)),
            (0, "/state/owner/later", json!(1)),
            (0, "/state/owner/kind", json!("anonymous")),
            (0, "/state/mergedIntoAccountId", json!("acc_2")),
            (0, "/state/setup/shipFromLocationId", json!("loc_1")),
            (0, "/state/setup/labelPreference", json!("other")),
            (0, "/state/setup/origin/city", json!(" ")),
            (0, "/state/setup/origin/city", json!("Dallas")),
            (0, "/state/setup/origin/line2", json!(2)),
            (0, "/state/setup/origin/name", json!(long)),
            (0, "/state/support/launchPolicyId", json!("other")),
            (0, "/state/support/prepaid-label", json!("other")),
            (0, "/operation/kind", json!("support")),
            (
                0,
                "/operation/setup/labelPreference",
                json!("prepaid-label"),
            ),
            (0, "/audit", json!({})),
            (1, "/operation/action", json!("enable")),
            (1, "/operation/action", json!("initialize")),
            (1, "/operation/labelPreference", json!("prepaid-label")),
            (1, "/operation/reason", json!(" ")),
            (1, "/operation/operationId", json!("op 1")),
            (1, "/operation/userId", json!("usr_2")),
            (1, "/operation/membershipId", json!("")),
            (1, "/operation/owner/accountId", json!("acc_2")),
            (1, "/audit/revision", json!(2)),
            (1, "/audit/reason", json!("Other")),
            (1, "/audit/before", Value::Null),
            (1, "/audit/after/prepaid-label", json!("revoked")),
            (1, "/audit/owner/accountId", json!("acc_2")),
            (2, "/operation/targetAccountId", json!("acc_3")),
            (2, "/state/mergedIntoAccountId", Value::Null),
            (2, "/audit", json!({})),
        ] {
            let (kind, stored, owner) = &all[which];
            let mut stored = stored.clone();
            let (parent, name) = path.rsplit_once('/').unwrap();
            stored.pointer_mut(parent).unwrap()[name] = value.clone();
            assert_eq!(
                told_of(kind, &stored, *owner),
                None,
                "{kind} {path} {value}"
            );
        }
    }

    #[test]
    fn a_support_begins_with_both_kinds() {
        let mut stored = revoked();
        stored["state"]["support"]["seller-label-later"] = json!("enabled");
        stored["operation"]["action"] = json!("initialize");
        stored["operation"]["labelPreference"] = Value::Null;
        stored["audit"]["before"] = Value::Null;
        stored["audit"]["after"] = stored["state"]["support"].clone();
        assert!(told_of(SUPPORT, &stored, OWNER).is_some());
        stored["operation"]["labelPreference"] = json!("prepaid-label");
        assert_eq!(told_of(SUPPORT, &stored, OWNER), None);
    }

    #[test]
    fn an_owner_is_named_by_an_id_of_its_kind() {
        assert_eq!(
            Owner::account("acc_1-a_B"),
            Some(Owner::Account("acc_1-a_B"))
        );
        for other in [
            "acc_",
            "acc_1 ",
            "acc_\u{e9}",
            "anon_1",
            "acc_anonymous_sell_list",
            "",
        ] {
            assert_eq!(Owner::account(other), None, "{other}");
        }
        let long = format!("anon_{}", "1".repeat(155));
        assert_eq!(Owner::anonymous(&long), Some(Owner::Anonymous(&long)));
        assert_eq!(Owner::anonymous(&format!("{long}1")), None);
        assert_eq!(
            Owner::Anonymous("anon_1").stream(),
            "fulfillment.seller-shipping-anonymous:anon_1"
        );
    }
}
