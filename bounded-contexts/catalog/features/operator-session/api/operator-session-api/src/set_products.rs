//! The products of a set that an operator saw at TCGplayer, as their browser extension sends them: in
//! parts, and then an end that names them. `createTcgplayerSealedProductObservationPost` of
//! `sealed-product-observations.ts`. Nothing here asks TCGplayer.

pub(crate) mod cards;
pub(crate) mod contract;
pub(crate) mod links;
mod pokemon;

use crate::{
    CATALOG, OperatorSession, Refused, grants,
    requests::tell,
    set_names::{REQUEST, is_uuid, sent, sha256},
    turn::{self, WRITES, lost},
};
use chase_sets_api_mounts::{Answer, Call};
use chase_sets_catalog_scope_sync_batch_runner::postgres::{
    Closed, Settings,
    products::{self, Added, Open, Sent, Taken, add, parts, settle, take},
};
use chase_sets_catalog_sync_scope_planner::game;
use chase_sets_event_store::{DbError, Type, column};
use chase_sets_projection_runner::postgres::{Error, Handler};
use contract::{LARGEST_END, LARGEST_PART, Part, Said, said};
use http::StatusCode;
use serde_json::{Value, json};
use std::sync::Arc;
use tokio_postgres::Client;

/// Which part an answer is. Without it, it is the end: `sealedPartHeader`.
pub const PART: &str = "x-catalog-sealed-part-index";

const UNAVAILABLE: &str = "source-observations-unavailable";

/// The unit a request for products is of.
const UNIT: &str = "SELECT job.payload->'scope'->>'ingestionUnitKey'
     FROM catalog_set_name_requests request
     JOIN catalog_source_observation_integration_durable_jobs job USING (job_id)
     WHERE request.request_id = $1::uuid AND job.job_kind = 'extension-sealed-products'";

/// The events a transaction appended, by their ids and positions.
type Events = Vec<(String, i64)>;

enum Done {
    Told(Value, Option<Closed>, Events),
    Not(Taken),
    /// The request stays open, and nothing was changed.
    Refused(StatusCode, &'static str),
    /// The links were not written, and the request stays open.
    Unwritten(Error),
}

const fn conflict(code: &'static str) -> Done {
    Done::Refused(StatusCode::CONFLICT, code)
}

/// The request a call with a grant ends, if it ends one.
pub fn ended(call: &Call) -> Option<String> {
    let request = call.header(REQUEST).filter(|id| is_uuid(id))?;
    (call.header(PART).is_none() && grants::sent(call).is_some()).then_some(request)
}

impl OperatorSession {
    /// Whether this is the end of an answer with sealed products. What becomes of those only the TypeScript
    /// API knows yet, so it is asked before anything else is done. It finds the parts where this host keeps
    /// them.
    pub async fn ends_sealed(&self, request: Option<String>) -> Result<bool, Refused> {
        let Some(request) = request else {
            return Ok(false);
        };
        let unit = async {
            let mut session = self.catalog.session().await?;
            let rows = session.query(UNIT, &[(&request, Type::TEXT)]).await?;
            let unit: Option<Option<String>> =
                rows.first().map(|row| column(row, 0)).transpose()?;
            Ok::<_, DbError>(unit)
        };
        let unit = unit.await.map_err(lost)?;
        let is_of_cards = |unit: Option<String>| {
            let unit = unit.as_deref().unwrap_or_default();
            game::cards_line(unit).is_some()
        };
        Ok(unit.is_some_and(|unit| !is_of_cards(unit)))
    }

    pub async fn set_products(
        &self,
        call: Call,
        imports: &Arc<Settings>,
    ) -> Result<Answer, Refused> {
        let sender = self.observer(grants::sent(&call)).await?;
        let refused = |code| Refused::told(StatusCode::BAD_REQUEST, code);
        let request = call.header(REQUEST).filter(|id| is_uuid(id));
        let request = request.ok_or_else(|| refused("invalid-observation-request"))?;
        let environment = self.environment(&call)?;
        let part = call.header(PART);
        let most = part.as_ref().map_or(LARGEST_END, |_| LARGEST_PART);
        let body = sent(call.body, most).await?;
        let value: Value = serde_json::from_slice(&body).map_err(|_| refused("invalid-body"))?;
        let said = said(&value, part.as_deref()).ok_or_else(|| refused("invalid-body"))?;
        drop(value);

        let sent = Sent {
            request,
            grant: sender.grant.clone(),
            environment,
            digest: sha256(&body),
            part: match &said {
                Said::Part(part) => Some(part.index),
                _ => None,
            },
        };
        let (bytes, imports) = (body.len(), imports.clone());
        drop(body);
        let wakes = self.catalog.wakes().is_some();
        let turn = turn::taken(&self.catalog, WRITES).await?;
        let work = async move |client: &Client, awaited: &dyn Fn() -> bool| {
            let mut handler = Handler::for_request(client, awaited, CATALOG, wakes);
            let open = match take(&handler, &imports, &sent).await? {
                Taken::Open(open) => open,
                not => return Ok(Done::Not(not)),
            };
            match said {
                Said::Part(part) => keep(&handler, &open, &part, bytes).await,
                said => end(&mut handler, &open, said, &sender.user).await,
            }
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
                call.commits.record_ids(CATALOG, events);
                closed.iter().for_each(tell);
                Ok(Answer::ok(receipt))
            }
            Done::Not(Taken::Stale(closed)) => {
                // Where that is not stored, the next question closes the request.
                if turn.commit().await.is_ok() {
                    tell(&closed);
                }
                Err(refused("observation-request-closed"))
            }
            Done::Refused(status, code) => {
                let _ = turn.rollback().await;
                Err(Refused::told(status, code))
            }
            Done::Unwritten(why) => {
                let _ = turn.rollback().await;
                Err(Refused::later(UNAVAILABLE, &format!("{why:?}")))
            }
            Done::Not(not) => {
                let _ = turn.rollback().await;
                match not {
                    Taken::Before(receipt) => Ok(Answer::ok(receipt)),
                    Taken::Part => {
                        let part = part.and_then(|part| part.parse::<i32>().ok());
                        Ok(Answer::ok(told(part.unwrap_or_default())))
                    }
                    Taken::NoGrant => Err(Refused::no_grant()),
                    Taken::OtherPart => Err(refused("observation-part-conflict")),
                    _ => Err(refused("observation-request-closed")),
                }
            }
        }
    }
}

/// What is said of a part that is kept.
fn told(part: i32) -> Value {
    json!({ "kind": "part", "partIndex": part })
}

async fn keep(
    handler: &Handler<'_>,
    open: &Open,
    part: &Part,
    bytes: usize,
) -> Result<Done, Error> {
    if !part.answers(open) {
        return Ok(conflict("observation-set-mismatch"));
    }
    let kept = products::Part {
        index: part.index,
        bytes,
        products: &part.products,
        post: &part.post,
    };
    Ok(match add(handler, open, kept).await? {
        Added::Kept => Done::Told(told(part.index), None, Events::new()),
        Added::Twice => conflict("observation-product-duplicate"),
        Added::TooMuch => Done::Refused(
            StatusCode::PAYLOAD_TOO_LARGE,
            "observation-answer-too-large",
        ),
    })
}

/// Keeps what all parts are about, or why there is nothing, and closes the request.
async fn end(
    handler: &mut Handler<'_>,
    open: &Open,
    said: Said,
    user: &str,
) -> Result<Done, Error> {
    const MISMATCH: &str = "observation-manifest-mismatch";
    let parts = parts(handler, open).await?;
    let (receipt, end) = match said {
        Said::Nothing(code, detail) => {
            if !parts.is_empty() {
                return Ok(conflict(MISMATCH));
            }
            let mut receipt =
                json!({ "kind": "failure", "code": code, "endpointCode": detail.endpoint });
            if let Some(shape) = &detail.shape {
                receipt["responseShape"] = shape.clone();
            }
            (receipt, products::End::Failed(code, detail))
        }
        Said::End(end) => {
            if !end.names(&parts) {
                return Ok(conflict(MISMATCH));
            }
            let is_of_cards = open.cards_line().is_some();
            let done = match parts.is_empty() {
                true => links::Done::default(),
                // Those of sealed products were left to the TypeScript API.
                false if !is_of_cards => return Err(Error::State),
                false => match links::link(handler, open, user).await {
                    Ok(done) => done,
                    Err(links::Failed::Unwritten(why)) => return Ok(Done::Unwritten(why)),
                    Err(links::Failed::Otherwise(why)) => return Err(why),
                },
            };
            let receipt = json!({
                "kind": "complete",
                "productCount": end.count,
                "verifiedEmpty": end.is_empty,
                "recorded": done.linked,
                "changed": 0,
                "unchanged": done.same,
                "candidateCount": 0,
                "exclusions": done.left_out,
            });
            let unlinked = is_of_cards.then(|| receipt["exclusions"].clone());
            let count = usize::try_from(end.count).map_err(|_| Error::State)?;
            (receipt, products::End::Products(count, unlinked))
        }
        Said::Part(_) => return Err(Error::State),
    };
    let closed = settle(handler, open, &receipt, end).await?;
    Ok(Done::Told(receipt, closed, handler.told()))
}
