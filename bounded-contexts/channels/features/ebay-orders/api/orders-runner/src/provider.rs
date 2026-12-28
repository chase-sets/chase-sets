//! What is asked of eBay's order service (`api/provider.ts`). The caller bounds the time
//! each of these may take.
use crate::{
    orders::{self, CHANGED_BACK, Line, PAGE, PAGE_BYTES, PAGES, Page, Trouble, Window},
    shipped::{Refusal, Shipment},
    shipping::{self, Open},
    totals::{self, Totals},
};
use chase_sets_channels_ebay::{Ebay, Reply, component};
use chase_sets_projection_runner::time;
use serde_json::Value;
use std::collections::HashSet;

const ORDERS: &str = "/sell/fulfillment/v1/order";

/// One order as a read of a stretch keeps it (`EbayReadOrder`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Read {
    pub order: String,
    pub totals: Totals,
    pub lines: Vec<Line>,
}

/// Every order that matches. A list that shrinks, comes back short or repeats an order while
/// it is read may have skipped another, so all of it is read again later instead of being
/// trusted.
async fn list<T>(
    ebay: &Ebay,
    token: &str,
    filter: &str,
    parse: impl Fn(&Value) -> Result<Page<T>, Trouble>,
) -> Result<Vec<T>, Trouble> {
    let mut found = Vec::new();
    let mut ids = HashSet::new();
    let (mut total, mut offset) = (0, 0);
    while offset == 0 || offset < total {
        let mut query = form_urlencoded::Serializer::new(String::new());
        query
            .append_pair("filter", filter)
            .append_pair("limit", &PAGE.to_string())
            .append_pair("offset", &offset.to_string());
        let path = format!("{ORDERS}?{}", query.finish());
        let page = parse(&page(ebay, token, &path).await?)?;
        if page.total > PAGE * PAGES {
            return Err(Trouble::TooMany);
        }
        let here = PAGE.min(page.total.saturating_sub(offset));
        if page.total < total || page.ids.len() != here {
            return Err(Trouble::Unavailable);
        }
        total = page.total;
        found.extend(page.orders);
        ids.extend(page.ids);
        offset += PAGE;
    }
    if ids.len() != total {
        return Err(Trouble::Unavailable);
    }
    Ok(found)
}

async fn page(ebay: &Ebay, token: &str, path: &str) -> Result<Value, Trouble> {
    let reply = ebay.order(path, token, None).await;
    match reply.ok_or(Trouble::Unavailable)? {
        reply if reply.ok() => reply.json(PAGE_BYTES).await.ok_or(Trouble::Unreadable),
        reply if matches!(reply.status(), 401 | 403) => Err(Trouble::Denied),
        _ => Err(Trouble::Unavailable),
    }
}

async fn between(
    ebay: &Ebay,
    token: &str,
    date: &str,
    window: Window,
) -> Result<Vec<Read>, Trouble> {
    let at = |at| time::iso(at).ok_or(Trouble::Unavailable);
    let filter = format!("{date}:[{}..{}]", at(window.from)?, at(window.to)?);
    list(ebay, token, &filter, |page| {
        orders::parse(page, |order| {
            Ok(Read {
                totals: totals::read(order.fields, &order.lines),
                order: order.id,
                lines: order.lines,
            })
        })
    })
    .await
}

/// Every order eBay created in a stretch.
pub async fn created(ebay: &Ebay, token: &str, window: Window) -> Result<Vec<Read>, Trouble> {
    between(ebay, token, "creationdate", window).await
}

/// Every order sold lately that eBay last changed in a stretch.
pub async fn changed(
    ebay: &Ebay,
    token: &str,
    window: Window,
    now: i64,
) -> Result<Vec<Read>, Trouble> {
    let mut found = between(ebay, token, "lastmodifieddate", window).await?;
    found.retain(|read| {
        read.lines
            .iter()
            .any(|line| line.sold_at >= now - CHANGED_BACK)
    });
    Ok(found)
}

/// Every order eBay still waits for the seller to ship.
pub async fn open(ebay: &Ebay, token: &str) -> Result<Vec<Open>, Trouble> {
    let filter = "orderfulfillmentstatus:{NOT_STARTED|IN_PROGRESS}";
    list(ebay, token, filter, shipping::parse).await
}

/// Why eBay did not take a shipment.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Untold {
    /// Asking again may help.
    Later,
    Never(Refusal),
}

/// Marks an order shipped with its tracking number. Safe to repeat: eBay is first asked
/// whether it already has it, because an earlier answer may have been lost.
pub async fn tell(ebay: &Ebay, token: &str, shipment: &Shipment) -> Result<(), Untold> {
    let path = format!(
        "{ORDERS}/{}/shipping_fulfillment",
        component(&shipment.order)
    );
    let known = taken(ebay.order(&path, token, None).await)?;
    let known = known.json(PAGE_BYTES).await.ok_or(Untold::Later)?;
    if shipment.listed(&known).map_err(|_| Untold::Later)? {
        return Ok(());
    }
    let body = shipment.body().ok_or(Untold::Later)?;
    taken(ebay.order(&path, token, Some(body)).await).map(drop)
}

/// Tells an answer that will not change from one worth asking for again (`shipmentAnswer`).
fn taken(reply: Option<Reply>) -> Result<Reply, Untold> {
    let reply = reply.ok_or(Untold::Later)?;
    match reply.status() {
        200..=299 => Ok(reply),
        401 | 408 | 409 | 429 | 500.. => Err(Untold::Later),
        _ if reply.elsewhere() => Err(Untold::Later),
        403 => Err(Untold::Never(Refusal::PermissionNeeded)),
        404 => Err(Untold::Never(Refusal::OrderNotFound)),
        _ => Err(Untold::Never(Refusal::Refused)),
    }
}
