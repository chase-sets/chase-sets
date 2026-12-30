//! What came of a change to a saved method, by the id its caller gave the change:
//! `savedCheckoutInstrumentAttempt` of `runtime.ts`. It has a stream of its own, with one event when it is begun
//! and one when it is done, so the same change asked for again is answered and not made again.

use crate::digest;
use chase_sets_event_store::{NewEvent, Recorded};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

const STARTED: &str = "payments.saved-checkout-instrument-attempt.started.v1";
const COMPLETED: &str = "payments.saved-checkout-instrument-attempt.completed.v1";
/// The change this host makes. The TypeScript makes the other two, and one id names one change of any kind.
const KIND: &str = "default";
const KINDS: [&str; 3] = ["setup", KIND, "remove"];
/// `SAVED_CHECKOUT_INSTRUMENT_ATTEMPT_MAX_EVENTS`
pub const MOST_EVENTS: usize = 10;

/// `CANONICAL_ATTEMPT_UUID_V4`
pub fn is_id(text: &str) -> bool {
    text.len() == 36
        && text.bytes().enumerate().all(|(at, byte)| match at {
            8 | 13 | 18 | 23 => byte == b'-',
            14 => byte == b'4',
            19 => b"89ab".contains(&byte),
            _ => is_small_digit(byte),
        })
}

fn is_small_digit(byte: u8) -> bool {
    matches!(byte, b'0'..=b'9' | b'a'..=b'f')
}

/// How far a change has come.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Come {
    Nowhere,
    Begun,
    Done,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Unlike {
    /// The id was given to another change.
    Another,
    /// The history is not one of such a change.
    Unreadable,
}

/// One account making one method the one it pays with.
pub struct Attempt<'a> {
    tenant: &'a str,
    account: &'a str,
    method: &'a str,
    fingerprint: String,
    pub stream: String,
    pub audit: String,
}

impl<'a> Attempt<'a> {
    /// `grant` is the one an agent acts under.
    pub fn new(
        tenant: &'a str,
        account: &'a str,
        grant: Option<&str>,
        method: &'a str,
        id: &str,
    ) -> Self {
        let actor = match grant.filter(|grant| !grant.is_empty()) {
            Some(grant) => format!("grant:{grant}"),
            None => format!("account:{account}"),
        };
        let of = |parts: Value| digest(&js::stringify(&parts));
        // The last two are what only the setup of a method has.
        let fingerprint = of(json!([1, KIND, account, actor, method, null, null]));
        let stream = of(json!([account, id]));
        let stream = format!("payments.saved-checkout-instrument-attempt-{stream}");
        let audit = of(json!([stream, fingerprint]));
        Self {
            tenant,
            account,
            method,
            fingerprint,
            stream,
            audit: format!("audit_{KIND}_{audit}"),
        }
    }

    pub fn started(&self) -> NewEvent {
        event(
            STARTED,
            json!({
                "version": 1,
                "kind": KIND,
                "accountId": self.account,
                "instrumentId": self.method,
                "fingerprint": self.fingerprint,
            }),
        )
    }

    pub fn completed(&self) -> NewEvent {
        event(
            COMPLETED,
            json!({
                "version": 1,
                "kind": KIND,
                "instrumentId": self.method,
                "auditId": self.audit,
            }),
        )
    }

    /// `history` is all there is, from the first version on.
    pub fn come(&self, history: &[Recorded]) -> Result<Come, Unlike> {
        let Some((first, rest)) = history.split_first() else {
            return Ok(Come::Nowhere);
        };
        let begun = &first.event.payload;
        if !self.is_own(first, STARTED) || !self.is_beginning(begun) || rest.len() > 1 {
            return Err(Unlike::Unreadable);
        }
        if begun["fingerprint"] != self.fingerprint {
            return Err(Unlike::Another);
        }
        if begun["kind"] != KIND || begun["instrumentId"] != self.method {
            return Err(Unlike::Unreadable);
        }
        let Some(last) = rest.first() else {
            return Ok(Come::Begun);
        };
        let is_end = self.is_own(last, COMPLETED) && last.event.payload == self.completed().payload;
        is_end.then_some(Come::Done).ok_or(Unlike::Unreadable)
    }

    fn is_own(&self, recorded: &Recorded, kind: &str) -> bool {
        recorded.event.kind == kind
            && recorded.tenant_id == self.tenant
            && recorded.event.for_account_id == self.account
    }

    /// `parseStarted`, of a change of any kind.
    fn is_beginning(&self, payload: &Value) -> bool {
        let text = |name: &str| payload[name].as_str().unwrap_or_default();
        let kind = text("kind");
        let target = match kind {
            "setup" => "setupReferenceId",
            _ => "instrumentId",
        };
        let hash = text("fingerprint");
        KINDS.contains(&kind)
            && payload.as_object().is_some_and(|fields| fields.len() == 5)
            && payload["version"] == 1
            && text("accountId") == self.account
            && !text(target).is_empty()
            && hash.len() == 64
            && hash.bytes().all(is_small_digit)
    }
}

fn event(kind: &'static str, payload: Value) -> NewEvent {
    NewEvent {
        kind,
        payload,
        metadata: Value::Null,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_event_store::Stored;

    const ID: &str = "0f4c1b1e-7f1a-4a5e-9b1c-0123456789ab";
    // What `savedCheckoutInstrumentAttempt` makes of the same.
    const OWN: &str = "aa535a7e2318f73983efb2653764860309c3ea60c376007e7d63ad5ae5c14df7";
    const AGENTS: &str = "93c4c9394fc77fba599001715290c08ae3480c48b243f5b008759ccb7d5740bd";
    const STREAM: &str = "294168f55beb32685bea9ae4e4d337fd7203514ff67d827f4bc74951a191ec83";
    const AUDIT: &str = "5d1723447d274b11ea4c46967b4f4e573eaccfcf861e1b0d53ebc52caea8d9de";

    fn attempt(grant: Option<&str>) -> Attempt<'static> {
        Attempt::new("tnt_1", "acc_1", grant, "sci_1", ID)
    }

    fn recorded(event: NewEvent, version: i64) -> Recorded {
        Recorded {
            event: Stored {
                id: format!("evt_{version}"),
                version,
                position: version,
                kind: event.kind.into(),
                payload: event.payload,
                metadata: json!({}),
                performed_by_user_id: "usr_1".into(),
                for_account_id: "acc_1".into(),
            },
            tenant_id: "tnt_1".into(),
            occurred_at: "2026-12-01T00:00:00.000Z".into(),
            recorded_at: "2026-12-01T00:00:00.000Z".into(),
        }
    }

    fn history(of: &Attempt<'_>) -> Vec<Recorded> {
        vec![recorded(of.started(), 1), recorded(of.completed(), 2)]
    }

    #[test]
    fn an_id_is_a_random_uuid_in_small_digits() {
        assert!(is_id(ID));
        for other in [
            "",
            "0F4C1B1E-7F1A-4A5E-9B1C-0123456789AB",
            "0f4c1b1e-7f1a-5a5e-9b1c-0123456789ab",
            "0f4c1b1e-7f1a-4a5e-7b1c-0123456789ab",
            "0f4c1b1e7f1a4a5e9b1c0123456789ab",
            "0f4c1b1e-7f1a-4a5e-9b1c-0123456789ab\n",
            "0f4c1b1e-7f1a-4a5e-9b1c-0123456789\u{e9}",
        ] {
            assert!(!is_id(other), "{other}");
        }
    }

    #[test]
    fn a_change_is_named_as_the_typescript_names_it() {
        let own = attempt(None);
        assert_eq!(own.fingerprint, OWN);
        let stream = format!("payments.saved-checkout-instrument-attempt-{STREAM}");
        assert_eq!(own.stream, stream);
        assert_eq!(own.audit, format!("audit_default_{AUDIT}"));
        assert_eq!(attempt(Some("")).fingerprint, OWN);
        let agents = attempt(Some("agr_1"));
        assert_eq!(agents.fingerprint, AGENTS);
        assert_eq!(agents.stream, stream);
    }

    #[test]
    fn a_change_has_come_as_far_as_its_history() {
        let own = attempt(None);
        let whole = history(&own);
        assert_eq!(own.come(&[]), Ok(Come::Nowhere));
        assert_eq!(own.come(&whole[..1]), Ok(Come::Begun));
        assert_eq!(own.come(&whole), Ok(Come::Done));
        // The same id for an agent, for another method or for another kind of change.
        assert_eq!(attempt(Some("agr_1")).come(&whole), Err(Unlike::Another));
        let other = Attempt::new("tnt_1", "acc_1", None, "sci_2", ID);
        assert_eq!(other.come(&whole), Err(Unlike::Another));
        let mut setup = whole[0].clone();
        setup.event.payload = json!({
            "version": 1, "kind": "setup", "accountId": "acc_1", "setupReferenceId": "scs_1",
            "fingerprint": AGENTS,
        });
        assert_eq!(own.come(&[setup]), Err(Unlike::Another));
    }

    #[test]
    fn a_history_nobody_writes_is_not_read() {
        let own = attempt(None);
        let whole = history(&own);
        let changed = |at: usize, change: &dyn Fn(&mut Recorded)| {
            let mut history = whole.clone();
            change(&mut history[at]);
            own.come(&history)
        };
        let mut told = vec![
            own.come(&whole[1..]),
            own.come(&[whole.clone(), whole[1..].to_vec()].concat()),
            changed(0, &|one| one.tenant_id = "tnt_2".into()),
            changed(1, &|one| one.event.for_account_id = "acc_2".into()),
            changed(1, &|one| one.event.kind = STARTED.into()),
        ];
        for (at, name, value) in [
            (0, "version", json!(2)),
            (0, "kind", json!("other")),
            (0, "kind", json!("remove")),
            (0, "kind", json!("setup")),
            (0, "accountId", json!("acc_2")),
            (0, "instrumentId", json!("")),
            (0, "instrumentId", json!("sci_2")),
            (0, "fingerprint", json!(5)),
            (0, "fingerprint", json!("AB".repeat(32))),
            (0, "more", json!(1)),
            (1, "version", json!(2)),
            (1, "kind", json!("remove")),
            (1, "instrumentId", json!("sci_2")),
            (1, "auditId", Value::Null),
            (1, "more", json!(1)),
        ] {
            told.push(changed(at, &|one| one.event.payload[name] = value.clone()));
        }
        for (at, told) in told.into_iter().enumerate() {
            assert_eq!(told, Err(Unlike::Unreadable), "{at}");
        }
    }
}
