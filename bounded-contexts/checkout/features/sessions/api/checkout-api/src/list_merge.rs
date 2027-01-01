//! A guest's Sell List taken into that of the account it signed in to: `mergeSellListIntoAccount`. The
//! lines one list gains and the other loses are stored together, so a line is always in one of the two.

use crate::{
    NAME, Row,
    cart_merge::{DECIDED_AGAIN, options},
    cart_state::Refused,
    list_change::{STREAM, receipt_of},
    list_lines::{ADDED, LISTED, List, OFFERED, Price, Sale, Terms, is_product, quantity},
    sell_list,
    session_change::{CHANGED, INVALID},
};
use chase_sets_api_mounts::{Answer, Commits, Failed};
use chase_sets_event_store::{
    Append, Context, Expected, NewEvent, Pool, StoreError, Stored, append_all, read_stream,
};
use chase_sets_fulfillment_api::for_checkout::Setups;
use http::StatusCode;
use serde_json::{Value, json};
use std::collections::HashMap;

const NOT_A_GUEST: &str = "Anonymous seller checkout authority cannot be invalidated.";
const UNREAD: &str = "a line of a Sell List cannot be read";

/// Why a line does not move.
#[derive(Debug, PartialEq)]
enum Stop {
    /// Its list does not take it, in the words its sender reads.
    Refused(Refused),
    Unread,
}

impl From<Refused> for Stop {
    fn from(refused: Refused) -> Self {
        Self::Refused(refused)
    }
}

/// A list as its events say.
pub(crate) struct Read {
    stream: String,
    pub version: i64,
    pub list: List,
    history: Vec<Stored>,
}

/// What each list stores.
#[derive(Debug, Default)]
struct Merged {
    gained: Vec<NewEvent>,
    lost: Vec<NewEvent>,
}

/// How the guest ships is ended first. Where the lists cannot be stored after that, to ask again is safe.
pub async fn merge(
    db: &Pool,
    setups: &Setups,
    commits: &Commits,
    context: &Context,
    guest: &str,
) -> Result<Answer, Failed> {
    if !is_guests(guest) {
        return Ok(refused(NOT_A_GUEST));
    }
    setups.taken_over(commits, context, guest).await?;
    let account = &context.for_account_id;
    for _ in 0..=DECIDED_AGAIN {
        let source = Read::of(db, guest).await?;
        if source.list.lines.is_empty() {
            return Ok(told(0, None));
        }
        // An Offer's quantity is what it is now, and not what the line was stored with.
        let (shown, _) = sell_list::lines(db, guest).await?;
        let target = Read::of(db, account).await?;
        let merged = decide(&source.list, target.list, account, &offered(&shown));
        let merged = match merged {
            Ok(merged) => merged,
            Err(Stop::Refused(message)) => return Ok(refused(&message)),
            Err(Stop::Unread) => return Err(Failed(UNREAD.into())),
        };
        let append = |stream, version, events| Append {
            stream,
            expected: Expected::Version(version),
            context,
            events,
        };
        let mut appends = vec![append(&source.stream, source.version, &merged.lost)];
        if !merged.gained.is_empty() {
            let gains = append(&target.stream, target.version, &merged.gained);
            appends.insert(0, gains);
        }
        let stored = {
            let mut db = db.session().await?;
            append_all(&mut db, &appends).await
        };
        match stored {
            Ok(stored) => {
                for events in &stored {
                    commits.record(NAME, events);
                }
                let gained = stored.first().filter(|_| !merged.gained.is_empty());
                let history = target.history.iter().chain(gained.into_iter().flatten());
                return Ok(told(source.list.lines.len(), first(&source.list, history)));
            }
            Err(StoreError::Conflict) => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok(Answer::error(StatusCode::CONFLICT, "conflict", CHANGED))
}

fn refused(message: &str) -> Answer {
    Answer::error(StatusCode::BAD_REQUEST, INVALID, message)
}

/// Whether `sellerCheckoutOwner` takes it for the name of a guest's list.
pub(crate) fn is_guests(name: &str) -> bool {
    let is_id = |id: &str| {
        let mut bytes = id.bytes();
        !id.is_empty() && bytes.all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte))
    };
    name.len() <= 160 && name.strip_prefix("anon_").is_some_and(is_id)
}

/// Without a name of a list there is nothing to take.
pub fn none() -> Answer {
    told(0, None)
}

fn told(lines: usize, first: Option<&Stored>) -> Answer {
    let mut told = json!({ "mergedLineCount": lines });
    if let Some(event) = first {
        let receipt = json!({ "eventId": event.id, "globalPosition": event.position.to_string() });
        told["commandReceipt"] = receipt_of(&receipt);
    }
    Answer::ok(told)
}

impl Read {
    pub async fn of(db: &Pool, owner: &str) -> Result<Self, Failed> {
        let stream = format!("{STREAM}{owner}");
        let history = {
            let mut db = db.session().await?;
            read_stream(&mut db, &stream, usize::MAX).await?
        };
        let list = List::of(&history);
        let list = list.ok_or_else(|| Failed("a Sell List's history cannot be read".into()))?;
        Ok(Self {
            stream,
            version: history.last().map_or(0, |event| event.version),
            list,
            history,
        })
    }
}

/// The first event that ever put one of these lines in the account's list, also where it was there before.
fn first<'e>(source: &List, history: impl IntoIterator<Item = &'e Stored>) -> Option<&'e Stored> {
    let mut history = history.into_iter();
    history.find(|event| {
        let line = event.payload.get("lineId").and_then(Value::as_str);
        event.kind == ADDED && line.is_some_and(|line| source.line(line).is_some())
    })
}

/// How many each Offer is for now, by its line.
fn offered(shown: &[Row]) -> HashMap<&str, f64> {
    let offers = shown.iter().filter(|line| is_for_an_offer(line));
    let quantities = offers.map(|line| {
        let id = line.get("line_id")?.as_str()?;
        Some((id, line.get("quantity")?.as_f64()?))
    });
    quantities.flatten().collect()
}

fn is_for_an_offer(line: &Row) -> bool {
    let kind = line.get("line_type");
    kind.is_some_and(|kind| kind == "selected-offer")
}

/// A line the account has already stays as the account has it. The guest's list loses every one.
fn decide(
    source: &List,
    mut target: List,
    account: &str,
    offered: &HashMap<&str, f64>,
) -> Result<Merged, Stop> {
    let mut merged = Merged::default();
    for line in &source.lines {
        let id = line.get("lineId").and_then(Value::as_str);
        let id = id.ok_or(Stop::Unread)?;
        if target.line(id).is_none() {
            let sale = sale(line, offered.get(id).copied());
            let sale = sale.ok_or(Stop::Unread)?;
            let gained = target.add(account, id, &sale)?;
            let data = gained.payload.as_object();
            data.and_then(|data| target.take(gained.kind, data))
                .expect("an event this just made");
            merged.gained.push(gained);
        }
        merged.lost.push(source.remove(id)?);
    }
    Ok(merged)
}

/// The line as it is stored, with the quantity its Offer has now. None for one nobody can read.
fn sale(line: &Row, offered: Option<f64>) -> Option<Sale> {
    let text = |name: &str| match line.get(name) {
        None | Some(Value::Null) => Some(None),
        Some(said) => said.as_str().map(|said| Some(said.to_owned())),
    };
    let price = |[amount, currency, version]: [&str; 3]| {
        let version = match line.get(version) {
            None | Some(Value::Null) => None,
            Some(version) => Some(version.as_i64()?),
        };
        Some(Price {
            amount: text(amount)?,
            currency: text(currency)?,
            version,
        })
    };
    Some(Sale {
        is_offer: !is_product(line),
        terms: Terms {
            offer: text("offerId")?,
            listing: text("listingId")?,
            buyer: text("buyerAccountId")?,
            buyer_name: text("buyerDisplayName")?,
            quantity: offered.unwrap_or_else(|| quantity(line)),
            offered: price(OFFERED)?,
            listed: price(LISTED)?,
        },
        item: text("catalogItemId")??,
        product: text("productId")??,
        title: text("itemTitle")??,
        subtitle: text("itemSubtitle")?,
        options: options(line)?,
        summary: text("productSummary")?,
        is_listed_else: line
            .get("fallbackMode")
            .is_some_and(|mode| mode == "create-listing"),
        minimum: text("minimumListingPriceAmount")?,
    })
}

#[cfg(test)]
mod tests;
