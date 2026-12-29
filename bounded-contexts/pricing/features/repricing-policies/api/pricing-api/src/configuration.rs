//! What a seller last asked of a policy or of the halt, and what of it is in force: `status` and `list`
//! of `configuration.ts`, with `configuration-receipt.ts` and the halt of `configuration-state.ts`.
//! `writer.rs` has the changes.

use crate::{Row, rules};
use chase_sets_api_mounts::{
    Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use serde_json::{Value, json};
use std::collections::HashMap;

/// `repricingPolicyConfigurationKey`
pub fn policy_key(account: &str, policy: &str) -> String {
    format!("pricing.repricing-policy:{account}:{policy}")
}

/// `repricingHaltConfigurationKey`
pub fn halt_key(account: &str) -> String {
    format!("{HALT}{account}")
}

const HALT: &str = "pricing.repricing-halt:";

/// `RepricingConfigurationStatus`, whose request is as its caller is told of it.
#[derive(Debug, PartialEq)]
pub struct Status {
    pub installed: i64,
    /// None while the first request of its kind waits.
    state: Option<Value>,
    requested: i64,
    request: Option<Value>,
}

impl Status {
    /// What is told when nothing was ever asked: the stream alone says what is in force. Until a
    /// request is installed the stream says it as well.
    pub fn of(found: Option<Self>, state: Value, version: i64) -> Self {
        match found {
            Some(status) => Self {
                state: status.state.or(Some(state)),
                ..status
            },
            None => Self {
                installed: version,
                state: Some(state),
                requested: version,
                request: None,
            },
        }
    }

    /// What is in force.
    pub fn state(&self) -> Value {
        self.state.clone().unwrap_or_default()
    }

    pub fn told(&self) -> Value {
        json!({
            "installedRevision": self.installed,
            "installedState": self.state,
            "requestedRevision": self.requested,
            "request": self.request,
        })
    }
}

/// A request with what proves it: that what was prepared is still what was asked, and that what was
/// installed is what was prepared.
pub const PROVEN: &str = "jsonb_build_object('requestKey', request.request_key, 'receipt', request.receipt, \
    'isKept', encode(sha256(convert_to(request.prepared, 'UTF8')), 'hex') = request.prepared_hash, \
    'isPrepared', CASE WHEN request.receipt->>'status' = 'applied' \
        THEN request.prepared::jsonb->'state' = request.receipt->'state' ELSE true END)";

/// What a [`Head`] is read from.
pub const HEAD: &str = "head.creation_revision, head.requested_revision, head.installed_revision, \
    (SELECT count(*) = head.requested_revision - head.creation_revision AND (count(*) = 0 \
        OR min(one.requested_revision) = head.creation_revision + 1 \
        AND max(one.requested_revision) = head.requested_revision) \
    FROM pricing_repricing_configuration_requests AS one WHERE one.key = head.key) AS is_whole";

fn request(revision: &str) -> String {
    format!(
        "(SELECT {PROVEN} FROM pricing_repricing_configuration_requests AS request \
        WHERE request.key = head.key AND request.requested_revision = {revision})"
    )
}

/// One statement sees one moment. The TypeScript reads the same in several, under the lock that
/// writers take.
pub fn statuses(of: &str) -> String {
    let requested = request("head.requested_revision");
    let installed = request("head.installed_revision");
    format!(
        "SELECT head.key, {HEAD}, {requested} AS requested, \
            CASE WHEN head.installed_revision > head.creation_revision THEN {installed} END AS installed \
        FROM pricing_repricing_configuration_heads AS head WHERE {of}"
    )
}

/// The status of each key of which anything was ever asked.
pub async fn read(db: &Pool, keys: &[&str]) -> Result<HashMap<String, Status>, Failed> {
    let asked = statuses("head.key = ANY($1::text[])");
    let found = rows::all(db, &asked, &[Bind::Texts(keys)]).await?;
    let found = found.into_iter().map(|row| {
        let status = status(&row).ok_or_else(unread)?;
        Ok((crate::text(&row, "key")?.to_owned(), status))
    });
    found.collect()
}

/// The status of one.
pub async fn read_one(db: &Pool, key: &str) -> Result<Option<Status>, Failed> {
    Ok(read(db, &[key]).await?.remove(key))
}

/// The requests of an account that wait, at most a hundred.
pub async fn waiting(db: &Pool, account: &str) -> Result<Vec<Value>, Failed> {
    let of = "head.seller_account_id = $1 AND head.installed_revision < head.requested_revision \
        ORDER BY head.key LIMIT 100";
    let found = rows::all(db, &statuses(of), &[Bind::Text(account)]).await?;
    let requests = found
        .iter()
        .map(|row| status(row).and_then(|status| status.request));
    requests.collect::<Option<Vec<_>>>().ok_or_else(unread)
}

/// The revisions of a key: when it was first asked for, what is in force and what was last asked.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Head {
    pub created: i64,
    pub installed: i64,
    pub requested: i64,
}

impl Head {
    /// None where a request of the key is missing.
    pub fn read(row: &Row) -> Option<Self> {
        let revision = |name: &str| row.get(name)?.as_i64().filter(|it| *it >= 0);
        let head = Self {
            created: revision("creation_revision")?,
            installed: revision("installed_revision")?,
            requested: revision("requested_revision")?,
        };
        let is_ordered = head.created <= head.installed && head.installed <= head.requested;
        (is_ordered && row.get("is_whole")? == true).then_some(head)
    }
}

/// Whether a value is the state of what a key names.
pub fn is_state(key: &str, state: &Value) -> bool {
    if key.starts_with(HALT) {
        is_halt(state)
    } else {
        rules::is_policy(state)
    }
}

/// The TypeScript throws where this is none.
pub fn status(row: &Row) -> Option<Status> {
    let key = row.get("key")?.as_str()?;
    let head = Head::read(row)?;
    let (installed, requested) = (head.installed, head.requested);
    let state = match row.get("installed")? {
        Value::Null if installed == head.created => None,
        one => {
            let receipt = receipt(key, one, installed, head)?;
            Some(receipt.get("state")?.clone())
        }
    };
    let request = receipt(key, row.get("requested")?, requested, head)?;
    // What is in force is the last request, or an earlier one while the last waits.
    let is_applied = request["status"] == "applied";
    (is_applied == (installed == requested)).then_some(Status {
        installed,
        state,
        requested,
        request: Some(request),
    })
}

/// `receipt` with `parseRepricingConfigurationReceipt`, of the request for one revision of a key. The
/// last one there is cannot have been replaced.
pub fn receipt(of: &str, found: &Value, revision: i64, head: Head) -> Option<Value> {
    let receipt = found["receipt"].as_object()?;
    let has = |name: &str| receipt.contains_key(name);
    let key = receipt.get("requestKey")?.as_str()?;
    let is_bound = found["isKept"] == true
        && found["isPrepared"] == true
        && found["requestKey"] == key
        && (1..=200).contains(&js::length(key))
        && revision > 0
        && receipt.get("requestedRevision")? == revision;
    if !is_bound {
        return None;
    }
    let mut told = json!({ "requestKey": key, "requestedRevision": revision });
    let is_installed = has("state") || has("installedRevision");
    let is_replaced = has("replacingRevision");
    match receipt.get("status")?.as_str()? {
        "accepted-pending" if !is_installed && !is_replaced => {
            told["status"] = "accepted-pending".into();
        }
        "superseded-by-revision" if !is_installed && revision < head.requested => {
            let next = receipt.get("replacingRevision");
            let next = next.filter(|next| **next == revision + 1)?;
            told["status"] = "superseded-by-revision".into();
            told["replacingRevision"] = next.clone();
        }
        "applied" if !is_replaced && receipt.get("installedRevision")? == revision => {
            let state = receipt.get("state").filter(|state| is_state(of, state))?;
            told["status"] = "applied".into();
            told["installedRevision"] = revision.into();
            told["state"] = state.clone();
        }
        _ => return None,
    }
    Some(told)
}

/// `parseRepricingHaltState`
fn is_halt(state: &Value) -> bool {
    let (engaged, released) = (state.get("engagedAt"), state.get("releasedAt"));
    let is_time = |at: Option<&Value>| at.is_some_and(|at| at.is_null() || is_time(at));
    let is_told = |at: Option<&Value>| at.is_some_and(|at| !at.is_null());
    let is_timed = is_time(engaged) && is_time(released);
    match state["engaged"].as_bool() {
        Some(true) => is_timed && is_told(engaged),
        Some(false) => is_timed && (!is_told(engaged) || is_told(released)),
        None => false,
    }
}

/// A text `Date.parse` reads.
pub fn is_time(at: &Value) -> bool {
    at.as_str()
        .is_some_and(|at| matches!(time::parse(at), Parsed::Ms(_)))
}

pub fn unread() -> Failed {
    Failed("a stored repricing configuration cannot be read".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    const AT: &str = "2026-12-01T10:00:00.000Z";

    fn engaged() -> Value {
        json!({ "engaged": true, "engagedAt": AT, "releasedAt": null })
    }

    fn applied(revision: i64) -> Value {
        json!({ "requestKey": "key", "isKept": true, "isPrepared": true, "receipt": {
            "requestKey": "key", "requestedRevision": revision, "status": "applied",
            "installedRevision": revision, "state": engaged(),
        } })
    }

    fn pending(revision: i64) -> Value {
        json!({ "requestKey": "key", "isKept": true, "isPrepared": true, "receipt": {
            "requestKey": "key", "requestedRevision": revision, "status": "accepted-pending",
        } })
    }

    fn row(revisions: [i64; 3], installed: Value, requested: Value) -> Row {
        let [creation, installed_at, requested_at] = revisions;
        let row = json!({
            "key": halt_key("acc_1"), "creation_revision": creation, "installed_revision": installed_at,
            "requested_revision": requested_at, "is_whole": true, "installed": installed, "requested": requested,
        });
        row.as_object().unwrap().clone()
    }

    #[test]
    fn a_status_says_what_holds_and_what_waits() {
        let told = status(&row([1, 3, 3], applied(3), applied(3))).unwrap();
        assert_eq!(told.state, Some(engaged()));
        assert_eq!(told.request.unwrap()["installedRevision"], 3);
        let told = status(&row([1, 2, 4], applied(2), pending(4))).unwrap();
        let request =
            json!({ "requestKey": "key", "requestedRevision": 4, "status": "accepted-pending" });
        let expected = Status {
            installed: 2,
            state: Some(engaged()),
            requested: 4,
            request: Some(request),
        };
        assert_eq!(told, expected);
        // Nothing asked for was installed yet, so the stream says what holds.
        let told = status(&row([1, 1, 2], Value::Null, pending(2))).unwrap();
        assert_eq!(told.state, None);
        let told = Status::of(Some(told), json!("stream"), 9);
        assert_eq!((told.state(), told.installed), (json!("stream"), 1));
        let told = Status::of(None, json!("stream"), 9).told();
        assert_eq!(told["installedRevision"], 9);
        assert_eq!(told["requestedRevision"], 9);
        assert_eq!(told["request"], Value::Null);
    }

    #[test]
    fn a_history_that_does_not_hold_together_is_refused() {
        for (revisions, installed, requested) in [
            ([3, 2, 4], applied(2), pending(4)),
            ([1, 4, 3], applied(4), applied(3)),
            // Nothing was ever asked, though there is a head.
            ([1, 1, 1], Value::Null, Value::Null),
            ([1, 2, 4], Value::Null, pending(4)),
            ([1, 2, 4], pending(2), pending(4)),
            ([1, 3, 3], applied(3), pending(3)),
            ([1, 2, 3], applied(2), applied(3)),
            ([1, 2, 4], applied(2), pending(3)),
        ] {
            let told = status(&row(revisions, installed, requested));
            assert_eq!(told, None, "{revisions:?}");
        }
        let mut part = row([1, 3, 3], applied(3), applied(3));
        part.insert("is_whole".into(), false.into());
        assert_eq!(status(&part), None);
    }

    #[test]
    fn a_receipt_is_bound_to_its_request() {
        let key = halt_key("acc_1");
        let head = Head {
            created: 1,
            installed: 3,
            requested: 4,
        };
        let changed = |name: &str, value: Value| {
            let mut found = applied(3);
            *found.pointer_mut(name).unwrap() = value;
            receipt(&key, &found, 3, head)
        };
        assert!(changed("/requestKey", json!("key")).is_some());
        for (name, value) in [
            ("/isKept", json!(false)),
            ("/isPrepared", json!(false)),
            ("/isPrepared", Value::Null),
            ("/requestKey", json!("another")),
            ("/receipt", Value::Null),
            ("/receipt/requestKey", json!("another")),
            ("/receipt/requestedRevision", json!(2)),
            ("/receipt/installedRevision", json!(2)),
            ("/receipt/state", json!({})),
            ("/receipt/status", json!("accepted-pending")),
            ("/receipt/status", json!("superseded-by-revision")),
            ("/receipt/status", Value::Null),
        ] {
            assert_eq!(changed(name, value.clone()), None, "{name} {value}");
        }
        let mut replaced = pending(3);
        replaced["receipt"]["replacingRevision"] = 4.into();
        assert_eq!(receipt(&key, &replaced, 3, head), None);
        replaced["receipt"]["status"] = "superseded-by-revision".into();
        let told = receipt(&key, &replaced, 3, head);
        assert_eq!(told.as_ref(), Some(&replaced["receipt"]));
        let last = Head {
            requested: 3,
            ..head
        };
        assert_eq!(receipt(&key, &replaced, 3, last), None);
        replaced["receipt"]["replacingRevision"] = 5.into();
        assert_eq!(receipt(&key, &replaced, 3, head), None);
        let long = "k".repeat(201);
        let mut long_key = pending(3);
        long_key["requestKey"] = long.clone().into();
        long_key["receipt"]["requestKey"] = long.into();
        assert_eq!(receipt(&key, &long_key, 3, head), None);
    }

    #[test]
    fn a_halt_says_since_when() {
        for (state, holds) in [
            (engaged(), true),
            (
                json!({ "engaged": false, "engagedAt": null, "releasedAt": null }),
                true,
            ),
            (
                json!({ "engaged": false, "engagedAt": AT, "releasedAt": AT }),
                true,
            ),
            (
                json!({ "engaged": false, "engagedAt": AT, "releasedAt": null }),
                false,
            ),
            (
                json!({ "engaged": true, "engagedAt": null, "releasedAt": null }),
                false,
            ),
            (
                json!({ "engaged": true, "engagedAt": "", "releasedAt": null }),
                false,
            ),
            (json!({ "engaged": true, "engagedAt": AT }), false),
            (json!({ "engagedAt": AT, "releasedAt": null }), false),
            (Value::Null, false),
        ] {
            assert_eq!(is_halt(&state), holds, "{state}");
        }
    }
}
