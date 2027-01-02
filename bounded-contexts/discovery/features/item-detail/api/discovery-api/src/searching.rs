//! A search for items: `GET /items` of `search/api/route.ts` and `searchItems` of its runtime.

use crate::{
    NAME, maker,
    meaning::{Asked, Outcome, Told, told},
    routes::collation,
    search::{Reads, Shared, Statements, Unserved, failed, vocabulary},
    signals::{self, Signals, Took},
};
use chase_sets_api_mounts::{
    Acting, Answer, Caller, Failed, Hosted, Query,
    rows::{unread, whole},
};
use chase_sets_discovery_search_paging::lexical::text::TextPreparer;
use chase_sets_discovery_search_request::{
    ItemSearch, SearchActor, SearchObservation, SearchOutcomePort, SearchResponse,
    SearchSessionAppend, complete_item_search,
};
use chase_sets_event_store::{
    AppendIdentified, Context, Expected, Identified, NewEvent, Pool, Trace, append_identified,
};
use discovery_seller_overlay::{collation::EnglishOfferCollation, projection::OfferCollation};
use serde_json::{Value, json};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use tracing::Instrument;

/// What was found, what is told of the search, and how Voyage did.
type Retrieved = (
    Result<SearchResponse, Failed>,
    Option<SearchObservation>,
    (Outcome, Duration),
);

pub struct Searching {
    collation: Arc<EnglishOfferCollation>,
    shared: Arc<Shared>,
    /// None where only the TypeScript API can search. The host hands the route back to it.
    meaning: Option<Told>,
    signals: Signals,
}

impl Searching {
    /// The one of this host. What it asks Voyage and what it counts is bounded for all that search.
    pub fn shared(hosted: &Hosted) -> Arc<Self> {
        let collation = collation(hosted);
        hosted.shared(|| Self::new(hosted, collation))
    }

    fn new(hosted: &Hosted, collation: Arc<EnglishOfferCollation>) -> Self {
        Self {
            shared: Arc::new(Shared::new(&hosted.database(NAME), collation.clone())),
            collation,
            meaning: told(|name| hosted.setting(name).map(str::to_owned)),
            signals: Signals::for_service(),
        }
    }

    /// Where whatever else counts waits for its turn.
    pub fn turns(&self) -> Statements {
        self.shared.turns()
    }

    /// The items found. That somebody signed in searches is kept once for each session, and nobody
    /// is refused what was found because it could not be.
    pub async fn items(
        &self,
        db: &Pool,
        query: &Query,
        (caller, acting): (Option<&Caller>, Option<&Acting>),
        trace: Option<Trace>,
    ) -> Result<Answer, Failed> {
        let search = || ItemSearch::from_query(query.raw());
        let found = self.find(db, search, trace.as_ref()).await;
        let context = caller.map(|caller| maker::context(caller, trace));
        let sessions = &Sessions(db.clone());
        let actor = actor(caller, acting);
        let found = complete_item_search(found, actor, context.as_ref(), sessions).await?;
        answer(found)
    }

    /// What a search finds, counted and timed.
    pub async fn find(
        &self,
        db: &Pool,
        search: impl FnOnce() -> ItemSearch,
        trace: Option<&Trace>,
    ) -> Result<SearchResponse, Failed> {
        let begun = Instant::now();
        let search = search();
        let normalization = begun.elapsed();
        let (found, seen, waited) = self.retrieve(db, &search).await;
        if let Err(failed) = &found {
            signals::failed(trace.map(|trace| trace.trace_id.as_str()), failed);
        }
        if let Some(seen) = seen {
            let total = begun.elapsed();
            let took = Took {
                normalization,
                retrieval: total.saturating_sub(normalization),
                total,
            };
            self.signals.searched(&seen, &took, waited);
        }
        found
    }

    async fn retrieve(&self, db: &Pool, search: &ItemSearch) -> Retrieved {
        let unread = |failed| {
            let never = (Outcome::NotAttempted, Duration::ZERO);
            (Err(failed), search.unread(), never)
        };
        let meanings = match &self.meaning {
            None => {
                return unread(Failed(
                    "this process has no key to search by meaning".into(),
                ));
            }
            Some(Told::Off) => None,
            Some(Told::By(meanings)) => Some(meanings),
        };
        let expansions = &match vocabulary(db).await {
            Ok(expansions) => expansions,
            Err(failed) => return unread(failed),
        };
        let signals = self.signals.clone();
        let record = move |outcome, took| signals.asked(outcome, took);
        let asked = meanings.map(|meanings| Asked::new(meanings.clone(), record));
        let port = &Reads::sharing(db, &self.shared);
        let text = TextPreparer { port, expansions };
        let collation = self.collation.clone();
        let compare = move |left: &str, right: &str| collation.compare_text(left, right);
        let read = search
            .read(port, &text, asked.as_ref(), asked.is_some(), compare)
            .await;
        let waited = asked.map_or((Outcome::NotAttempted, Duration::ZERO), |asked| {
            asked.waited()
        });
        (read.response.map_err(failed), read.observation, waited)
    }
}

/// Whose session it is. A guest's checkout is one, under the name it also has as a membership.
/// Someone an agent acts for has none here.
fn actor<'a>(caller: Option<&'a Caller>, acting: Option<&'a Acting>) -> SearchActor<'a> {
    let Some(caller) = caller else {
        return SearchActor::Anonymous;
    };
    let session = acting.and_then(|acting| {
        let guest = || Some(&acting.membership_id).filter(|id| id.starts_with("guest:"));
        acting.session_id.as_ref().or_else(guest)
    });
    session.map_or(SearchActor::Agent, |session_id| SearchActor::Human {
        account_id: &caller.account_id,
        session_id,
    })
}

fn answer(found: SearchResponse) -> Result<Answer, Failed> {
    body(found).map(Answer::ok)
}

/// What the page of a search says.
pub fn body(mut found: SearchResponse) -> Result<Value, Failed> {
    // They are most of the page, so they are not copied.
    let items = found.take_items();
    let mut body = serde_json::to_value(found).map_err(|_| unread())?;
    body["items"] = items.into_iter().map(Value::Object).collect();
    // As JavaScript writes a whole number.
    for name in ["total", "lexicalCount"] {
        if let Some(number) = body[name].as_f64().and_then(whole) {
            body[name] = number.into();
        }
    }
    Ok(body)
}

struct Sessions(Pool);

impl SearchOutcomePort for Sessions {
    type Context = Context;
    type Error = Unserved;

    /// To its end, also when whoever searches has gone. A session that is known already is a
    /// conflict, which nobody is told of.
    async fn append_search_session(
        &self,
        context: &Context,
        append: SearchSessionAppend<'_>,
    ) -> Result<(), Unserved> {
        let (db, context) = (self.0.clone(), context.clone());
        let SearchSessionAppend {
            stream_id: stream,
            events: [event],
            ..
        } = append;
        let events = [Identified {
            id: event.event_id,
            event: NewEvent {
                kind: event.event_type,
                payload: json!({
                    "accountId": event.payload.account_id,
                    "sessionId": event.payload.session_id,
                }),
                metadata: Value::Null,
            },
        }];
        let appended = async move {
            let next = AppendIdentified {
                stream: &stream,
                expected: Expected::Version(0),
                context: &context,
                events: &events,
            };
            let mut session = db.session().await?;
            append_identified(&mut session, &[next]).await?;
            Ok(())
        };
        let appended = tokio::spawn(appended.instrument(tracing::Span::current())).await;
        let lost = |_| Err(Failed(format!("{NAME} lost a search session")));
        appended.unwrap_or_else(lost).map_err(Unserved)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_session_and_a_guests_checkout_are_told_and_nobody_elses() {
        let caller = Caller {
            tenant_id: "tnt_identity".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions: Vec::new(),
        };
        let told = |membership_id: &str, session_id: Option<&str>| {
            let acting = Acting {
                membership_id: membership_id.into(),
                role_key: "owner".into(),
                session_id: session_id.map(str::to_owned),
                withheld: Vec::new(),
                grant_id: None,
                signed_in_at: None,
                scopes: None,
            };
            match actor(Some(&caller), Some(&acting)) {
                SearchActor::Human { session_id, .. } => Some(session_id.to_owned()),
                SearchActor::Agent | SearchActor::Anonymous => None,
            }
        };
        assert_eq!(told("mbr_1", Some("ses_1")).as_deref(), Some("ses_1"));
        assert_eq!(told("guest:gct_1", None).as_deref(), Some("guest:gct_1"));
        assert_eq!(told("mbr_1", None), None);
        assert!(matches!(actor(None, None), SearchActor::Anonymous));
        assert!(matches!(actor(Some(&caller), None), SearchActor::Agent));
    }
}
