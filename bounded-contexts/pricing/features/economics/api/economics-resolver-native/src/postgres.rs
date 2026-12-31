//! The rows that answer a page of requests, each read once for all of them.

use std::{
    collections::{BTreeSet, HashMap, HashSet},
    future::Future,
    num::ParseIntError,
};

pub use chase_sets_projection_runner::postgres::Error;
use chase_sets_projection_runner::{
    postgres::{Handler, contexts::Reader},
    time,
};
use serde_json::Value;
use tokio_postgres::{
    Row,
    types::{FromSql, ToSql, Type},
};

use crate::{
    Evidence, Place, Refused, Request, Resolution,
    cost::Stock,
    cycle::{Acquisition, Sale},
    evidence::{INVENTORY_CHECKPOINT, SALES_CHECKPOINT},
    instant::Instant,
    overrides::stream_id,
    policy::{Document, POLICY_KEY, Policy},
    terms::{Account, Rates, SCHEDULE_KEY, agreement_key},
};

/// The context whose terms a sale is charged at, which the host names once
/// (`contexts::keep`) before the first read.
pub const TERMS: &str = "commercial-terms";

/// The active documents of the policy, the latest first, their bounds cut to
/// the whole milliseconds a JavaScript date holds. An infinite bound is no
/// date, so no window with one covers anything.
const DOCUMENTS: &str = r#"SELECT document_id, value,
       to_char(effective_from AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
       to_char(effective_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
     FROM platform_policy_documents
     WHERE policy_key = $1
       AND status = 'active'
       AND isfinite(effective_from)
       AND isfinite(effective_until) IS NOT FALSE
     ORDER BY effective_from DESC, updated_at DESC, document_id DESC"#;
const CHECKPOINTS: &str = "SELECT checkpoint_key, last_global_position, updated_at::text
     FROM event_subscription_checkpoints
     WHERE checkpoint_key = ANY($1)
       AND updated_at <= $2::text::timestamptz";
const STOCK: &str = "SELECT item_id, seller_account_id, catalog_catalog_item_id,
       total_quantity::bigint, acquisition_cost_amount::text, acquisition_cost_currency_code,
       updated_at::text, last_stream_version::bigint
     FROM pricing_inventory_item_inputs
     WHERE item_id = ANY($1)
       AND total_quantity > 0
       AND updated_at <= $2::text::timestamptz";
/// In the incumbent's order, which decides between rows of one time and id.
const ACQUISITIONS: &str = "SELECT account_id, inventory_item_id, quantity::bigint,
       acquired_at::text, last_source_event_id
     FROM pricing_inventory_acquisition_lots
     WHERE account_id = ANY($1)
       AND occurrence_kind = 'occurred'
       AND acquired_at BETWEEN $2::text::timestamptz AND $3::text::timestamptz
       AND last_source_event_recorded_at <= $3::text::timestamptz
     ORDER BY acquired_at, inventory_item_id, event_stream_version";
const SALES: &str = "SELECT seller_account_id, order_id, line_id, inventory_item_id,
       quantity::bigint, sold_at::text
     FROM pricing_market_trades
     WHERE seller_account_id = ANY($1)
       AND sold_at BETWEEN $2::text::timestamptz AND $3::text::timestamptz
       AND NOT excluded
     ORDER BY sold_at, order_id, line_id";
const ACCOUNTS: &str = "SELECT account_id, account_type, status,
       founders_window_started_at::text, founders_window_ends_at::text
     FROM commercial_terms_account_pages
     WHERE account_id = ANY($1)";
/// The shares as they are stored, so that one which is no number fails no other's.
const RATES: &str = "SELECT policy_key, document_id,
       value->>'marketplaceSalesFeePercentageBps',
       value->>'marketplaceSalesFeeFixedAmount',
       value->>'marketplaceSalesFeeCapAmount',
       value->>'shippingAllowancePercentageBps'
     FROM platform_policy_documents
     WHERE policy_key = ANY($1)
       AND status = 'active'
       AND effective_from <= $2::text::timestamptz
       AND (effective_until IS NULL OR effective_until > $2::text::timestamptz)";

/// Commercial Terms has no row for the account yet.
const NO_ACCOUNT: Refused = Refused("account-terms");
/// The schedule or an agreement of the account's own states a share that is no
/// whole number, or too large for one of PostgreSQL's.
const NO_SHARE: Refused = Refused("fee-document");

/// A parameter of a statement.
#[derive(Clone, Copy, Debug)]
pub enum Param<'a> {
    Text(&'a str),
    Texts(&'a [&'a str]),
}

impl<'a> Param<'a> {
    /// The value, with the type its placeholder has.
    pub fn typed(&'a self) -> (&'a (dyn ToSql + Sync), Type) {
        match self {
            Self::Text(text) => (text, Type::TEXT),
            Self::Texts(texts) => (texts, Type::TEXT_ARRAY),
        }
    }
}

/// A statement and what it is given.
pub type Statement<'a> = (&'static str, &'a [Param<'a>]);

/// Where the rows are read: a handler's transaction, or another reader's sessions.
pub trait Source {
    type Error: From<Error>;

    /// Rows of Pricing.
    fn rows(&self, statement: Statement<'_>)
    -> impl Future<Output = Result<Vec<Row>, Self::Error>>;

    /// The type and payload of every event of a stream of Pricing's.
    fn events(
        &self,
        stream: &str,
    ) -> impl Future<Output = Result<Vec<(String, Value)>, Self::Error>>;

    /// Rows of Commercial Terms, for each of two statements.
    fn terms(
        &self,
        statements: [Statement<'_>; 2],
    ) -> impl Future<Output = Result<[Vec<Row>; 2], Self::Error>>;
}

fn values<'a>(params: &'a [Param<'a>]) -> Vec<&'a (dyn ToSql + Sync)> {
    params.iter().map(|own| own.typed().0).collect()
}

impl Source for Handler<'_> {
    type Error = Error;

    async fn rows(&self, (sql, params): Statement<'_>) -> Result<Vec<Row>, Error> {
        Handler::rows(self, sql, &values(params)).await
    }

    async fn events(&self, stream: &str) -> Result<Vec<(String, Value)>, Error> {
        let history = self.target_stream(stream).await?;
        let events = history.into_iter().map(|event| (event.kind, event.payload));
        Ok(events.collect())
    }

    async fn terms(&self, statements: [Statement<'_>; 2]) -> Result<[Vec<Row>; 2], Error> {
        let [first, second] = statements;
        let read = async |terms: &Reader| {
            let first = terms.rows(first.0, &values(first.1)).await?;
            Ok([first, terms.rows(second.0, &values(second.1)).await?])
        };
        self.read_context(TERMS, read).await
    }
}

/// `createEconomicsRuntime`'s `resolve` of each request at `at`, a time that PostgreSQL
/// reads too, from what the source holds. A refusal is its request's own, also
/// where Commercial Terms cannot say yet what its account is charged. An error is
/// the whole page's.
pub async fn resolve<S: Source>(
    source: &S,
    at: &str,
    requests: &[Request],
) -> Result<Vec<crate::Result<Resolution>>, S::Error> {
    let (evidence, waiting) = read(source, &Place::marketplace(), at, requests).await?;
    Ok(answered(&evidence, &waiting, at, requests))
}

/// `resolve` for one who cannot wait: Economics are unavailable to an account that
/// Commercial Terms has no row for, as the TypeScript has it.
pub async fn resolve_now<S: Source>(
    source: &S,
    at: &str,
    requests: &[Request],
) -> Result<Vec<crate::Result<Resolution>>, S::Error> {
    let (evidence, mut waiting) = read(source, &Place::marketplace(), at, requests).await?;
    waiting.retain(|_, refused| *refused != NO_ACCOUNT);
    Ok(answered(&evidence, &waiting, at, requests))
}

/// `resolve` for one who only shows what is known: Economics are unavailable to an account whose
/// terms Commercial Terms cannot say, whatever the reason, as the TypeScript has it.
pub async fn resolve_shown<S: Source>(
    source: &S,
    at: &str,
    requests: &[Request],
) -> Result<Vec<crate::Result<Resolution>>, S::Error> {
    resolve_shown_in(source, &Place::marketplace(), at, requests).await
}

/// `resolve_shown` where the seller sells.
pub async fn resolve_shown_in<S: Source>(
    source: &S,
    place: &Place,
    at: &str,
    requests: &[Request],
) -> Result<Vec<crate::Result<Resolution>>, S::Error> {
    let (mut evidence, waiting) = read(source, place, at, requests).await?;
    evidence.accounts.retain(|id, _| !waiting.contains_key(id));
    Ok(evidence.resolve_in(place, at, requests))
}

fn answered(
    evidence: &Evidence,
    waiting: &HashMap<String, Refused>,
    at: &str,
    requests: &[Request],
) -> Vec<crate::Result<Resolution>> {
    let answers = evidence.resolve(at, requests).into_iter().zip(requests);
    answers
        .map(|(answer, own)| match waiting.get(&own.account_id) {
            Some(refused) => answer.and(Err(*refused)),
            None => answer,
        })
        .collect()
}

/// The rows of a page, and the accounts whose terms it has to wait for.
async fn read<S: Source>(
    source: &S,
    place: &Place,
    at: &str,
    requests: &[Request],
) -> Result<(Evidence, HashMap<String, Refused>), S::Error> {
    let mut found = Evidence::default();
    let mut waiting = HashMap::new();
    let documents = source.rows((DOCUMENTS, &[Param::Text(POLICY_KEY)])).await?;
    found.documents = documents.iter().map(document).collect::<Result<_, _>>()?;
    // Every request is refused at a time, or under a policy, that is unreadable.
    let Some(instant) = Instant::parse(at) else {
        return Ok((found, waiting));
    };
    let Ok(policy) = Policy::in_force(&found.documents, &instant) else {
        return Ok((found, waiting));
    };
    let since = time::iso(policy.observed_since(&instant)).ok_or(Error::State)?;
    let (since, at) = (Param::Text(&since), Param::Text(at));

    let checkpoints = Param::Texts(&[INVENTORY_CHECKPOINT, SALES_CHECKPOINT]);
    for row in source.rows((CHECKPOINTS, &[checkpoints, at])).await? {
        let checkpoint = (column(&row, 1)?, column(&row, 2)?);
        found.checkpoints.insert(column(&row, 0)?, checkpoint);
    }
    let items = distinct(requests, |own| own.inventory_item_id.as_str());
    for row in source.rows((STOCK, &[Param::Texts(&items), at])).await? {
        found.stock.insert(column(&row, 0)?, stock(&row)?);
    }
    let accounts = distinct(requests, |own| own.account_id.as_str());
    let observed = [Param::Texts(&accounts), since, at];
    let acquisitions = source.rows((ACQUISITIONS, &observed)).await?;
    found.acquisitions = by_key(&acquisitions, acquisition)?;
    let sales = source.rows((SALES, &observed)).await?;
    found.sales = by_key(&sales, sale)?;
    for stream in distinct(requests, |own| {
        stream_id(&own.account_id, &place.key, &own.currency)
    }) {
        let events = source.events(&stream).await?;
        found.overrides.insert(stream, events);
    }

    // What a channel charges is not Commercial Terms' to say.
    if place.untold != Place::marketplace().untold {
        return Ok((found, waiting));
    }

    // An id of another form never has terms, so nothing waits for them.
    let agreed: Vec<_> = accounts
        .iter()
        .filter_map(|id| Some((*id, agreement_key(id)?)))
        .collect();
    let mut keys: Vec<_> = agreed.iter().map(|(_, key)| key.as_str()).collect();
    keys.push(SCHEDULE_KEY);
    let [charged, charges] = source
        .terms([
            (ACCOUNTS, &[Param::Texts(&accounts)]),
            (RATES, &[Param::Texts(&keys), at]),
        ])
        .await?;
    for row in &charged {
        found.accounts.insert(column(row, 0)?, account(row)?);
    }
    let mut unread = HashSet::new();
    for (key, stated) in by_key(&charges, rates)? {
        if let Some(stated) = stated.into_iter().collect() {
            found.rates.insert(key, stated);
        } else {
            unread.insert(key);
        }
    }
    for (id, key) in agreed {
        let is_unread = unread.contains(&key) || unread.contains(SCHEDULE_KEY);
        if let Some(refused) = wait(found.accounts.get(id), is_unread) {
            waiting.insert(id.to_owned(), refused);
        }
    }
    Ok((found, waiting))
}

/// What an account's terms wait for, if a document they come from `is_unread`. Those of
/// one that does not sell wait for nothing.
fn wait(account: Option<&Account>, is_unread: bool) -> Option<Refused> {
    match account {
        None => Some(NO_ACCOUNT),
        Some(own) => (is_unread && own.sells()).then_some(NO_SHARE),
    }
}

/// What the requests name, each once.
fn distinct<'a, T: Ord>(requests: &'a [Request], of: impl Fn(&'a Request) -> T) -> Vec<T> {
    let all: BTreeSet<_> = requests.iter().map(of).collect();
    all.into_iter().collect()
}

/// The rows of each key, which is their first column.
fn by_key<T>(
    rows: &[Row],
    of: impl Fn(&Row) -> Result<T, Error>,
) -> Result<HashMap<String, Vec<T>>, Error> {
    let mut all = HashMap::<_, Vec<_>>::new();
    for row in rows {
        all.entry(column(row, 0)?).or_default().push(of(row)?);
    }
    Ok(all)
}

fn column<'a, T: FromSql<'a>>(row: &'a Row, at: usize) -> Result<T, Error> {
    row.try_get(at).map_err(|_| Error::State)
}

fn document(row: &Row) -> Result<Document, Error> {
    Ok(Document {
        document_id: column(row, 0)?,
        value: column(row, 1)?,
        effective_from: column(row, 2)?,
        effective_until: column(row, 3)?,
    })
}

fn stock(row: &Row) -> Result<Stock, Error> {
    Ok(Stock {
        item_id: column(row, 0)?,
        seller_account_id: column(row, 1)?,
        catalog_catalog_item_id: column(row, 2)?,
        total_quantity: column(row, 3)?,
        acquisition_cost_amount: column(row, 4)?,
        acquisition_cost_currency_code: column(row, 5)?,
        updated_at: column(row, 6)?,
        last_stream_version: column(row, 7)?,
    })
}

fn acquisition(row: &Row) -> Result<Acquisition, Error> {
    Ok(Acquisition {
        inventory_item_id: column(row, 1)?,
        quantity: column(row, 2)?,
        acquired_at: column(row, 3)?,
        last_source_event_id: column(row, 4)?,
    })
}

fn sale(row: &Row) -> Result<Sale, Error> {
    Ok(Sale {
        order_id: column(row, 1)?,
        line_id: column(row, 2)?,
        inventory_item_id: column(row, 3)?,
        quantity: column(row, 4)?,
        sold_at: column(row, 5)?,
    })
}

fn account(row: &Row) -> Result<Account, Error> {
    Ok(Account {
        account_type: column(row, 1)?,
        status: column(row, 2)?,
        founders_window_started_at: column(row, 3)?,
        founders_window_ends_at: column(row, 4)?,
    })
}

/// A share as it is stored, which has to fit PostgreSQL's `integer`.
fn share(stated: Option<&str>) -> std::result::Result<Option<i64>, ParseIntError> {
    stated
        .map(|text| text.parse::<i32>().map(i64::from))
        .transpose()
}

/// None when a share cannot be read.
fn rates(row: &Row) -> Result<Option<Rates>, Error> {
    let (Ok(fee), Ok(shipping)) = (share(column(row, 2)?), share(column(row, 5)?)) else {
        return Ok(None);
    };
    Ok(Some(Rates {
        document_id: column(row, 1)?,
        marketplace_sales_fee_percentage_bps: fee,
        marketplace_sales_fee_fixed_amount: column(row, 3)?,
        marketplace_sales_fee_cap_amount: column(row, 4)?,
        shipping_allowance_percentage_bps: shipping,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_an_account_that_sells_waits_for_a_document() {
        let account = |status: &str, account_type: &str| Account {
            account_type: account_type.to_owned(),
            status: status.to_owned(),
            founders_window_started_at: None,
            founders_window_ends_at: None,
        };
        for is_unread in [false, true] {
            assert_eq!(wait(None, is_unread), Some(NO_ACCOUNT));
            let sells = account("active", "business");
            assert_eq!(wait(Some(&sells), is_unread), is_unread.then_some(NO_SHARE));
            for (status, account_type) in [("suspended", "business"), ("active", "")] {
                assert_eq!(wait(Some(&account(status, account_type)), is_unread), None);
            }
        }
    }

    #[test]
    fn a_share_is_an_integer_of_postgresql() {
        assert_eq!(share(None), Ok(None));
        assert_eq!(share(Some("950")), Ok(Some(950)));
        assert_eq!(share(Some("2147483647")), Ok(Some(2_147_483_647)));
        for unreadable in ["x", "", "9.5", "2147483648", "99999999999999999999"] {
            assert!(share(Some(unreadable)).is_err(), "{unreadable}");
        }
    }
}
