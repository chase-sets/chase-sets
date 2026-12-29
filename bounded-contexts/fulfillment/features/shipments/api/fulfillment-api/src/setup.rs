//! Where a seller ships from and how they make their labels, asked before a checkout: `readSetup` in
//! `seller-checkout-readiness`, with `domain/shipping-setup.ts`.

use crate::Row;
use chase_sets_api_mounts::{
    Answer,
    rows::{Bind, all},
};
use chase_sets_event_store::Pool;
use chase_sets_fulfillment_order_source_runner::creation::address;
use chase_sets_projection_runner::js;
use http::{HeaderValue, StatusCode, header};
use serde_json::{Map, Value, json};

/// `loadSellerShippingState`
const LATEST: &str = "\
SELECT s.current_version, e.stream_version, e.recorded_at, e.event_type, e.payload
FROM event_store_streams s LEFT JOIN event_store_events e
  ON e.stream_id = s.stream_id AND e.stream_version = s.current_version
WHERE s.stream_id = $1";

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

#[derive(Debug, PartialEq)]
struct State<'a> {
    owner: Owner<'a>,
    revision: f64,
    setup: Option<Setup<'a>>,
    support: Option<Support>,
    merged_into: Option<&'a str>,
}

impl<'a> State<'a> {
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

/// `decodeSellerShippingRow` and `setupResult`.
fn told(row: &Row, owner: Owner<'_>) -> Option<Value> {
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
    let setup = setup.map(|setup| {
        json!({
            "origin": setup.origin,
            "labelPreference": setup.preference,
            "shipFromLocationId": setup.location,
        })
    });
    Some(json!({
        "setup": setup,
        "revision": version,
        "recordedAt": recorded_at,
        "supportStatus": status,
    }))
}

fn refused(status: StatusCode, code: &str) -> Answer {
    unkept(Answer::refused(status, code, None))
}

/// Nothing keeps an answer of this route.
fn unkept(mut answer: Answer) -> Answer {
    let no_store = HeaderValue::from_static("no-store");
    answer.headers.push((header::CACHE_CONTROL, no_store));
    answer
}

pub fn invalid() -> Answer {
    refused(StatusCode::BAD_REQUEST, "invalid-input")
}

fn unavailable() -> Answer {
    refused(StatusCode::SERVICE_UNAVAILABLE, "source-unavailable")
}

pub fn forbidden() -> Answer {
    refused(StatusCode::FORBIDDEN, "forbidden")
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
