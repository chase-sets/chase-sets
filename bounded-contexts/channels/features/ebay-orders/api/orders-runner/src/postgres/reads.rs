//! Reading what each seller sold on eBay and telling Inventory of it
//! (`read-model/store.ts`).
use super::{CLAIMED, OPENED, Pass, RECORDED, added, column, date, maybe_time, open, time};
use crate::{
    orders::{
        self, INVENTORY_REFUSED, Kind, Line, Link, POLL, Plan, Progress, State, Stored, Trouble,
        Window, plan, sale_key,
    },
    provider::{self, Read},
};
use chase_sets_channels_ebay::Environment;
use chase_sets_channels_observation_retry_runner::postgres::{Scope, reconcile_attention};
use chase_sets_inventory_channel_sale_recorder::{
    Cancellation, Command,
    postgres::{Outcome, Stop},
};
use chase_sets_projection_runner::{
    js,
    postgres::{Error, Handler},
    time as clock,
};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};

/// An ended listing's orders are read for as long as they are read again.
pub(crate) const CLAIM: &str = "WITH due AS (
       SELECT reads.connection_id,binding.binding_id,link.counted_from FROM channels_ebay_order_reads reads
       JOIN channels_ebay_seller_bindings binding ON binding.current_connection_id=reads.connection_id
         AND binding.account_id=reads.account_id AND binding.environment=$1 AND binding.capabilities ? 'orders'
       CROSS JOIN LATERAL (SELECT least(min(counted_from),(SELECT min(stock.updated_at)-interval '86400 seconds'
  FROM channels_ebay_listing_stock stock WHERE stock.connection_id=reads.connection_id AND stock.status='added')) AS counted_from
         FROM channels_ebay_sale_links WHERE connection_id=reads.connection_id AND (ended_at IS NULL OR ended_at>now()-interval '2592000 seconds')) link
       WHERE reads.due_at<=now() AND (reads.lease_until IS NULL OR reads.lease_until<=now())
         AND link.counted_from IS NOT NULL
       ORDER BY reads.due_at,reads.connection_id LIMIT 1 FOR UPDATE OF reads SKIP LOCKED)
     UPDATE channels_ebay_order_reads reads SET lease_id=gen_random_uuid(),lease_until=clock_timestamp()+interval '3 minutes'
     FROM due WHERE reads.connection_id=due.connection_id
     RETURNING reads.connection_id,reads.account_id,due.binding_id::text,now() AS now,reads.failures,due.counted_from,reads.read_through,
       reads.recheck_through,
       CASE WHEN reads.added_cards_read_at IS NULL AND reads.recheck_through IS NULL THEN NULL
         ELSE reads.recheck_started_at END AS recheck_started_at,reads.lease_id::text";
pub(crate) const HOLD: &str = "UPDATE channels_ebay_order_reads SET lease_until=clock_timestamp()+interval '3 minutes'
     WHERE connection_id=$1 AND lease_id=$2::text::uuid AND lease_until>clock_timestamp() RETURNING connection_id";
pub(crate) const FINISH: &str = "UPDATE channels_ebay_order_reads SET lease_id=NULL,lease_until=NULL,read_through=$3,recheck_through=$4,
     recheck_started_at=$5,failures=0,problem=NULL,due_at=$6,
     added_cards_read_at=CASE WHEN $4::timestamptz IS NULL AND $5::timestamptz IS NOT NULL
       THEN coalesce(added_cards_read_at,now()) ELSE added_cards_read_at END
     WHERE connection_id=$1 AND lease_id=$2::text::uuid";
pub(crate) const FAIL: &str = "UPDATE channels_ebay_order_reads SET lease_id=NULL,lease_until=NULL,failures=$3,problem=$4,
     due_at=now()+make_interval(secs=>$5),read_through=$6 WHERE connection_id=$1 AND lease_id=$2::text::uuid";
pub(crate) const LINKS: &str = "SELECT external_listing_id AS listing_id,variation,counted_from,sales_from FROM channels_ebay_sale_links
       WHERE connection_id=$1";
pub(crate) const STORED: &str = "SELECT order_id,line_item_id,state,detail,variation,quantity,unit_price_amount,cancelled,checked_at IS NOT NULL AS checked,
           EXISTS (SELECT 1 FROM channel_fulfillment_orders told WHERE told.connection_id=$1
             AND told.order_reference=order_id AND told.status='refunded') AS given_up
         FROM channels_ebay_order_lines WHERE connection_id=$1 AND order_id=ANY($2::text[])";
pub(crate) const DROP: &str = "DELETE FROM channels_ebay_order_lines WHERE connection_id=$1 AND order_id=$2 AND line_item_id=$3";
pub(crate) const STORE: &str = "INSERT INTO channels_ebay_order_lines
         (connection_id,order_id,line_item_id,account_id,external_listing_id,variation,quantity,unit_price_amount,sold_at,
          state,detail,cancelled) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         ON CONFLICT(connection_id,order_id,line_item_id) DO UPDATE SET variation=EXCLUDED.variation,
         quantity=EXCLUDED.quantity,unit_price_amount=EXCLUDED.unit_price_amount,state=EXCLUDED.state,detail=EXCLUDED.detail,
         cancelled=EXCLUDED.cancelled,
         cancellation_untold=channels_ebay_order_lines.cancellation_untold OR (EXCLUDED.cancelled AND NOT channels_ebay_order_lines.cancelled),
         checked_at=CASE WHEN $13 THEN channels_ebay_order_lines.checked_at END";
pub(crate) const TOTALS: &str = "UPDATE channels_ebay_order_lines line SET order_totals=read.value
     FROM jsonb_each($2::text::jsonb) read WHERE line.connection_id=$1 AND line.order_id=read.key
       AND line.order_totals IS DISTINCT FROM read.value";
/// Oldest first. An unmapped sale whose item is still in no location that the Connection
/// sells from comes last, so it never keeps out one that can be recorded.
pub(crate) const UNRECORDED: &str = r#"SELECT line.order_id AS "orderId",line.line_item_id AS "lineItemId",line.state,line.detail,line.quantity,
       line.unit_price_amount AS "unitPriceAmount",line.sold_at AS "soldAt",link.inventory_item_id AS "inventoryItemId",
       link.listing_id AS "listingId"
     FROM channels_ebay_order_lines line LEFT JOIN channels_ebay_sale_links link ON link.connection_id=line.connection_id
       AND link.external_listing_id=line.external_listing_id AND link.variation=line.variation
     LEFT JOIN channel_connections connection ON connection.connection_id=line.connection_id
     LEFT JOIN channels_inventory_item_facts item ON item.item_id=link.inventory_item_id AND item.account_id=connection.account_id
     WHERE line.connection_id=$1 AND line.checked_at IS NULL AND line.state IN ('pending','recording','unmapped')
       AND line.quantity IS NOT NULL AND line.unit_price_amount IS NOT NULL AND line.variation IS NOT NULL
     ORDER BY line.state='unmapped' AND (connection.bindings @>
         jsonb_build_array(jsonb_build_object('storageLocationId',item.storage_location_id))) IS NOT TRUE,
       line.sold_at,line.order_id,line.line_item_id LIMIT 500"#;
/// Recorded sales eBay cancelled that Inventory has not heard of. A line cancelled while its
/// sale is still to be recorded waits for it.
pub(crate) const UNTOLD: &str = r#"SELECT order_id AS "orderId",line_item_id AS "lineItemId" FROM channels_ebay_order_lines
     WHERE connection_id=$1 AND cancellation_untold AND state='recorded' ORDER BY sold_at,order_id,line_item_id LIMIT 500"#;
pub(crate) const TOLD: &str = "UPDATE channels_ebay_order_lines SET cancellation_untold=false
     WHERE connection_id=$1 AND order_id=$2 AND line_item_id=$3";
pub(crate) const TARGET: &str = "SELECT connection.account_id AS connection_account_id,connection.bindings,item.account_id AS item_account_id,
            item.storage_location_id
     FROM channel_connections AS connection
     LEFT JOIN channels_inventory_item_facts AS item ON item.item_id=$2
     WHERE connection.connection_id=$1";
/// A change noticed while the sale was being recorded still needs the seller afterwards.
pub(crate) const MOVE: &str = "UPDATE channels_ebay_order_lines
     SET state=$4,detail=coalesce($5::text,CASE WHEN detail IN ('quantity-changed','refunded') THEN detail END),
       committed_sale=coalesce($6::text::jsonb,committed_sale)
     WHERE connection_id=$1 AND order_id=$2 AND line_item_id=$3 AND checked_at IS NULL RETURNING order_id";
/// The stock change a recorded sale caused gets a moment to arrive before the listing is
/// compared with eBay.
pub const SOON: &str = "UPDATE channels_ebay_sale_links link SET check_due_at=now()+interval '2 minutes'
     FROM channels_ebay_order_lines line WHERE line.connection_id=$1 AND line.order_id=$2 AND line.line_item_id=$3
       AND link.connection_id=line.connection_id AND link.external_listing_id=line.external_listing_id
       AND link.check_due_at>now()+interval '2 minutes'";

/// A claim that lapsed, or that a disconnect ended.
const LOST: Stop = Stop::Refused("claim-lost");
/// What is known of a sale is not something Inventory takes (`normalizeExternalChannelSaleCommand`).
const UNSOUND: Stop = Stop::Refused("sale-command-refused");

/// One seller, whose orders are this worker's to read until its claim lapses
/// (`EbayOrderReadJob`).
pub(super) struct Job {
    pub connection: String,
    pub account: String,
    pub binding: String,
    lease: String,
    /// When it was claimed.
    pub now: i64,
    failures: i32,
    progress: Progress,
}

impl Job {
    pub(super) fn scope(&self) -> Result<Scope<'_>, Error> {
        Ok(Scope {
            account: &self.account,
            connection: &self.connection,
            now: date(self.now)?,
        })
    }
}

/// Reads one seller's orders after another's, as long as there is time (`readDueOrders`).
pub(super) async fn run(pass: &Pass<'_, '_>) {
    while pass.within(CLAIMED) {
        let environment = pass.ebay.environment();
        let claimed = pass
            .on(async |handler: &mut Handler<'_>| claim(handler, environment).await)
            .await;
        match claimed {
            Ok(Some(job)) => pass.note(&job.connection, turn(pass, &job).await),
            Ok(None) => return,
            Err(stop) => return pass.note("order-reads", Err(stop)),
        }
    }
}

async fn claim(handler: &Handler<'_>, environment: Environment) -> Result<Option<Job>, Stop> {
    let rows = handler.rows(CLAIM, &[&environment.as_str()]).await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    Ok(Some(Job {
        connection: column(row, 0)?,
        account: column(row, 1)?,
        binding: column(row, 2)?,
        now: time(row, 3)?,
        failures: column(row, 4)?,
        progress: Progress {
            counted_from: time(row, 5)?,
            read_through: maybe_time(row, 6)?,
            recheck_through: maybe_time(row, 7)?,
            recheck_started: maybe_time(row, 8)?,
        },
        lease: column(row, 9)?,
    }))
}

/// Locks and extends the claim, so that a later claim or a disconnect stops this one's
/// writes (`holdEbayOrderRead`).
pub(super) async fn hold(handler: &Handler<'_>, job: &Job) -> Result<(), Stop> {
    let held = handler.rows(HOLD, &[&job.connection, &job.lease]).await?;
    if held.is_empty() { Err(LOST) } else { Ok(()) }
}

/// One seller's turn (`processRead`): whether eBay could be read, or the first thing that
/// failed. What is not finished here is found by the next claim.
async fn turn(pass: &Pass<'_, '_>, job: &Job) -> Result<bool, Stop> {
    let window = job.progress.window(job.now);
    let mut progress = job.progress;
    if let Some(window) = window {
        match read(pass, job, window).await? {
            Ok(orders) => {
                pass.on(async |handler: &mut Handler<'_>| save(handler, job, &orders).await)
                    .await?;
                progress = progress.after(window, job.now);
            }
            Err(trouble) => {
                // Sales already read are still recorded while eBay cannot be read.
                let sales = record_sales(pass, job).await?;
                fail(pass, job, trouble, &progress).await?;
                return sales.failed.map_or(Ok(false), Err);
            }
        }
    }
    let mut sales = record_sales(pass, job).await?;
    // Once every sale up to now is known, what is left to ship can be told apart from what
    // is not.
    let caught_up = window.is_some_and(|w| w.kind == Kind::New && w.to == job.now);
    if caught_up && pass.within(OPENED) {
        match follow(pass, job).await {
            Ok(Ok(())) => {}
            Ok(Err(trouble)) => {
                fail(pass, job, trouble, &progress).await?;
                return sales.failed.map_or(Ok(false), Err);
            }
            Err(stop) if pass.ended() || stop == LOST => return Err(stop),
            // Trouble with shipping is reported, and never keeps new sales from being read.
            Err(stop) => {
                sales.failed.get_or_insert(stop);
            }
        }
    }
    finish(pass, job, &progress, sales.cut).await?;
    sales.failed.map_or(Ok(true), Err)
}

/// What eBay says of the orders in a stretch.
async fn read(
    pass: &Pass<'_, '_>,
    job: &Job,
    window: Window,
) -> Result<Result<Vec<Read>, Trouble>, Stop> {
    let Some(token) = pass.token(&job.account, &job.connection).await? else {
        return Ok(Err(Trouble::Unavailable));
    };
    let answer = async {
        let mut orders = provider::created(pass.ebay, &token, window).await?;
        if window.kind == Kind::Recheck {
            orders.extend(provider::changed(pass.ebay, &token, window, job.now).await?);
        }
        Ok(orders)
    };
    let answer = pass.asked(None, answer).await;
    Ok(answer.unwrap_or(Err(Trouble::Unavailable)))
}

/// Reads and keeps what eBay still waits for the seller to ship.
async fn follow(pass: &Pass<'_, '_>, job: &Job) -> Result<Result<(), Trouble>, Stop> {
    let Some(token) = pass.token(&job.account, &job.connection).await? else {
        return Ok(Err(Trouble::Unavailable));
    };
    let answer = pass.asked(None, provider::open(pass.ebay, &token)).await;
    match answer.unwrap_or(Err(Trouble::Unavailable)) {
        Err(trouble) => Ok(Err(trouble)),
        Ok(orders) => pass
            .on(async |handler: &mut Handler<'_>| open::save(handler, job, &orders).await)
            .await
            .map(Ok),
    }
}

/// Ends a claim whose orders were read. More of the past to read, or sales that time ran
/// out for, come straight after other sellers' turns (`finishEbayOrderRead`).
async fn finish(
    pass: &Pass<'_, '_>,
    job: &Job,
    progress: &Progress,
    again: bool,
) -> Result<(), Stop> {
    let due = if again || progress.window(job.now).is_some() {
        job.now
    } else {
        progress.read_through.unwrap_or(job.now) + POLL
    };
    let maybe = |at: Option<i64>| at.map(date).transpose();
    pass.on(async |handler: &mut Handler<'_>| {
        handler
            .run(
                FINISH,
                &[
                    &job.connection,
                    &job.lease,
                    &maybe(progress.read_through)?,
                    &maybe(progress.recheck_through)?,
                    &maybe(progress.recheck_started)?,
                    &date(due)?,
                ],
            )
            .await?;
        Ok(())
    })
    .await
}

/// Ends a claim that eBay had no answer for, which is asked for again after a while. How far
/// the orders were read before stays, so later sales are never held up by it
/// (`failEbayOrderRead`).
async fn fail(
    pass: &Pass<'_, '_>,
    job: &Job,
    trouble: Trouble,
    progress: &Progress,
) -> Result<(), Stop> {
    let failures = job.failures.saturating_add(1);
    let wait = orders::retry(failures) as f64 / 1000.0;
    let through = progress.read_through.map(date).transpose()?;
    pass.on(async |handler: &mut Handler<'_>| {
        handler
            .run(
                FAIL,
                &[
                    &job.connection,
                    &job.lease,
                    &failures,
                    &trouble.as_str(),
                    &wait,
                    &through,
                ],
            )
            .await?;
        Ok(())
    })
    .await
}

/// Applies what eBay reported. Only lines that sold managed stock, or a card that was added from
/// its listing, are kept, with what their whole order came to (`saveEbayOrders`).
async fn save(handler: &Handler<'_>, job: &Job, orders: &[Read]) -> Result<(), Stop> {
    hold(handler, job).await?;
    // A line listed twice, as by both its order's dates, keeps its first place and what was said
    // last.
    let mut places = HashMap::new();
    let mut lines: Vec<Line> = Vec::new();
    for line in orders.iter().flat_map(|read| &read.lines) {
        let place = *places
            .entry((&line.order, &line.item))
            .or_insert(lines.len());
        match lines.get_mut(place) {
            Some(known) => *known = line.clone(),
            None => lines.push(line.clone()),
        }
    }
    added::name(handler, job, &mut lines).await?;
    added::sold(handler, job, &lines).await?;
    let counted = added::counted(handler, job, &lines).await?;
    let managed = links(handler, &job.connection, &counted).await?;
    lines.retain(|line| managed.contains_key(&line.listing));
    if lines.is_empty() {
        return Ok(());
    }
    let kept: HashSet<&str> = lines.iter().map(|line| line.order.as_str()).collect();
    let stored = stored(handler, &job.connection, &kept).await?;
    let mut changed = Vec::new();
    for line in &lines {
        let known = stored.get(&(line.order.clone(), line.item.clone()));
        let given_up = known.is_some_and(|(_, given_up)| *given_up);
        let known = known.map(|(known, _)| known);
        match plan(line, &managed[&line.listing], known, given_up) {
            Plan::Keep => continue,
            Plan::Drop => {
                handler
                    .run(DROP, &[&job.connection, &line.order, &line.item])
                    .await?
            }
            Plan::Store(kept) => {
                handler
                    .run(
                        STORE,
                        &[
                            &job.connection,
                            &line.order,
                            &line.item,
                            &job.account,
                            &line.listing,
                            &kept.variation,
                            &kept.quantity,
                            &kept.unit_price,
                            &date(line.sold_at)?,
                            &kept.state.as_str(),
                            &kept.detail,
                            &kept.cancelled,
                            &kept.checked,
                        ],
                    )
                    .await?
            }
        };
        changed.push(line.order.clone());
    }
    let totals: Map<_, _> = orders
        .iter()
        .filter(|read| kept.contains(read.order.as_str()))
        .map(|read| (read.order.clone(), read.totals.value()))
        .collect();
    let totals = js::stringify(&Value::Object(totals));
    handler.run(TOTALS, &[&job.connection, &totals]).await?;
    js::sort(&mut changed);
    changed.dedup();
    for order in &changed {
        reconcile_attention(handler, &job.scope()?, order).await?;
    }
    Ok(())
}

/// The seller's listings with stock here, each with its variations. Once a listing is managed, a
/// line without a SKU goes by what the seller confirmed then, so the link of an added card comes
/// last. Its sales count since it was added where `counted` says when that was.
async fn links(
    handler: &Handler<'_>,
    connection: &str,
    counted: &HashMap<String, i64>,
) -> Result<HashMap<String, Vec<Link>>, Error> {
    let mut managed: HashMap<_, Vec<_>> = HashMap::new();
    for row in &handler.rows(LINKS, &[&connection]).await? {
        let mut link = Link {
            listing: column(row, 0)?,
            variation: column(row, 1)?,
            counted_from: time(row, 2)?,
            sales_from: time(row, 3)?,
        };
        let others = managed.entry(link.listing.clone()).or_default();
        if link.variation == added::ADDED {
            if let Some(since) = counted.get(&link.listing) {
                link.sales_from = *since;
            }
            others.push(link);
        } else {
            others.insert(0, link);
        }
    }
    Ok(managed)
}

/// What is kept of these orders' lines, by order and line, and whether shipping was told
/// that the order was refunded.
async fn stored(
    handler: &Handler<'_>,
    connection: &str,
    orders: &HashSet<&str>,
) -> Result<HashMap<(String, String), (Stored, bool)>, Error> {
    let orders: Vec<_> = orders.iter().collect();
    let rows = handler.rows(STORED, &[&connection, &orders]).await?;
    let line = |row| {
        let stored = Stored {
            state: state(row, 2)?,
            detail: column(row, 3)?,
            variation: column(row, 4)?,
            quantity: column(row, 5)?,
            unit_price: column(row, 6)?,
            cancelled: column(row, 7)?,
            checked: column(row, 8)?,
        };
        let given_up = column(row, 9)?;
        Ok(((column(row, 0)?, column(row, 1)?), (stored, given_up)))
    };
    rows.iter().map(line).collect()
}

pub(super) fn state(row: &tokio_postgres::Row, at: usize) -> Result<State, Error> {
    State::named(column(row, at)?).ok_or(Error::State)
}

/// A sale Inventory still has to record (`EbayOrderSale`).
struct Sale {
    order: String,
    item: String,
    state: State,
    detail: Option<String>,
    quantity: i32,
    unit_price: String,
    sold_at: i64,
    /// The stock its listing sells, where that is still known.
    stock: Option<String>,
    listing: Option<String>,
}

/// What came of the sales Inventory still had to record or to hear were cancelled.
struct Sales {
    /// Why the first that failed did.
    failed: Option<Stop>,
    /// Time ran out before the last of them.
    cut: bool,
}

impl Sales {
    /// Keeps how one sale went. One that fails never holds back the others, but one that finds
    /// its claim or the pass at an end does.
    fn came(&mut self, pass: &Pass<'_, '_>, result: Result<(), Stop>) -> Result<(), Stop> {
        match result {
            Err(stop) if pass.ended() || stop == LOST => return Err(stop),
            Err(stop) => {
                self.failed.get_or_insert(stop);
            }
            Ok(()) => {}
        }
        Ok(())
    }
}

/// Records what is outstanding, then tells of what was cancelled since, each the oldest first.
async fn record_sales(pass: &Pass<'_, '_>, job: &Job) -> Result<Sales, Stop> {
    let outstanding = pass
        .on(async |handler: &mut Handler<'_>| unrecorded(handler, &job.connection).await)
        .await?;
    let mut sales = Sales {
        failed: None,
        cut: false,
    };
    for sale in &outstanding {
        if !pass.within(RECORDED) {
            sales.cut = true;
            return Ok(sales);
        }
        sales.came(pass, record(pass, job, sale).await)?;
    }
    let cancelled = pass
        .on(async |handler: &mut Handler<'_>| untold(handler, &job.connection).await)
        .await?;
    for line in &cancelled {
        if !pass.within(RECORDED) {
            sales.cut = true;
            break;
        }
        sales.came(pass, cancel(pass, job, line).await)?;
    }
    Ok(sales)
}

/// The order and the line of each sale that was cancelled.
async fn untold(handler: &Handler<'_>, connection: &str) -> Result<Vec<[String; 2]>, Stop> {
    let rows = handler.rows(UNTOLD, &[&connection]).await?;
    let line = |row| Ok([column(row, 0)?, column(row, 1)?]);
    rows.iter().map(line).collect()
}

/// Tells Inventory of one cancelled sale, under the key it was recorded with. Inventory keeps
/// one cancellation for a sale, so a stop before the line is settled only repeats it.
async fn cancel(pass: &Pass<'_, '_>, job: &Job, [order, item]: &[String; 2]) -> Result<(), Stop> {
    let key = sale_key(pass.ebay.environment(), &job.binding, order, item);
    let cancellation = Cancellation::read(&job.account, key).ok_or(UNSOUND)?;
    pass.cancel(&cancellation).await?;
    pass.on(async |handler: &mut Handler<'_>| {
        hold(handler, job).await?;
        handler.run(TOLD, &[&job.connection, order, item]).await?;
        Ok(())
    })
    .await
}

async fn unrecorded(handler: &Handler<'_>, connection: &str) -> Result<Vec<Sale>, Stop> {
    let rows = handler.rows(UNRECORDED, &[&connection]).await?;
    let sale = |row| {
        Ok(Sale {
            order: column(row, 0)?,
            item: column(row, 1)?,
            state: state(row, 2)?,
            detail: column(row, 3)?,
            quantity: column(row, 4)?,
            unit_price: column(row, 5)?,
            sold_at: time(row, 6)?,
            stock: column(row, 7)?,
            listing: column(row, 8)?,
        })
    };
    rows.iter().map(sale).collect()
}

/// Has Inventory record one sale. That it is about to is stored first, and Inventory keeps
/// one sale per key, so a stop at any point is finished by a later turn without counting it
/// twice.
async fn record(pass: &Pass<'_, '_>, job: &Job, sale: &Sale) -> Result<(), Stop> {
    let place = pass
        .on(async |handler: &mut Handler<'_>| {
            match target(handler, job, sale.stock.as_deref()).await? {
                Ok(place) => {
                    let ours = moved(handler, job, sale, State::Recording, None, None).await?;
                    Ok(ours.then_some(place))
                }
                Err(reason) => {
                    if sale.state != State::Unmapped || sale.detail.as_deref() != Some(reason) {
                        moved(handler, job, sale, State::Unmapped, Some(reason), None).await?;
                    }
                    Ok(None)
                }
            }
        })
        .await?;
    // Its place is not known, or the seller has dealt with it in the meantime.
    let Some((item, location)) = place else {
        return Ok(());
    };
    let environment = pass.ebay.environment();
    let mut command = json!({
        "accountId": job.account,
        "inventoryItemId": item,
        "storageLocationId": location,
        "saleKey": sale_key(environment, &job.binding, &sale.order, &sale.item),
        "requestedQuantity": sale.quantity,
        "unitPriceAmount": sale.unit_price,
        "currencyCode": "USD",
        "soldAt": clock::iso(sale.sold_at).ok_or(Error::State)?,
        "connectionAuditReference": job.connection,
    });
    if let Some(listing) = &sale.listing {
        command["listingId"] = listing.as_str().into();
    }
    let command = Command::read(&command).ok_or(UNSOUND)?;
    let outcome = pass.record(&command).await?;
    pass.on(async |handler: &mut Handler<'_>| {
        let (state, detail, kept) = match &outcome {
            Outcome::Committed(kept) => (State::Recorded, None, Some(kept)),
            Outcome::Conflict => (State::Refused, Some(INVENTORY_REFUSED), None),
        };
        moved(handler, job, sale, state, detail, kept).await
    })
    .await
    .map(drop)
}

/// Where a sale of one Inventory item comes from: the item and its place, or why Chase Sets
/// cannot say (`resolveInventoryItemSaleTarget`).
async fn target(
    handler: &Handler<'_>,
    job: &Job,
    stock: Option<&str>,
) -> Result<Result<(String, String), &'static str>, Error> {
    let Some(item) = stock else {
        return Ok(Err("link-not-found"));
    };
    let rows = handler.rows(TARGET, &[&job.connection, &item]).await?;
    let Some(row) = rows.first() else {
        return Ok(Err("link-not-found"));
    };
    let account: Option<&str> = column(row, 0)?;
    let Some(owner) = column::<Option<&str>>(row, 2)? else {
        return Ok(Err("item-not-found"));
    };
    if account != Some(&job.account) || owner != job.account {
        return Ok(Err("account-mismatch"));
    }
    let location = column::<Option<&str>>(row, 3)?.filter(|id| !id.is_empty());
    let Some(location) = location else {
        return Ok(Err("storage-location-not-found"));
    };
    let bindings: Option<Value> = column(row, 1)?;
    let bindings = bindings.as_ref().and_then(Value::as_array);
    let named = |binding: &Value| binding["storageLocationId"].as_str() == Some(location);
    if !bindings.is_some_and(|all| all.iter().any(named)) {
        return Ok(Err("storage-location-not-bound"));
    }
    Ok(Ok((item.to_owned(), location.to_owned())))
}

/// Says how far a line's sale is. False when the seller already answered the line, which
/// ends Chase Sets' part in it (`moveEbayOrderLine`).
async fn moved(
    handler: &Handler<'_>,
    job: &Job,
    sale: &Sale,
    state: State,
    detail: Option<&str>,
    kept: Option<&Value>,
) -> Result<bool, Stop> {
    hold(handler, job).await?;
    let (connection, order, item) = (&job.connection, &sale.order, &sale.item);
    let kept = kept.map(js::stringify);
    let state_name = state.as_str();
    let found = handler
        .rows(
            MOVE,
            &[connection, order, item, &state_name, &detail, &kept],
        )
        .await?;
    if found.is_empty() {
        return Ok(false);
    }
    if state == State::Recorded {
        handler.run(SOON, &[connection, order, item]).await?;
    }
    reconcile_attention(handler, &job.scope()?, order).await?;
    Ok(true)
}
