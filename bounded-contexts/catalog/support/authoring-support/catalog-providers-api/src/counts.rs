//! What a count of Scrydex's sets would take, before anybody pays for it: a quote is made of a selection, and
//! told again with what became of it. `quoteCounts` and `getCountQuote` of `scope-sync-batches/api/count-runtime.ts`.
//! Scrydex is not asked for these two. `acquire.rs` has what pays for a quote.

mod acquire;
mod kept;
mod selected;
#[cfg(test)]
mod tests;

pub use acquire::acquired;

use crate::{batch::Selection, confirm::HELD, ledger, routes::Asking};
use catalog_scope_sync_count_quote::{
    CountAccountSlot, CountAcquireError, CountQuoteContext, CountQuoteIssuingPorts,
    CountQuoteRequest, CountSelectionReads, CountSelectionResolution, NewCountQuote,
    ObservedCountAuthority, QuoteId, QuoteOwner, ReadRetainedQuoteError, issue_count_quote,
    read_preparation_quote, read_retained_count_authority, read_retained_quote,
};
use chase_sets_api_mounts::{
    Acting, Answer, Call, Caller, Failed, PLATFORM_ADMIN, Query, rows, sites::Sites,
};
use chase_sets_catalog_api::{dates, requests::Stop};
use chase_sets_event_store::room::changes_only_databases;
use chase_sets_projection_runner::{js, postgres::Error, time};
use http::{HeaderValue, Method, StatusCode, header};
use kept::Kept;
#[cfg(test)]
pub use selected::RECORDS;
use serde_json::{
    Value, json,
    value::{RawValue, to_raw_value},
};

/// The one way to ask for a quote beside what it is.
const PREPARATION: &str = "preparation";

/// `adminCountAccess`: who may ask for counts, and from where.
pub fn is_admitted(method: &Method, call: &Call, acting: Option<&Acting>, sites: Sites) -> bool {
    let is_own = || {
        call.header("origin") == Some(sites.public(call))
            && call.header("sec-fetch-site").as_deref() != Some("cross-site")
    };
    acting.is_some_and(|acting| acting.role_key == PLATFORM_ADMIN)
        && (*method == Method::GET || is_own())
}

pub fn forbidden() -> Answer {
    Answer::refused(StatusCode::FORBIDDEN, "forbidden", None)
}

/// Nobody in between keeps what is told of counts.
pub fn unkept(mut answer: Answer) -> Answer {
    if !answer.is_relayed() {
        let value = HeaderValue::from_static("no-store");
        answer.headers.push((header::CACHE_CONTROL, value));
    }
    answer
}

fn invalid() -> Stop {
    let code = "invalid-count-request";
    Stop::Told(Answer::refused(StatusCode::BAD_REQUEST, code, None))
}

/// `CountAcquisitionRefused`
fn refused() -> Stop {
    let [code, message] = HELD;
    Stop::Told(Answer::error(StatusCode::CONFLICT, code, message))
}

fn owner(caller: &Caller) -> QuoteOwner {
    QuoteOwner::from_admitted_context(&caller.tenant_id, &caller.account_id, &caller.user_id)
}

fn slot(asking: &Asking) -> Result<CountAccountSlot, Stop> {
    let slot = ledger::slot(&asking.environment);
    Ok(slot.ok_or_else(|| Failed("counts are not kept natively here".into()))?)
}

/// What was sent: a selection, and the most that it may take.
fn asked(sent: &Value) -> Result<(&Value, Option<f64>), Stop> {
    let members = sent.as_object().ok_or_else(invalid)?;
    if !members
        .keys()
        .all(|name| name == "selection" || name == "cap")
    {
        return Err(invalid());
    }
    let selection = members.get("selection").unwrap_or(&Value::Null);
    let Some(cap) = members.get("cap") else {
        return Ok((selection, None));
    };
    let cap = cap.as_f64().filter(|cap| cap.fract() == 0.0);
    let cap = cap.filter(|cap| (0.0..=10_000.0).contains(cap));
    Ok((selection, Some(cap.ok_or_else(invalid)?)))
}

/// `parseSelection`: a selection that can be read, as it was sent but for the blanks around its texts.
fn said(sent: &Value) -> Value {
    let text = |value: &Value| {
        let text = value.as_str().map(js::trim);
        text.filter(|text| !text.is_empty()).map(str::to_owned)
    };
    if sent["mode"] == "ids" {
        let ids = sent["scopeRecordIds"].as_array().into_iter().flatten();
        let ids: Vec<_> = ids.map(text).collect();
        return json!({ "mode": "ids", "scopeRecordIds": ids });
    }
    let query = &sent["query"];
    json!({
        "mode": "matching-scope",
        "query": {
            "productDomain": text(&query["productDomain"]),
            "scopeKind": text(&query["scopeKind"]),
            "languageCode": text(&query["languageCode"]),
        },
    })
}

pub async fn quote(asking: &Asking, caller: &Caller, sent: &Value) -> Result<Answer, Stop> {
    let (selection, cap) = asked(sent)?;
    Selection::read(selection)?;
    changes_only_databases();
    let selection = to_raw_value(&said(selection)).map_err(|_| rows::unread())?;
    let mut desk = Desk {
        asking,
        slot: slot(asking)?,
        quote_id: Some(ledger::new_id(&mut asking.catalog.session().await?).await?),
    };
    let request = CountQuoteRequest {
        owner: &owner(caller),
        selection: &selection,
        cap,
    };
    match issue_count_quote(request, &mut desk).await {
        Ok(quote) => Ok(Answer::written(quote.get().to_owned())),
        Err(CountAcquireError::Refused(_)) => Err(refused()),
        Err(CountAcquireError::Ledger(stop) | CountAcquireError::Resolve(stop)) => Err(stop),
    }
}

/// One quote that is made.
struct Desk<'a> {
    asking: &'a Asking,
    slot: CountAccountSlot,
    quote_id: Option<String>,
}

impl CountSelectionReads for Desk<'_> {
    type ResolveError = Stop;

    async fn resolve_count_selection(
        &mut self,
        selection: &RawValue,
    ) -> Result<CountSelectionResolution, Stop> {
        let selection = serde_json::from_str(selection.get()).map_err(|_| rows::unread())?;
        selected::resolved(self.asking, &Selection::read(&selection)?).await
    }

    fn now_unix_ms(&self) -> i64 {
        dates::now()
    }
}

impl CountQuoteContext for Desk<'_> {
    type LedgerError = Stop;

    async fn read_count_authority(&mut self) -> Result<ObservedCountAuthority, Stop> {
        let mut kept = Kept::open(self.asking).await?;
        let authority = read_retained_count_authority(&mut kept, &self.slot, dates::now).await;
        authority.map_err(untold)
    }

    /// The routes are left to the TypeScript API without a key and a team.
    fn count_acquisition_enabled(&self) -> bool {
        true
    }
}

impl CountQuoteIssuingPorts for Desk<'_> {
    fn new_count_quote_id(&mut self) -> Result<String, Stop> {
        let id = self.quote_id.take();
        Ok(id.ok_or_else(|| Failed("a quote has one id".into()))?)
    }

    async fn append_quoted(&mut self, quote: NewCountQuote<'_>) -> Result<(), Stop> {
        Ok(ledger::quoted(&self.asking.catalog, &self.slot, quote).await?)
    }
}

/// A quote of the caller's own, as it was made and with what became of it since.
pub async fn quoted(
    asking: &Asking,
    caller: &Caller,
    quote_id: &str,
    query: &Query,
) -> Result<Answer, Stop> {
    let quote_id = QuoteId::parse(quote_id).ok_or_else(invalid)?;
    let view = query.get("view");
    if query.names().any(|name| name != "view") || view.is_some_and(|view| view != PREPARATION) {
        return Err(invalid());
    }
    let (slot, owner) = (slot(asking)?, owner(caller));
    let mut kept = Kept::open(asking).await?;
    let quote = match view {
        Some(_) => {
            let now = || time::iso(dates::now()).unwrap_or_default();
            read_preparation_quote(&mut kept, &slot, &owner, quote_id, now).await
        }
        None => read_retained_quote(&mut kept, &slot, &owner, quote_id).await,
    };
    let quote = quote.map_err(untold)?;
    Ok(Answer::written(quote.get().to_owned()))
}

fn untold(error: ReadRetainedQuoteError<Error>) -> Stop {
    match error {
        ReadRetainedQuoteError::Refused => refused(),
        _ => Failed("what is kept of counts could not be read".into()).into(),
    }
}
