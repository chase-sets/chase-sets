//! What an extension has read of TCGplayer's prices for a seller: `seller-market-evidence/v1`, with
//! `domain/seller-market-evidence.ts` and `read-model/seller-market-evidence.ts` of the connector feed. A claim asks for
//! the sales and the listings of a few cards, and the answer to it is told to Pricing, under a name that only Channels
//! can tell the seller of.

mod batch;
pub mod due;
#[cfg(test)]
mod tests;

pub use batch::is_label;
#[cfg(test)]
pub use batch::{BUCKETS, HISTORIES, LARGEST_PRODUCT, MOST_SOLD, PRODUCTS, SHOWN_SIGNED_OUT, SKUS};

use super::{
    Connector, Identity, Refusal, finish,
    grants::{self, Grant},
    history::{binds, opens},
    ingest::closed,
    skus::{Scope, is_digest},
};
use crate::{Row, configuration::Which, count, iso, manual::bind::Said, millis, read_on, text};
use batch::{Product, Request, Sale};
use chase_sets_api_mounts::{Failed, rows};
use chase_sets_channels_observation_retry_runner::observation::sha256;
use chase_sets_event_store::{Append, Context, Expected, NewEvent, Session, append, now};
use chase_sets_projection_runner::{event_store::PAYLOAD_LIMIT, js};
use serde_json::{Map, Value, json};
use std::collections::HashMap;

/// How it is sent.
pub const KIND: &str = "seller-market-evidence/v1";
const TOLD: &str = "channels.seller-market-evidence.admitted";
/// `sellerMarketEvidenceClockToleranceMs`
pub const SKEW_MS: i64 = 120_000;
/// `salesPageSize` of what is asked for, and the pages of a read that is not a full one.
pub const PAGE: usize = 25;
pub const NEWEST_PAGES: i64 = 1;
/// How long a page of sales keeps the next request away, and how long an answer does that is no whole one.
pub const SPACING_MS: i64 = 10_000;
pub const SHARE: i64 = 2;
pub const INTERVAL_MS: i64 = 900_000;
/// How long any answer does so at least on a connection's first day, and how long that day is.
pub const FIRST_DAY_WAIT_MS: i64 = 90_000;
pub const FIRST_DAY_MS: i64 = 86_400_000;
/// How long a card is read by its newest sales alone, and how much older than the last known one a sale may be.
pub const FULL_MS: i64 = 90 * 86_400_000;
pub const OVERLAP_MS: i64 = 86_400_000;

/// What was asked, which nobody else answers meanwhile.
pub const ASKED: &str =
    "SELECT pairing_id,grant_id,request,catalog_items,currency_code,listings_only,expires_at,admitted_digest
       FROM channel_seller_market_evidence_requests
       WHERE request_id=$1::uuid AND connection_id=$2 AND account_id=$3 FOR UPDATE";
/// Whether a connection was first asked for prices less than a day ago. Requests are kept longer than that.
pub const BEGAN: &str = "SELECT min(issued_at) > $2 AS first_day FROM channel_seller_market_evidence_requests WHERE connection_id=$1";
pub const ANSWERED: &str = "UPDATE channel_seller_market_evidence_requests
     SET admitted_digest=$2,admitted_at=$3,product_checks=$4::jsonb,next_request_at=$5,five_sales_products=$6::text[]
     WHERE request_id=$1::uuid";
/// The name that a connection goes by in what Pricing is told.
pub const SUBJECT: &str = "INSERT INTO channel_seller_market_evidence_subjects AS s (connection_id,account_id,subject,created_at)
       VALUES ($1,$2,$3::uuid,$4)
       ON CONFLICT (connection_id) DO UPDATE SET connection_id=s.connection_id
       RETURNING s.account_id, s.subject::text AS subject";
/// What is remembered of the cards, and what a read of one adds to that.
pub const KNOWN: &str = "SELECT card.provider_product_id::text AS provider_product_id, card.latest_sale_at, card.full_read_after
     FROM channel_seller_market_evidence_products card
     JOIN jsonb_each_text($2::jsonb) AS asked
       ON asked.key::bigint=card.provider_product_id AND asked.value=card.catalog_item_id
     WHERE card.connection_id=$1";
pub const REMEMBER: &str = "INSERT INTO channel_seller_market_evidence_products
           (connection_id,provider_product_id,catalog_item_id,read_at,latest_sale_at,full_read_after)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (connection_id,provider_product_id,catalog_item_id) DO UPDATE
           SET read_at=EXCLUDED.read_at, latest_sale_at=EXCLUDED.latest_sale_at, full_read_after=EXCLUDED.full_read_after";

/// `SellerMarketEvidenceSubmission`, whose text has not been held against what was asked.
#[derive(Debug, Eq, PartialEq)]
pub struct Evidence {
    request: String,
    seller: String,
    text: String,
    /// What the text says, if it is JSON.
    batch: Option<Value>,
}

impl Evidence {
    /// `assertSellerMarketEvidenceSubmission`
    pub fn of(value: &Value, most: i64) -> Option<Self> {
        let names = [
            "inboundKind",
            "requestId",
            "seller",
            "ownListingsExcluded",
            "batch",
        ];
        let sent = closed(value, &names)?;
        let word = |name: &str| sent.get(name)?.as_str();
        let request = word("requestId").filter(|id| super::history::is_lease(id))?;
        let seller = word("seller").filter(|seller| is_digest(seller))?;
        let text = word("batch").filter(|text| !text.is_empty())?;
        // Listings that the seller's own may be among are not taken.
        let is_others = sent.get("ownListingsExcluded")?.as_bool() == Some(true);
        (is_others && i64::try_from(text.len()).ok()? <= most).then(|| Self {
            request: request.to_owned(),
            seller: seller.to_owned(),
            batch: serde_json::from_str(text).ok(),
            text: text.to_owned(),
        })
    }

    /// Whether it has a sale of a year that only JavaScript reads.
    pub fn is_early(&self) -> bool {
        self.batch.as_ref().is_some_and(batch::is_early)
    }

    /// `parseSellerMarketEvidenceBatch`: the cards of it, and when the last of them was read.
    fn read(&self, asked: &Request, now: i64) -> Option<(Vec<Product>, i64)> {
        let products = batch::products(&self.text, self.batch.as_ref()?, asked)?;
        let times = asked.issued_at - SKEW_MS..=now + SKEW_MS;
        let is_then = |product: &Product| product.times().all(|at| times.contains(&at));
        let is_right = products
            .iter()
            .all(|product| is_then(product) && product.adds_up());
        // An answer that saw nothing tells nothing.
        let seen = products.iter().filter_map(Product::last_seen).max()?;
        is_right.then_some((products, seen))
    }
}

/// `MarketReadState`: what is remembered of a card's last read.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct Known {
    latest: Option<i64>,
    /// From then on it is read in full again.
    full_after: i64,
}

/// How cards were read, and when.
#[derive(Clone, Copy, Debug)]
struct Reading {
    is_full: bool,
    seen: i64,
    now: i64,
}

impl Reading {
    /// `settleMarketRead`. Takes the sales out that were told before, and says what is to be remembered of the card: nothing
    /// of one that was not read.
    fn settle(self, product: &mut Product, known: Option<Known>) -> Option<Known> {
        // Its listings are good. Its sales are told as ones that may not be all, which set no price.
        if product.may_be_signed_out() {
            product.sales.coverage = "unknown".into();
            return None;
        }
        let latest = known.and_then(|known| known.latest);
        // One that is dated after it was read would hide every later one.
        let past = |sale: &Sale| (sale.at <= self.seen).then_some(sale.at);
        let mut times: Vec<_> = product.sold.iter().filter_map(past).collect();
        times.sort_unstable_by(|one, other| other.cmp(one));
        if let Some(latest) = latest.filter(|_| !self.is_full) {
            product.sold.retain(|sale| sale.at >= latest - OVERLAP_MS);
        }
        product.is_read().then_some(())?;
        // The sales between what was known and what was read are missing then, or may be. Of a read with a row that could not
        // be read none count, so the next one takes them all again.
        let has_gap = product.sales.refused > 0
            || if self.is_full {
                times
                    .get(PAGE - 1)
                    .is_some_and(|end| *end > self.seen - OVERLAP_MS)
            } else {
                let meets = |latest: i64| times.iter().any(|at| *at <= latest);
                product.sales.coverage != "complete" && !latest.is_some_and(meets)
            };
        let full_after = match known {
            _ if has_gap => self.now,
            Some(known) if !self.is_full => known.full_after,
            _ => self.now + FULL_MS,
        };
        Some(Known {
            latest: latest.max(times.first().copied()),
            full_after,
        })
    }
}

/// `marketProductChecks`: when each card was last seen whole. One with a row that could not be read is not among them.
fn checks(products: &[Product], now: i64) -> Result<Value, Failed> {
    let mut checks = Map::new();
    for product in products {
        let (sales, listings) = (&product.sales, &product.listings);
        let is_whole = sales.is_sound() && listings.is_sound() && !product.may_be_signed_out();
        if let (true, Some(sales), Some(listings)) = (is_whole, sales.seen, listings.seen) {
            let at = iso(now.min(sales).min(listings))?;
            checks.insert(product.id.to_string(), at.into());
        }
    }
    Ok(checks.into())
}

/// `nextMarketRequestAt`, counted from the answer.
fn rests(products: &[Product], is_first_day: bool) -> i64 {
    let pages: i64 = products.iter().map(|product| product.sales.pages).sum();
    let least = if is_first_day { FIRST_DAY_WAIT_MS } else { 0 };
    match products.iter().all(Product::is_read) {
        true => least.max(pages.max(1) * SPACING_MS * SHARE),
        false => INTERVAL_MS,
    }
}

/// `marketProductsWithFiveSales`, as the server writes an array.
fn with_five_sales(products: &[Product]) -> String {
    let five = products
        .iter()
        .filter(|product| product.may_be_signed_out());
    let five: Vec<_> = five.map(|product| product.id.to_string()).collect();
    format!("{{{}}}", five.join(","))
}

/// What Pricing is told of a card, whose listings may have been asked for in one printing or language only.
fn told(product: Product, item: &str, only: Option<&Map<String, Value>>) -> Value {
    let mut listings = Map::new();
    listings.insert("status".into(), product.listings.status.as_str().into());
    listings.insert("coverage".into(), product.listings.told().into());
    let only = only.into_iter().flatten();
    listings.extend(only.map(|(name, is)| (name.clone(), is.clone())));
    listings.insert("rows".into(), product.listed.into());
    let coverage = product.sales.told().to_owned();
    let sales: Vec<_> = product.sold.into_iter().map(|sale| sale.told).collect();
    json!({
        "catalogItemId": item,
        "providerProductId": product.id,
        "sales": {
            "status": product.sales.status,
            "coverage": coverage,
            "rows": sales,
        },
        "listings": listings,
    })
}

/// `splitSellerMarketEvidencePayload`: as few events as hold the cards in their order, each of which is whole.
fn split(whole: &Value, products: Vec<Value>, most: usize) -> Vec<Value> {
    let with = |products: Vec<Value>| {
        let mut payload = whole.clone();
        payload["products"] = products.into();
        payload
    };
    let available = most.saturating_sub(js::stringify(&with(Vec::new())).len());
    let mut parts: Vec<Vec<Value>> = Vec::new();
    let mut used = 0;
    for product in products {
        // With the comma before the next one.
        let size = js::stringify(&product).len() + 1;
        match parts.last_mut() {
            Some(part) if used + size <= available => part.push(product),
            _ => {
                parts.push(vec![product]);
                used = 0;
            }
        }
        used += size;
    }
    parts.into_iter().map(with).collect()
}

/// `admitSellerMarketEvidence`. That another seller is signed in is kept, and nothing of theirs is: false is told then.
async fn admit(db: &mut Session, of: Scope<'_>, sent: &Evidence) -> Result<bool, Refusal> {
    let at = now();
    let time = millis(&at)?;
    opens(db, of.account).await?;
    let which = [&*sent.request, of.connection, of.account].map(Said::from);
    let asked = read_on(db, ASKED, &Said::all(&which)).await?;
    let asked = asked.first().ok_or(Refusal::Conflict)?;
    if text(asked, "pairing_id")? != of.pairing || text(asked, "grant_id")? != of.grant {
        return Err(Refusal::NotAllowed);
    }
    let digest = sha256(&format!("{}\n{}", sent.seller, sent.text));
    match crate::column(asked, "admitted_digest")?.as_str() {
        // The same once more, whose answer was lost.
        Some(before) if before == digest => return Ok(true),
        Some(_) => return Err(Refusal::Conflict),
        None => {}
    }
    if time >= millis(text(asked, "expires_at")?)? {
        return Err(Refusal::Conflict);
    }
    let request = Request::of(crate::column(asked, "request")?).ok_or(Refusal::Conflict)?;
    let read = sent.read(&request, time).ok_or(Refusal::InvalidRequest)?;
    let (mut products, seen) = read;
    if !binds(db, of, &sent.seller, &at).await? {
        return Ok(false);
    }
    let day = iso(time - FIRST_DAY_MS)?;
    let began = read_on(
        db,
        BEGAN,
        &Said::all(&[of.connection, &day].map(Said::from)),
    )
    .await?;
    let began = began.first().ok_or_else(rows::unread)?;
    let is_first_day = crate::column(began, "first_day")?.as_bool() == Some(true);
    let (seen_whole, next) = (
        js::stringify(&checks(&products, time)?),
        iso(time + rests(&products, is_first_day))?,
    );
    let five = with_five_sales(&products);
    let set = [&*sent.request, &digest, &at, &seen_whole, &next, &five].map(Said::from);
    db.execute(ANSWERED, &Said::all(&set)).await?;
    let subject = subject(db, of, &at).await?;
    let items = crate::column(asked, "catalog_items")?;
    let only = crate::column(asked, "listings_only")?;
    let reading = Reading {
        is_full: request.sales_pages > NEWEST_PAGES,
        seen,
        now: time,
    };
    let known = known(db, of, items).await?;
    let mut cards = Vec::new();
    for mut product in products.drain(..) {
        let item = items.get(product.id.to_string()).and_then(Value::as_str);
        let item = item.ok_or_else(rows::unread)?;
        let before = known.get(&product.id).copied();
        if let Some(now) = reading.settle(&mut product, before) {
            remember(db, of, (product.id, item), now, &at).await?;
        }
        let only = only.get(product.id.to_string()).and_then(Value::as_object);
        cards.push(told(product, item, only));
    }
    let whole = json!({
        "requestId": sent.request,
        "subject": subject,
        "providerKey": "tcgplayer",
        "currencyCode": text(asked, "currency_code")?,
        "issuedAt": request.issued,
        "capturedAt": iso(seen)?,
        "products": [],
    });
    let event = |payload| NewEvent {
        kind: TOLD,
        payload,
        metadata: Value::Null,
    };
    let events: Vec<_> = split(&whole, cards, PAYLOAD_LIMIT)
        .into_iter()
        .map(event)
        .collect();
    // It stays for good, so whose it is it does not say.
    let context = Context {
        tenant_id: "tnt_channels_worker".into(),
        performed_by_user_id: "usr_channels_worker".into(),
        for_account_id: "acc_channels_system".into(),
        trace: None,
    };
    let telling = Append {
        stream: &format!("channels.seller-market-evidence-{}", sent.request),
        expected: Expected::Version(0),
        context: &context,
        events: &events,
    };
    append(db, telling).await.map_err(Failed::from)?;
    Ok(true)
}

/// `sellerMarketEvidenceSubject`
async fn subject(db: &mut Session, of: Scope<'_>, at: &str) -> Result<String, Refusal> {
    let new = grants::uuid()?;
    let is = [of.connection, of.account, &new, at].map(Said::from);
    let named = read_on(db, SUBJECT, &Said::all(&is)).await?;
    let named = named.first().ok_or(Refusal::Conflict)?;
    if text(named, "account_id")? != of.account {
        return Err(Refusal::Conflict);
    }
    Ok(text(named, "subject")?.to_owned())
}

async fn known(
    db: &mut Session,
    of: Scope<'_>,
    items: &Value,
) -> Result<HashMap<i64, Known>, Refusal> {
    let items = js::stringify(items);
    let which = [of.connection, &items].map(Said::from);
    let card = |row: &Row| {
        let latest = match crate::column(row, "latest_sale_at")? {
            Value::Null => None,
            _ => Some(millis(text(row, "latest_sale_at")?)?),
        };
        let known = Known {
            latest,
            full_after: millis(text(row, "full_read_after")?)?,
        };
        Ok((count(row, "provider_product_id")?, known))
    };
    let known = read_on(db, KNOWN, &Said::all(&which)).await?;
    known.iter().map(card).collect()
}

async fn remember(
    db: &mut Session,
    of: Scope<'_>,
    (product, item): (i64, &str),
    now: Known,
    at: &str,
) -> Result<(), Refusal> {
    let latest = now.latest.map(iso).transpose()?;
    let (product, full_after) = (product.to_string(), iso(now.full_after)?);
    let card = [
        Some(of.connection),
        Some(&*product),
        Some(item),
        Some(at),
        latest.as_deref(),
        Some(&*full_after),
    ]
    .map(Said);
    db.execute(REMEMBER, &Said::all(&card)).await?;
    Ok(())
}

impl Connector {
    /// Takes what an extension has read of TCGplayer's prices.
    pub async fn priced(
        &self,
        which: Which<'_>,
        by: (&str, &Grant),
        sent: Evidence,
        identity: &mut Identity,
    ) -> Result<(), Refusal> {
        let of = Scope {
            connection: which.id,
            pairing: by.1.binding()?.pairing,
            grant: by.1.id()?,
            account: which.account,
        };
        let mut held = self.hold(which).await?;
        let taken = async {
            self.let_in(&mut held, which, by, identity).await?;
            if !held.standing.is_active() {
                return Err(Refusal::NotAllowed);
            }
            admit(&mut held.db, of, &sent).await
        };
        let taken = taken.await;
        // What was kept of another seller stays, so the connection shows why its reading stopped.
        let is_its = finish(held.db, taken).await?;
        is_its.then_some(()).ok_or(Refusal::NotAllowed)
    }
}
