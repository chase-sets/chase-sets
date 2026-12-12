//! The search-session fact carried by a completed public item search.
//! This crate does not authenticate requests or own the event store.

use std::future::Future;

use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::SearchResponse;

/// Classified by the API host from authenticated request state, never from
/// the search query or from an unauthenticated header.
pub enum SearchActor<'a> {
    Anonymous,
    Agent,
    Human {
        account_id: &'a str,
        session_id: &'a str,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchSessionAppend<'a> {
    pub stream_id: String,
    pub expected_version: &'static str,
    pub events: [SearchSessionEvent<'a>; 1],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchSessionEvent<'a> {
    pub event_id: String,
    pub event_type: &'static str,
    pub payload: SearchSessionPayload<'a>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchSessionPayload<'a> {
    pub account_id: &'a str,
    pub session_id: &'a str,
}

impl<'a> SearchSessionAppend<'a> {
    fn started(account_id: &'a str, session_id: &'a str) -> Self {
        let mut digest = Sha256::new();
        digest.update(b"discovery:search-session:");
        digest.update(session_id.as_bytes());
        let suffix = format!("{:x}", digest.finalize());
        Self {
            stream_id: format!("discovery.search-session-{suffix}"),
            expected_version: "no_stream",
            events: [SearchSessionEvent {
                event_id: format!("evt_search_{suffix}"),
                event_type: "discovery.search-session.started",
                payload: SearchSessionPayload {
                    account_id,
                    session_id,
                },
            }],
        }
    }
}

/// The host supplies its existing tenant/audit context and append capability.
/// A response cannot endow this port with any additional write authority.
pub trait SearchOutcomePort: Sync {
    type Context: Sync;
    type Error;

    fn append_search_session(
        &self,
        context: &Self::Context,
        append: SearchSessionAppend<'_>,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send;
}

/// Complete the public item-search operation. Publication is best effort,
/// including on a repeat of the stream's create-only append.
pub async fn complete_item_search<E, P: SearchOutcomePort>(
    retrieval: Result<SearchResponse, E>,
    actor: SearchActor<'_>,
    context: Option<&P::Context>,
    publisher: &P,
) -> Result<SearchResponse, E> {
    complete(retrieval, actor, context, publisher).await
}

async fn complete<T, E, P: SearchOutcomePort>(
    retrieval: Result<T, E>,
    actor: SearchActor<'_>,
    context: Option<&P::Context>,
    publisher: &P,
) -> Result<T, E> {
    let response = retrieval?;
    if let (
        SearchActor::Human {
            account_id,
            session_id,
        },
        Some(context),
    ) = (actor, context)
    {
        let _ = publisher
            .append_search_session(
                context,
                SearchSessionAppend::started(account_id, session_id),
            )
            .await;
    }
    Ok(response)
}

#[cfg(test)]
mod tests {
    use std::{
        collections::BTreeSet,
        pin::pin,
        sync::Mutex,
        task::{Context, Poll, Waker},
    };

    use serde_json::{Value, json};

    use super::*;

    const SUFFIX: &str = "a6d532ce5fc13e315ce3278e1d10d3c53e158578deacdb81607e746a967f2724";

    #[derive(Default)]
    struct Recorder {
        attempts: Mutex<Vec<(String, Value)>>,
        streams: Mutex<BTreeSet<String>>,
        refused: bool,
    }

    impl SearchOutcomePort for Recorder {
        type Context = String;
        type Error = &'static str;

        async fn append_search_session(
            &self,
            context: &String,
            append: SearchSessionAppend<'_>,
        ) -> Result<(), &'static str> {
            self.attempts
                .lock()
                .unwrap()
                .push((context.clone(), serde_json::to_value(&append).unwrap()));
            if self.refused {
                return Err("fixture unavailable");
            }
            if !self.streams.lock().unwrap().insert(append.stream_id) {
                return Err("concurrency_conflict");
            }
            Ok(())
        }
    }

    fn ready<T>(future: impl Future<Output = T>) -> T {
        match pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
            Poll::Ready(value) => value,
            Poll::Pending => panic!("recording append unexpectedly blocked"),
        }
    }

    fn human(session_id: &str) -> SearchActor<'_> {
        SearchActor::Human {
            account_id: "acc_1",
            session_id,
        }
    }

    #[test]
    fn successful_human_search_preserves_stream_identity_and_forwards_context() {
        let publisher = Recorder::default();
        let tenant = String::from("tnt_fixture");
        let other_tenant = String::from("tnt_other");
        for (session, context) in [
            ("ses_1", &tenant),
            ("ses_1", &tenant),
            ("ses_2", &tenant),
            ("ses_1", &other_tenant),
        ] {
            assert_eq!(
                ready(complete(
                    Ok::<_, ()>("response"),
                    human(session),
                    Some(context),
                    &publisher
                )),
                Ok("response")
            );
        }
        // The stream ID is keyed by session in the incumbent store. Tenant
        // remains append metadata, not a new namespace for duplicate events.
        assert_eq!(publisher.streams.lock().unwrap().len(), 2);
        let attempts = publisher.attempts.lock().unwrap();
        assert_eq!(attempts.len(), 4);
        assert_eq!(
            attempts[0],
            (
                tenant,
                json!({
                    "streamId": format!("discovery.search-session-{SUFFIX}"),
                    "expectedVersion": "no_stream",
                    "events": [{
                        "eventId": format!("evt_search_{SUFFIX}"),
                        "eventType": "discovery.search-session.started",
                        "payload": {"accountId": "acc_1", "sessionId": "ses_1"}
                    }]
                }),
            )
        );
        assert_eq!(attempts[0], attempts[1]);
        assert_ne!(attempts[2].1["streamId"], attempts[0].1["streamId"]);
        assert_eq!(attempts[3].0, other_tenant);
        assert_eq!(attempts[3].1, attempts[0].1);
    }

    #[test]
    fn only_a_completed_human_search_with_context_may_publish() {
        let publisher = Recorder::default();
        let tenant = String::from("tnt_fixture");
        for actor in [SearchActor::Anonymous, SearchActor::Agent] {
            assert_eq!(
                ready(complete(
                    Ok::<_, ()>("response"),
                    actor,
                    Some(&tenant),
                    &publisher
                )),
                Ok("response")
            );
        }
        assert_eq!(
            ready(complete(
                Ok::<_, ()>("response"),
                human("ses_1"),
                None,
                &publisher
            )),
            Ok("response")
        );
        assert_eq!(
            ready(complete::<(), _, _>(
                Err("search refused"),
                human("ses_1"),
                Some(&tenant),
                &publisher
            )),
            Err("search refused")
        );
        assert!(publisher.attempts.lock().unwrap().is_empty());
    }

    #[test]
    fn event_store_failure_keeps_the_successful_search_response() {
        let publisher = Recorder {
            refused: true,
            ..Recorder::default()
        };
        let tenant = String::from("tnt_fixture");
        assert_eq!(
            ready(complete(
                Ok::<_, ()>("response"),
                human("ses_1"),
                Some(&tenant),
                &publisher
            )),
            Ok("response")
        );
        assert_eq!(publisher.attempts.lock().unwrap().len(), 1);
        assert!(publisher.streams.lock().unwrap().is_empty());
    }
}
