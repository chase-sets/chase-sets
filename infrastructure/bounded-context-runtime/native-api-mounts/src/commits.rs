//! What a write tells its caller about the events it stored, so that a later read can wait for
//! them. `writeConsistencyHeaders` in api-mounts.ts, and the encodings of contracts/http.

use crate::{Answer, coerce};
use chase_sets_event_store::Stored;
use chase_sets_projection_runner::js;
use http::{HeaderName, HeaderValue};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex, PoisonError},
};

/// A receipt becomes part of a redirect and then a request header, and nginx refuses an answer
/// whose headers pass 4 KB.
const LONGEST_RECEIPT: usize = 2_000;
const LONGEST_IDS: usize = 1_000;

#[derive(Debug)]
struct Commit {
    context: &'static str,
    position: i64,
    event: String,
}

/// Every event a request has committed, in order. Only what is committed belongs here: an event of
/// a transaction that rolls back never happened.
#[derive(Clone, Debug, Default)]
pub struct Commits(Arc<Mutex<Vec<Commit>>>);

impl Commits {
    pub fn record(&self, context: &'static str, stored: &[Stored]) {
        let events = stored
            .iter()
            .map(|event| (event.id.clone(), event.position));
        self.record_ids(context, events);
    }

    /// The same of events known by their id and position alone.
    pub fn record_ids(
        &self,
        context: &'static str,
        events: impl IntoIterator<Item = (String, i64)>,
    ) {
        let commits = events.into_iter().map(|(event, position)| Commit {
            context,
            position,
            event,
        });
        let mut all = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        all.extend(commits);
    }

    /// Names what others stored for this request before its own, as the TypeScript does, which takes theirs from
    /// the answers they gave.
    pub fn put_first(&self, theirs: &Self) {
        let taken = |commits: &Self| {
            std::mem::take(&mut *commits.0.lock().unwrap_or_else(PoisonError::into_inner))
        };
        let mut all = taken(theirs);
        all.append(&mut taken(self));
        *self.0.lock().unwrap_or_else(PoisonError::into_inner) = all;
    }

    /// How far one context has to be read to have read of all this.
    pub fn position(&self, context: &str) -> Option<i64> {
        let commits = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let of = commits.iter().filter(|commit| commit.context == context);
        of.map(|commit| commit.position).max()
    }

    /// The same as an answer tells it in its body, for a context that asked another to store something:
    /// `createPostWriteTokenPayloadFromSources`. None where nothing was stored.
    pub fn told(&self) -> Option<Value> {
        let commits = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let highest = commits.iter().map(|commit| commit.position).max()?;
        let sources = sources(&commits);
        let ids: Vec<&str> = sources.values().flat_map(|(_, ids)| ids.clone()).collect();
        Some(json!({
            "mode": "eventual",
            "commitPosition": highest.to_string(),
            "commitEventIds": ids,
            "commitPositions": listed(&sources),
        }))
    }

    /// The answer's headers. None for a request that stored nothing. They go on an error answer
    /// too, since what it committed first has happened.
    pub fn headers(&self) -> Vec<(&'static str, String)> {
        let commits = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let Some(highest) = commits.iter().map(|commit| commit.position).max() else {
            return Vec::new();
        };
        let sources = sources(&commits);
        let mut ids: Vec<&str> = Vec::new();
        for commit in commits.iter() {
            if !ids.contains(&commit.event.as_str()) {
                ids.push(&commit.event);
            }
        }
        let mut headers = vec![
            ("chase-sets-consistency", "eventual".to_owned()),
            ("chase-sets-commit-position", highest.to_string()),
            ("chase-sets-commit-receipt", receipt(sources)),
        ];
        let ids = ids.join(",");
        if ids.len() <= LONGEST_IDS {
            headers.push(("chase-sets-commit-event-ids", ids));
        }
        headers
    }
}

impl Answer {
    /// Names events that an earlier request stored, for a `GET` that tells what became of it: a read after this one
    /// can then wait for them. The host itself names nothing on the answer of a `GET`.
    pub fn telling(mut self, context: &'static str, earlier: &[Stored]) -> Self {
        let commits = Commits::default();
        commits.record(context, earlier);
        for (name, value) in commits.headers() {
            // Percent-escapes, digits and ids: always a header's text.
            if let Ok(value) = HeaderValue::try_from(value) {
                self.headers.push((HeaderName::from_static(name), value));
            }
        }
        self
    }
}

/// Of each context the last position, and the events in the order they were stored.
type Sources<'a> = BTreeMap<&'a str, (i64, Vec<&'a str>)>;

fn sources(commits: &[Commit]) -> Sources<'_> {
    let mut sources = Sources::new();
    for commit in commits {
        let (position, events) = sources.entry(commit.context).or_default();
        *position = commit.position.max(*position);
        if !events.contains(&commit.event.as_str()) {
            events.push(&commit.event);
        }
    }
    sources
}

fn listed(sources: &Sources<'_>) -> Value {
    let told = |(context, (position, events)): (&&str, &(i64, Vec<&str>))| {
        json!({
            "sourceContextName": context,
            "maxGlobalPosition": position.to_string(),
            "eventIds": events,
        })
    };
    sources.iter().map(told).collect()
}

/// `encodeCommitReceipt`: while it is too long, the sources with the most events leave their ids
/// out and are waited for by position alone.
fn receipt(mut sources: Sources<'_>) -> String {
    loop {
        let encoded = coerce::encode_uri_component(&js::stringify(&listed(&sources)));
        let most = sources
            .values()
            .map(|(_, events)| events.len())
            .max()
            .unwrap_or(0);
        if encoded.len() <= LONGEST_RECEIPT || most == 0 {
            return encoded;
        }
        for (_, events) in sources.values_mut() {
            if events.len() == most {
                events.clear();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stored(position: i64, id: String) -> Stored {
        Stored {
            id,
            version: 1,
            position,
            kind: "a.b".into(),
            payload: json!({}),
            metadata: json!({}),
            performed_by_user_id: "usr_1".into(),
            for_account_id: "acc_1".into(),
        }
    }

    fn header(commits: &Commits, name: &str) -> Option<String> {
        let found = commits.headers().into_iter().find(|(key, _)| *key == name);
        found.map(|(_, value)| value)
    }

    #[test]
    fn a_request_that_stored_nothing_says_nothing() {
        assert!(Commits::default().headers().is_empty());
        assert_eq!(Commits::default().told(), None);
    }

    #[test]
    fn what_another_context_stored_is_told_whole() {
        let commits = Commits::default();
        commits.record("lists", &[stored(8, "evt_2".into())]);
        commits.record(
            "carts",
            &[stored(9, "evt_3".into()), stored(7, "evt_1".into())],
        );
        commits.record("lists", &[stored(8, "evt_2".into())]);
        let receipt = json!({
            "mode": "eventual",
            "commitPosition": "9",
            "commitEventIds": ["evt_3", "evt_1", "evt_2"],
            "commitPositions": [
                { "sourceContextName": "carts", "maxGlobalPosition": "9", "eventIds": ["evt_3", "evt_1"] },
                { "sourceContextName": "lists", "maxGlobalPosition": "8", "eventIds": ["evt_2"] },
            ],
        });
        assert_eq!(commits.told(), Some(receipt));
    }

    #[test]
    fn an_answer_names_what_an_earlier_request_stored() {
        let earlier = stored(7, "evt_1".into());
        let commits = Commits::default();
        commits.record("a", std::slice::from_ref(&earlier));
        let answer = Answer::ok(Value::Null).telling("a", &[earlier]);
        let told = answer.headers.iter();
        let told: Vec<(&str, String)> = told
            .map(|(name, value)| (name.as_str(), value.to_str().unwrap().to_owned()))
            .collect();
        assert_eq!(told, commits.headers());
        assert!(Answer::ok(Value::Null).telling("a", &[]).headers.is_empty());
    }

    #[test]
    fn a_context_is_read_as_far_as_its_last_event() {
        let commits = Commits::default();
        assert_eq!(commits.position("a"), None);
        for (context, position) in [("a", 7), ("b", 9), ("a", 8)] {
            commits.record(context, &[stored(position, format!("evt_{position}"))]);
        }
        let read = ["a", "b", "c"].map(|context| commits.position(context));
        assert_eq!(read, [Some(8), Some(9), None]);
    }

    /// The expected receipt is `encodeCommitReceipt`'s for the same sources.
    #[test]
    fn a_write_names_every_source_once_with_its_highest_position() {
        let commits = Commits::default();
        commits.record(
            "collections",
            &[stored(7, "evt_1".into()), stored(8, "evt_2".into())],
        );
        commits.clone().record("auth", &[stored(3, "evt_3".into())]);
        assert_eq!(
            commits.headers(),
            [
                ("chase-sets-consistency", "eventual".to_owned()),
                ("chase-sets-commit-position", "8".to_owned()),
                (
                    "chase-sets-commit-receipt",
                    "%5B%7B%22sourceContextName%22%3A%22auth%22%2C%22maxGlobalPosition%22%3A%223%22%2C%22eventIds%22%3A%5B%22evt_3%22%5D%7D%2C%7B%22sourceContextName%22%3A%22collections%22%2C%22maxGlobalPosition%22%3A%228%22%2C%22eventIds%22%3A%5B%22evt_1%22%2C%22evt_2%22%5D%7D%5D".to_owned()
                ),
                ("chase-sets-commit-event-ids", "evt_1,evt_2,evt_3".to_owned()),
            ]
        );
    }

    #[test]
    fn what_others_stored_is_named_first() {
        let (own, theirs) = (Commits::default(), Commits::default());
        own.record("auth", &[stored(9, "evt_1".into())]);
        theirs.record("identity", &[stored(4, "evt_2".into())]);
        own.put_first(&theirs);
        assert!(theirs.headers().is_empty());
        let ids = header(&own, "chase-sets-commit-event-ids");
        assert_eq!(ids.as_deref(), Some("evt_2,evt_1"));
        let position = header(&own, "chase-sets-commit-position");
        assert_eq!(position.as_deref(), Some("9"));
    }

    #[test]
    fn a_long_receipt_keeps_positions_and_drops_the_longest_list_of_ids() {
        let commits = Commits::default();
        let many: Vec<_> = (0..60).map(|n| stored(n, format!("evt_{n:026}"))).collect();
        commits.record("collections", &many);
        commits.record("auth", &[stored(99, "evt_a".into())]);
        let receipt = header(&commits, "chase-sets-commit-receipt").unwrap();
        assert!(receipt.len() <= LONGEST_RECEIPT);
        assert!(receipt.contains("evt_a") && !receipt.contains("evt_0"));
        assert!(receipt.contains("%2259%22"), "{receipt}");
        assert_eq!(header(&commits, "chase-sets-commit-event-ids"), None);
    }
}
