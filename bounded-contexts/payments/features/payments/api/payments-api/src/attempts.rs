//! What came of a change to a saved method, by the id its caller gave the change:
//! `savedCheckoutInstrumentAttempt` of `runtime.ts`. It has a stream of its own, with one event when it is begun
//! and one when it is done, so the same change asked for again is answered and not made again.

use crate::digest;
use chase_sets_event_store::{NewEvent, Recorded};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

const STARTED: &str = "payments.saved-checkout-instrument-attempt.started.v1";
const COMPLETED: &str = "payments.saved-checkout-instrument-attempt.completed.v1";
const SETUP: &str = "setup";
const DEFAULT: &str = "default";
const REMOVE: &str = "remove";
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

/// What is asked for. One id names one change of any kind.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Change<'a> {
    /// Saves another method, on a page that is left for this address afterwards.
    Setup {
        return_url: &'a str,
        /// Whether the page is Stripe's own.
        is_hosted: bool,
    },
    Default {
        method: &'a str,
    },
    Remove {
        method: &'a str,
    },
}

impl<'a> Change<'a> {
    fn kind(self) -> &'static str {
        match self {
            Self::Setup { .. } => SETUP,
            Self::Default { .. } => DEFAULT,
            Self::Remove { .. } => REMOVE,
        }
    }

    /// The method that is named. A setup gets the name of what it changes when it is begun.
    fn method(self) -> Option<&'a str> {
        match self {
            Self::Setup { .. } => None,
            Self::Default { method } | Self::Remove { method } => Some(method),
        }
    }
}

/// How far a change has come, with the method or the setup it is of.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Come {
    Nowhere,
    /// This very request began it. Nothing else says so later on.
    New(String),
    Begun(String),
    Done(String),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Unlike {
    /// The id was given to another change.
    Another,
    /// The history is not one of such a change.
    Unreadable,
}

/// One change of the methods of one account.
pub struct Attempt<'a> {
    tenant: &'a str,
    account: &'a str,
    change: Change<'a>,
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
        change: Change<'a>,
        id: &str,
    ) -> Self {
        let actor = match grant.filter(|grant| !grant.is_empty()) {
            Some(grant) => format!("grant:{grant}"),
            None => format!("account:{account}"),
        };
        let of = |parts: Value| digest(&js::stringify(&parts));
        let kind = change.kind();
        let (shown, return_url) = match change {
            Change::Setup {
                return_url,
                is_hosted,
            } => (
                Some(if is_hosted { "hosted" } else { "embedded" }),
                Some(return_url),
            ),
            _ => (None, None),
        };
        let named = change.method();
        let fingerprint = of(json!([1, kind, account, actor, named, shown, return_url]));
        let stream = of(json!([account, id]));
        let stream = format!("payments.saved-checkout-instrument-attempt-{stream}");
        let audit = of(json!([stream, fingerprint]));
        Self {
            tenant,
            account,
            change,
            fingerprint,
            stream,
            audit: format!("audit_{kind}_{audit}"),
        }
    }

    /// `target` is the method or the setup it is of.
    pub fn started(&self, target: &str) -> NewEvent {
        let kind = self.change.kind();
        let mut payload = json!({ "version": 1, "kind": kind, "accountId": self.account });
        payload[named(kind)] = target.into();
        payload["fingerprint"] = self.fingerprint.as_str().into();
        event(STARTED, payload)
    }

    /// `has_changed` says whether this attempt made the change, and so left a note of it.
    pub fn completed(&self, target: &str, has_changed: bool) -> NewEvent {
        let kind = self.change.kind();
        let mut payload = json!({ "version": 1, "kind": kind });
        payload[named(kind)] = target.into();
        if self.change.method().is_some() {
            payload["auditId"] = has_changed.then_some(&*self.audit).into();
        }
        event(COMPLETED, payload)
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
        let kind = self.change.kind();
        let target = begun[named(kind)].as_str().unwrap_or_default();
        let is_named = self.change.method().is_none_or(|method| method == target);
        if begun["kind"] != kind || !is_named {
            return Err(Unlike::Unreadable);
        }
        let Some(last) = rest.first() else {
            return Ok(Come::Begun(target.into()));
        };
        let ends = |has_changed| last.event.payload == self.completed(target, has_changed).payload;
        let may_be_unchanged = matches!(self.change, Change::Remove { .. });
        if self.is_own(last, COMPLETED) && (ends(true) || may_be_unchanged && ends(false)) {
            Ok(Come::Done(target.into()))
        } else {
            Err(Unlike::Unreadable)
        }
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
        let hash = text("fingerprint");
        [SETUP, DEFAULT, REMOVE].contains(&kind)
            && payload.as_object().is_some_and(|fields| fields.len() == 5)
            && payload["version"] == 1
            && text("accountId") == self.account
            && !text(named(kind)).is_empty()
            && hash.len() == 64
            && hash.bytes().all(is_small_digit)
    }
}

/// The field that says what a change is of.
fn named(kind: &str) -> &'static str {
    match kind {
        SETUP => "setupReferenceId",
        _ => "instrumentId",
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
    const SETUPS: &str = "b2989426fb00c8deb1c42257817ca966050f20156ecbeba90eb90c0728a7c785";
    const STREAM: &str = "294168f55beb32685bea9ae4e4d337fd7203514ff67d827f4bc74951a191ec83";
    const AUDIT: &str = "5d1723447d274b11ea4c46967b4f4e573eaccfcf861e1b0d53ebc52caea8d9de";

    fn of(grant: Option<&str>, change: Change<'static>) -> Attempt<'static> {
        Attempt::new("tnt_1", "acc_1", grant, change, ID)
    }

    fn attempt(grant: Option<&str>) -> Attempt<'static> {
        of(grant, Change::Default { method: "sci_1" })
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
        let target = of.change.method().unwrap_or("scs_1");
        let events = [of.started(target), of.completed(target, true)];
        (1..)
            .zip(events)
            .map(|(at, event)| recorded(event, at))
            .collect()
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
        assert_eq!(own.come(&whole[..1]), Ok(Come::Begun("sci_1".into())));
        assert_eq!(own.come(&whole), Ok(Come::Done("sci_1".into())));
        // The same id for an agent, for another method or for another kind of change.
        assert_eq!(attempt(Some("agr_1")).come(&whole), Err(Unlike::Another));
        let return_url = "https://shop.example/account/payment-methods";
        for other in [
            Change::Default { method: "sci_2" },
            Change::Remove { method: "sci_1" },
            Change::Setup {
                return_url,
                is_hosted: false,
            },
        ] {
            let other = of(None, other);
            assert_eq!(other.come(&whole), Err(Unlike::Another));
            assert_eq!(own.come(&history(&other)), Err(Unlike::Another));
        }
    }

    #[test]
    fn a_setup_is_named_when_it_is_begun() {
        let return_url = "https://shop.example/account/payment-methods";
        let setup = of(
            None,
            Change::Setup {
                return_url,
                is_hosted: false,
            },
        );
        assert_eq!(setup.fingerprint, SETUPS);
        let whole = history(&setup);
        assert_eq!(setup.come(&whole[..1]), Ok(Come::Begun("scs_1".into())));
        assert_eq!(setup.come(&whole), Ok(Come::Done("scs_1".into())));
        assert_eq!(
            whole[1].event.payload,
            json!({ "version": 1, "kind": "setup", "setupReferenceId": "scs_1" })
        );
        let mut other = whole;
        other[1].event.payload["setupReferenceId"] = "scs_2".into();
        assert_eq!(setup.come(&other), Err(Unlike::Unreadable));
    }

    #[test]
    fn a_method_can_be_removed_without_a_change() {
        let method = "sci_1";
        let removal = of(None, Change::Remove { method });
        let mut whole = history(&removal);
        assert_eq!(removal.come(&whole), Ok(Come::Done(method.into())));
        whole[1].event.payload["auditId"] = Value::Null;
        assert_eq!(removal.come(&whole), Ok(Come::Done(method.into())));
        whole[1].event.payload["auditId"] = "audit_1".into();
        assert_eq!(removal.come(&whole), Err(Unlike::Unreadable));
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
