//! The names of a line's sets that an operator saw at TCGplayer, as their browser extension sends them:
//! `createTcgplayerSetNameObservationPost` of `set-name-observations.ts`. Nothing here asks TCGplayer.

pub(crate) mod contract;

use crate::{
    CATALOG, OperatorSession, Refused, grants,
    requests::tell,
    turn::{self, PATIENCE, WRITES, lost},
};
use chase_sets_api_mounts::{Answer, Body, Call, Commits};
use chase_sets_catalog_provider_scope_refresh_runner::postgres::extension::{
    Kept, Sender, record, record_failure,
};
use chase_sets_catalog_scope_sync_batch_runner::postgres::{
    Closed, Settings,
    answered::{Brought, FAILURES, Sent, Taken, settle, take},
};
use chase_sets_projection_runner::postgres::{Error, Handler};
use contract::{Listed, Unfit};
use http::StatusCode;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use tokio_postgres::Client;

/// Names the request that is answered: `setNameRequestHeader`.
pub const REQUEST: &str = "x-catalog-observation-request-v2";

const UNAVAILABLE: &str = "scope-observations-unavailable";

/// What the extension says.
enum Said {
    Sets(Listed),
    /// One of [`FAILURES`].
    Nothing(&'static str),
}

/// The events a transaction appended, by their ids and positions.
type Events = Vec<(String, i64)>;

enum Done {
    Told(Value, Option<Closed>, Events),
    Not(Taken),
}

impl OperatorSession {
    pub async fn set_names(&self, call: Call, imports: &Arc<Settings>) -> Result<Answer, Refused> {
        let sender = self.observer(grants::sent(&call)).await?;
        let refused = |code| Refused::told(StatusCode::BAD_REQUEST, code);
        let request = match call.header(REQUEST) {
            None => None,
            Some(id) if is_uuid(&id) => Some((id, self.environment(&call)?)),
            Some(_) => return Err(refused("invalid-observation-request")),
        };
        let body = sent(call.body, contract::LARGEST).await?;
        let text = std::str::from_utf8(&body).map_err(|_| refused("invalid-body"))?;
        // An answer is compared as it came, so nothing of it is dropped, and with a mark it is no JSON.
        let bare = text.strip_prefix('\u{feff}').filter(|_| request.is_none());
        let value: Value =
            serde_json::from_str(bare.unwrap_or(text)).map_err(|_| refused("invalid-body"))?;
        let failure = || {
            let said = contract::closed(&value, &["failure"])?["failure"].as_str()?;
            FAILURES.into_iter().find(|code| *code == said)
        };
        let said = match request.as_ref().and_then(|_| failure()) {
            Some(code) => Said::Nothing(code),
            None => Said::Sets(contract::listed(&value).map_err(|unfit| match unfit {
                Unfit::Body => refused("invalid-body"),
                Unfit::Line => {
                    Refused::told(StatusCode::UNPROCESSABLE_ENTITY, "product-line-unsupported")
                }
            })?),
        };
        let told = match (request, said) {
            (Some((request, environment)), said) => {
                let sent = Sent {
                    request,
                    grant: sender.grant.clone(),
                    environment,
                    digest: sha256(&body),
                    line: match &said {
                        Said::Sets(listed) => Some(listed.line),
                        Said::Nothing(_) => None,
                    },
                };
                let imports = imports.clone();
                self.answered(sent, said, sender, imports, &call.commits)
                    .await?
            }
            (None, Said::Sets(listed)) => self.seen(listed, sender, &call.commits).await?,
            // Only an answer to a request says that there is nothing.
            (None, Said::Nothing(_)) => return Err(refused("invalid-body")),
        };
        Ok(Answer::ok(told))
    }

    /// Keeps what answers a request, and closes the request, in one transaction.
    async fn answered(
        &self,
        sent: Sent,
        said: Said,
        sender: Sender,
        imports: Arc<Settings>,
        commits: &Commits,
    ) -> Result<Value, Refused> {
        let wakes = self.catalog.wakes().is_some();
        let is_list = sent.line.is_some();
        let turn = turn::taken(&self.catalog, WRITES).await?;
        let work = async move |client: &Client, awaited: &dyn Fn() -> bool| {
            let mut handler = Handler::for_request(client, awaited, CATALOG, wakes);
            let open = match take(&handler, &imports, &sent).await? {
                Taken::Open(open) => open,
                not => return Ok(Done::Not(not)),
            };
            let (kept, brought) = match &said {
                Said::Sets(Listed { line, sets }) => {
                    let kept = record(&mut handler, *line, sets, &sender).await?;
                    (kept, Brought::Options(kept.observed))
                }
                Said::Nothing(code) => (Kept::default(), Brought::Nothing(code)),
            };
            let receipt = receipt(kept);
            let closed = settle(&handler, &open, &receipt, brought).await?;
            Ok(Done::Told(receipt, closed, handler.told()))
        };
        let (mut turn, done) = turn.lend(work).await.map_err(lost)?;
        let done = done.map_err(|why| match why {
            Error::State => Refused::later(UNAVAILABLE, "what is stored does not fit together"),
            why => Refused::unavailable(&format!("{why:?}")),
        })?;
        let refused = |code| Refused::told(StatusCode::CONFLICT, code);
        match done {
            Done::Told(receipt, closed, events) => {
                turn.commit().await.map_err(lost)?;
                commits.record_ids(CATALOG, events);
                closed.iter().for_each(tell);
                Ok(receipt)
            }
            Done::Not(Taken::Stale(closed)) => {
                // Where that is not stored, the next question closes the request.
                if turn.commit().await.is_ok() {
                    tell(&closed);
                }
                Err(refused("observation-request-closed"))
            }
            Done::Not(not) => {
                let _ = turn.rollback().await;
                match not {
                    Taken::Before(receipt) if is_list => Ok(json!({
                        "observationCount": receipt["observationCount"],
                        "newObservationCount": receipt["newObservationCount"],
                        "mappingsProposed": receipt["mappingsProposed"],
                    })),
                    Taken::Before(receipt) => Ok(receipt),
                    Taken::NoGrant => Err(Refused::no_grant()),
                    Taken::OtherLine => Err(refused("observation-line-mismatch")),
                    _ => Err(refused("observation-request-closed")),
                }
            }
        }
    }

    /// Keeps what nobody asked for. Where it cannot be kept, the provider's schedule says so.
    async fn seen(
        &self,
        listed: Listed,
        sender: Sender,
        commits: &Commits,
    ) -> Result<Value, Refused> {
        let wakes = self.catalog.wakes().is_some();
        let turn = turn::taken(&self.catalog, WRITES).await?;
        let by = sender.clone();
        let work = async move |client: &Client, awaited: &dyn Fn() -> bool| {
            let mut handler = Handler::for_request(client, awaited, CATALOG, wakes);
            let kept = record(&mut handler, listed.line, &listed.sets, &by).await?;
            Ok::<_, Error>((kept, handler.told()))
        };
        let why = match turn.lend(work).await {
            Ok((mut turn, Ok((kept, events)))) => {
                turn.commit().await.map_err(lost)?;
                commits.record_ids(CATALOG, events);
                return Ok(receipt(kept));
            }
            Ok((mut turn, Err(why))) => {
                // The next turn waits for the lock of this one.
                let _ = turn.rollback().await;
                format!("{why:?}")
            }
            Err(why) => why.to_string(),
        };
        self.not_kept(sender).await;
        Err(Refused::later(UNAVAILABLE, &why))
    }

    /// As far as it goes: the answer is the same without.
    async fn not_kept(&self, sender: Sender) {
        let Ok(turn) = turn::taken(&self.catalog, WRITES).await else {
            return;
        };
        let work = async move |client: &Client, awaited: &dyn Fn() -> bool| {
            let handler = Handler::for_request(client, awaited, CATALOG, false);
            record_failure(&handler, &sender).await
        };
        if let Ok((mut turn, Ok(()))) = turn.lend(work).await {
            let _ = turn.commit().await;
        }
    }
}

fn receipt(kept: Kept) -> Value {
    json!({
        "observationCount": kept.observed,
        "newObservationCount": kept.new,
        "mappingsProposed": kept.proposed,
    })
}

/// `readBody`, with the codes of what the extension saw.
pub(crate) async fn sent(body: Body, most: usize) -> Result<Vec<u8>, Refused> {
    let read = tokio::time::timeout(PATIENCE, body.read_up_to(most)).await;
    let (status, code) = match read {
        Ok(Ok(sent)) => return Ok(sent.to_vec()),
        // No room to read a body at all is the host's to tell.
        Ok(Err(answer)) if answer.status == StatusCode::SERVICE_UNAVAILABLE => {
            return Err(Refused(answer));
        }
        Ok(Err(answer)) if answer.status == StatusCode::PAYLOAD_TOO_LARGE => {
            (answer.status, "body-too-large")
        }
        Ok(Err(_)) => (StatusCode::BAD_REQUEST, "invalid-body"),
        Err(_) => (StatusCode::REQUEST_TIMEOUT, "request-timeout"),
    };
    Err(Refused::told(status, code))
}

pub(crate) fn sha256(text: &[u8]) -> String {
    let digest = Sha256::digest(text);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// In small letters, as the requests have theirs.
pub(crate) fn is_uuid(text: &str) -> bool {
    text.len() == 36
        && text.bytes().enumerate().all(|(at, byte)| match at {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => matches!(byte, b'0'..=b'9' | b'a'..=b'f'),
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_request_is_named_in_small_letters() {
        let id = "0123abcd-0123-4567-89ab-0123456789ab";
        assert!(is_uuid(id));
        assert!(!is_uuid(&id.to_uppercase()));
        assert!(!is_uuid(&id[1..]));
        assert!(!is_uuid(&id.replace('-', "0")));
    }

    #[test]
    fn a_receipt_has_its_members_in_order() {
        let kept = Kept {
            observed: 2,
            new: 1,
            proposed: 0,
        };
        let text = r#"{"observationCount":2,"newObservationCount":1,"mappingsProposed":0}"#;
        assert_eq!(receipt(kept).to_string(), text);
    }
}
