//! One leased pass of the job: a page of prices, or a page of listings, for the review
//! that has waited longest.
//!
//! Pricing is read in a transaction on its own database, and none is open on Marketplace's
//! meanwhile. An item is listed in one transaction and put on sale in the next, each with
//! what the review records of it.
use crate::{Tried, Unlisted, key, tried};
use chase_sets_marketplace_listing_command_runner::{
    Outcome, Stock,
    attempt::listing_id,
    outside,
    postgres::{
        TARGET as MARKETPLACE,
        stock::{IDENTITY, create, publish},
    },
};
use chase_sets_pricing_repricing_round_inputs::{
    Product,
    opening::Opening,
    postgres::{INVENTORY, in_force, opening_prices},
};
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, job::JobPass, sweeps::Done};
use chase_sets_projection_runner::{
    js,
    postgres::{
        Audit, Handler,
        append::{Context, now},
        job::Schedule,
        steps::{Completion, Fault, Steps, Tally, run_steps_fenced},
    },
};
use serde_json::Value;
use std::{num::NonZeroU32, time::Duration};
use tokio_postgres::{
    Row,
    types::{FromSql, ToSql},
};

const PRICING: &str = "pricing";
/// The contexts this job opens beyond its own: Pricing for the prices, Commercial Terms
/// for fees, Inventory for the names of a seller's own market, Identity for a seller
/// Commercial Terms does not have yet and Channels for items that may sell elsewhere.
pub const FURTHER: &[&str] = &[
    PRICING,
    "commercial-terms",
    INVENTORY,
    IDENTITY,
    outside::CONTEXT,
];

/// `PRICING_PAGE`.
const PRICES: usize = 500;
/// `LISTING_PAGE`.
const LISTINGS: usize = 40;
/// `LISTINGS_AT_ONCE`: how many are tried before a failure ends the page.
const TOGETHER: usize = 4;
/// No more listings are begun later in a pass than this.
const STARTING: Duration = Duration::from_secs(30);
/// How often a step is decided again after what it read moved.
const TRIES: usize = 3;

/// Public so the host's registry reads its schedule.
pub struct UnlistedStock;

impl UnlistedStock {
    pub const SCHEDULE: Schedule = Schedule {
        name: "marketplace.unlisted-stock-work",
        target: MARKETPLACE,
        statement_seconds: NonZeroU32::new(15).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
}

const DUE: &str = "SELECT account_id, pricing_id, status, after_item_id, event_context
       FROM marketplace_unlisted_stock_reviews
       WHERE status IN ('pricing', 'listing') AND available_at <= now()
       ORDER BY updated_at LIMIT 1";
const POSTPONE: &str = "UPDATE marketplace_unlisted_stock_reviews
         SET available_at = now() + interval '30 seconds', updated_at = now()
         WHERE account_id = $1 AND pricing_id = $2";
/// `listUnlistedStock`.
const STOCK: &str = "SELECT stock.item_id, stock.catalog_catalog_item_id, stock.product_id, stock.item_title, stock.item_subtitle,
       stock.product_summary, stock.is_graded, stock.available_quantity,
       COALESCE(jsonb_typeof(stock.product_measure_snapshot) = 'object', false) AS has_shipping_measure
     FROM (
       SELECT item.item_id, item.catalog_catalog_item_id, item.product_id, catalog_item.title AS item_title,
         catalog_item.subtitle AS item_subtitle, COALESCE(jsonb_typeof(item.graded_card) = 'object', false) AS is_graded,
         item.total_quantity - active_holds.held_quantity AS available_quantity,
         (
        CASE
          WHEN catalog_item.product_schema IS NULL THEN NULL
          ELSE (
            SELECT string_agg(part, ' | ' ORDER BY ordinality)
            FROM (
              SELECT
                ordinality,
                COALESCE(dimension->>'dimensionName', dimension->>'dimensionId') || ': ' ||
                COALESCE(
                  option->'labels'->0->>'value',
                  option->>'code',
                  selection->>'optionId'
                ) AS part
              FROM jsonb_array_elements(item.selected_options) WITH ORDINALITY AS selected(selection, ordinality)
              LEFT JOIN LATERAL (
                SELECT dimension
                FROM jsonb_array_elements(COALESCE(catalog_item.product_schema->'dimensions', '[]'::jsonb)) AS dimension
                WHERE dimension->>'dimensionId' = selection->>'dimensionId'
              ) matched_dimension ON TRUE
              LEFT JOIN LATERAL (
                SELECT option
                FROM jsonb_array_elements(COALESCE(matched_dimension.dimension->'allowedOptions', '[]'::jsonb)) AS option
                WHERE option->>'optionId' = selection->>'optionId'
              ) matched_choice ON TRUE
            ) parts
          )
        END
      ) AS product_summary,
      (
        SELECT measure
        FROM jsonb_array_elements(COALESCE(catalog_item.product_measure_snapshots, '[]'::jsonb)) AS measure
        WHERE measure->>'productId' = item.product_id
        LIMIT 1
      ) AS product_measure_snapshot
    FROM marketplace_supply_items AS item
    INNER JOIN marketplace_supply_locations AS location
      ON location.storage_location_id = item.storage_location_id
    LEFT JOIN marketplace_catalog_items AS catalog_item
      ON catalog_item.catalog_item_id = item.catalog_catalog_item_id
    LEFT JOIN LATERAL (
      SELECT COALESCE(SUM(supply_hold.quantity), 0)::integer AS held_quantity
      FROM marketplace_supply_holds AS supply_hold
      WHERE supply_hold.item_id = item.item_id
        AND supply_hold.status = 'active'
    ) AS active_holds ON TRUE
    WHERE item.account_id = $1
      AND item.total_quantity - active_holds.held_quantity > 0
      AND NOT EXISTS (
        SELECT 1 FROM marketplace_listing_pages AS listing
        WHERE listing.inventory_item_id = item.item_id AND listing.status <> 'withdrawn'
      )
         AND item.item_id > $2
       ORDER BY item.item_id
       LIMIT $3
     ) AS stock
     ORDER BY stock.item_id";
/// The cursor only moves from where this page started, so another worker's copy of the
/// page writes nothing.
const PRICED: &str = "WITH review AS (
         UPDATE marketplace_unlisted_stock_reviews
         SET after_item_id = $4, updated_at = now(),
           status = CASE WHEN $5 THEN 'ready' ELSE status END,
           priced_at = CASE WHEN $5 THEN now() ELSE priced_at END,
           revision = CASE WHEN $5 THEN revision + 1 ELSE revision END
         WHERE account_id = $1 AND pricing_id = $2 AND after_item_id = $3 AND status = 'pricing'
         RETURNING account_id, pricing_id
       ), gone AS (
         DELETE FROM marketplace_unlisted_stock_review_items AS item USING review
         WHERE $5 AND item.account_id = review.account_id AND item.pricing_id <> review.pricing_id
           AND NOT EXISTS (
             SELECT 1 FROM jsonb_to_recordset($6::text::jsonb) AS priced(inventory_item_id text)
             WHERE priced.inventory_item_id = item.inventory_item_id
           )
       )
       INSERT INTO marketplace_unlisted_stock_review_items AS item (
         account_id, pricing_id, inventory_item_id, item_title, item_subtitle, product_summary, quantity,
         price_amount, price_currency_code, price_basis, blocked, reason
       )
       SELECT review.account_id, review.pricing_id, priced.*
       FROM review, jsonb_to_recordset($6::text::jsonb) AS priced(
         inventory_item_id text, item_title text, item_subtitle text, product_summary text, quantity integer,
         price_amount numeric, price_currency_code text, price_basis text, blocked boolean, reason text
       )
       ON CONFLICT (account_id, inventory_item_id) DO UPDATE SET pricing_id = EXCLUDED.pricing_id,
         item_title = EXCLUDED.item_title, item_subtitle = EXCLUDED.item_subtitle,
         product_summary = EXCLUDED.product_summary, quantity = EXCLUDED.quantity,
         price_amount = CASE WHEN item.price_basis = 'seller' THEN item.price_amount ELSE EXCLUDED.price_amount END,
         price_currency_code = CASE
           WHEN item.price_basis = 'seller' THEN item.price_currency_code ELSE EXCLUDED.price_currency_code END,
         price_basis = CASE WHEN item.price_basis = 'seller' THEN 'seller' ELSE EXCLUDED.price_basis END,
         blocked = EXCLUDED.blocked,
         reason = CASE WHEN item.price_basis = 'seller' AND NOT EXCLUDED.blocked THEN NULL ELSE EXCLUDED.reason END,
         outcome = NULL, listing_id = NULL, attempts = 0, updated_at = now()";
const READY: &str = "SELECT item.inventory_item_id, item.price_amount::text AS price_amount, item.price_currency_code, item.attempts
       FROM marketplace_unlisted_stock_review_items AS item
       WHERE item.account_id = $1 AND item.pricing_id = $2
         AND item.outcome IS NULL AND NOT item.blocked AND item.price_amount IS NOT NULL
       ORDER BY item.attempts, item.inventory_item_id LIMIT $3";
const LISTED: &str = "UPDATE marketplace_unlisted_stock_reviews
       SET status = CASE WHEN $3 THEN 'completed' ELSE status END,
         revision = CASE WHEN $3 THEN revision + 1 ELSE revision END, updated_at = now()
       WHERE account_id = $1 AND pricing_id = $2 AND status = 'listing'";
const TRIED: &str = "UPDATE marketplace_unlisted_stock_review_items
       SET outcome = $4, reason = $5, listing_id = $6, attempts = $7, updated_at = now()
       WHERE account_id = $1 AND inventory_item_id = $2 AND pricing_id = $3 AND outcome IS NULL";

fn column<'a, T: FromSql<'a>>(row: &'a Row, at: usize) -> Result<T, Error> {
    row.try_get(at).map_err(|_| Error::State)
}

async fn rows(
    handler: &Handler<'_>,
    sql: &'static str,
    params: &[&(dyn ToSql + Sync)],
) -> Result<Vec<Row>, Error> {
    let statement = handler.prepare(sql).await?;
    handler.query(&statement, params).await
}

async fn write(
    handler: &Handler<'_>,
    sql: &'static str,
    params: &[&(dyn ToSql + Sync)],
) -> Result<u64, Error> {
    let statement = handler.prepare(sql).await?;
    handler.execute(&statement, params).await
}

/// One leased pass of `marketplace.unlisted-stock-work`. The host names every context of
/// `FURTHER` (`contexts::keep`) before the first.
///
/// Of the pass it returns, `due` counts the items of the page, `ran` those it is done with
/// and `acted` those of them it priced or put on sale. `failed` names an item that has to
/// be tried again, or the seller whose review does, with the reason. Such a review is left
/// alone for 30 seconds.
pub async fn run_unlisted_stock(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let work = async |steps: &mut Steps<'_>| {
        let due = steps.on(MARKETPLACE, async |handler: &mut Handler<'_>| {
            let rows = rows(handler, DUE, &[]).await?;
            rows.first().map(Review::read).transpose()
        });
        let Some(review) = due.await? else {
            return Ok(Tally::of(0).into());
        };
        let done = match review.listing {
            true => list_page(steps, &review).await,
            false => price_page(steps, &review).await,
        };
        let done = match done {
            Ok(done) => done,
            Err(Fault::Ends(error)) => return Err(error),
            Err(Fault::Failed(code)) => {
                let mut tally = Tally::of(1);
                tally.count(&review.seller, Err(Fault::Failed(code)))?;
                tally.into()
            }
        };
        if !done.failed.is_empty() {
            let postponed = steps.on(MARKETPLACE, async |handler: &mut Handler<'_>| {
                write(handler, POSTPONE, &[&review.seller, &review.pricing]).await
            });
            postponed.await?;
            let mut codes = done.failed.iter().map(|own| own.code.as_deref());
            if !codes.all(|code| code.is_some_and(|own| WAITS.contains(&own))) {
                steps.complete_as(Completion::Skip);
            }
        }
        Ok(done)
    };
    run_steps_fenced(
        &UnlistedStock::SCHEDULE,
        interval_ms,
        target,
        control,
        owner,
        work,
    )
    .await
}

/// A review that waits for prices or for listings.
struct Review {
    seller: String,
    pricing: String,
    listing: bool,
    after: String,
    /// Who confirmed it, for the events of its listings.
    context: Option<Value>,
}

impl Review {
    fn read(row: &Row) -> Result<Self, Error> {
        let status: &str = column(row, 2)?;
        Ok(Self {
            seller: column(row, 0)?,
            pricing: column(row, 1)?,
            listing: status == "listing",
            after: column(row, 3)?,
            context: column(row, 4)?,
        })
    }
}

/// `EventStoreContext`, as a review stores it.
fn context(stored: &Value) -> Option<Context> {
    let of = |at: &str| stored.pointer(at)?.as_str().map(str::to_owned);
    Some(Context {
        audit: Audit {
            performed_by_user_id: of("/audit/performedByUserId")?,
            for_account_id: of("/audit/forAccountId")?,
            tenant_id: of("/tenantId")?,
        },
        trace_id: of("/trace/traceId"),
        span_id: of("/trace/spanId"),
        parent_span_id: of("/trace/parentSpanId"),
        trace_state: of("/trace/traceState"),
    })
}

/// `pricePage`.
async fn price_page(steps: &mut Steps<'_>, review: &Review) -> Result<Done, Fault> {
    let Review {
        seller,
        pricing,
        after,
        ..
    } = review;
    let stock = steps.on(MARKETPLACE, async |handler: &mut Handler<'_>| {
        let limit = PRICES as i64;
        let rows = rows(handler, STOCK, &[seller, after, &limit]).await?;
        rows.iter().map(unlisted).collect::<Result<Vec<_>, _>>()
    });
    let stock = stock.await?;
    let openings = match stock.is_empty() {
        true => Vec::new(),
        false => openings(steps, review, &stock).await?,
    };
    let priced = |own: &&Opening| matches!(own, Opening::Priced { .. });
    let acted = openings.iter().filter(priced).count() as u64;
    let rows: Vec<_> = stock
        .iter()
        .zip(&openings)
        .map(|(own, at)| own.row(at))
        .collect();
    let rows = js::stringify(&rows.into());
    let next = stock.last().map_or(after, |own| &own.item);
    let last = stock.len() < PRICES;
    let written = steps.on(MARKETPLACE, async |handler: &mut Handler<'_>| {
        write(
            handler,
            PRICED,
            &[seller, pricing, after, next, &last, &rows],
        )
        .await
    });
    written.await?;
    let due = stock.len() as u64;
    Ok(JobPass::Ran {
        due,
        ran: due,
        acted,
    }
    .into())
}

/// What the review says a wait for Commercial Terms is for. Such a pass did what it could.
const WAITS: [&str; 2] = ["prices-wait-account-terms", "prices-wait-fee-document"];

/// What Pricing opens each of `stock` at. It fails as a whole while Pricing cannot say it
/// of one of them, so no item is priced without what its seller's policy asks for.
async fn openings(
    steps: &mut Steps<'_>,
    review: &Review,
    stock: &[Unlisted],
) -> Result<Vec<Opening>, Fault> {
    let seller = &review.seller;
    let asked = stock.iter().map(|own| own.stock(seller, &review.pricing));
    let asked: Vec<_> = asked.collect();
    let openings = steps.on(PRICING, async |handler: &mut Handler<'_>| {
        let at = now()?;
        let own = in_force(handler, &at).await?;
        let engine = (&own.engine).into();
        opening_prices(handler, seller, &asked, &at, &engine, &own.private).await
    });
    let openings = openings.await?;
    openings.map_err(|code| Fault::Failed(format!("prices-wait-{code}")))
}

fn unlisted(row: &Row) -> Result<Unlisted, Error> {
    Ok(Unlisted {
        item: column(row, 0)?,
        product: Product {
            catalog_item_id: column(row, 1)?,
            product_id: column(row, 2)?,
        },
        title: column(row, 3)?,
        subtitle: column(row, 4)?,
        summary: column(row, 5)?,
        graded: column(row, 6)?,
        quantity: column::<i32>(row, 7)?.into(),
        measured: column(row, 8)?,
    })
}

/// `ReadyItem`: an item of the review that is to be put on sale.
struct Ready {
    item: String,
    amount: String,
    currency: String,
    attempts: i32,
}

/// `listPage`.
async fn list_page(steps: &mut Steps<'_>, review: &Review) -> Result<Done, Fault> {
    let context = review.context.as_ref().and_then(context);
    let context = context.ok_or_else(|| Fault::Failed("nobody-confirmed".into()))?;
    let ids: [&(dyn ToSql + Sync); 2] = [&review.seller, &review.pricing];
    let page = steps.on(MARKETPLACE, async |handler: &mut Handler<'_>| {
        let limit = LISTINGS as i64;
        let rows = rows(handler, READY, &[ids[0], ids[1], &limit]).await?;
        let ready = |row: &Row| {
            Ok(Ready {
                item: column(row, 0)?,
                amount: column(row, 1)?,
                currency: column(row, 2)?,
                attempts: column(row, 3)?,
            })
        };
        rows.iter().map(ready).collect::<Result<Vec<_>, _>>()
    });
    let page = page.await?;
    let mut tally = Tally::of(page.len());
    let mut last = page.len() < LISTINGS;
    for (batch, items) in page.chunks(TOGETHER).enumerate() {
        if batch > 0 && steps.elapsed() >= STARTING {
            // The next pass goes on with them.
            last = false;
            break;
        }
        let mut failed = false;
        for ready in items {
            let listed = list(steps, review, &context, ready).await;
            failed |= matches!(listed, Err(Fault::Failed(_)));
            tally.count(&ready.item, listed)?;
        }
        // The rest would most likely fail the same way, and each try counts.
        if failed {
            return Ok(tally.into());
        }
    }
    let listed = steps.on(MARKETPLACE, async |handler: &mut Handler<'_>| {
        write(handler, LISTED, &[ids[0], ids[1], &last]).await
    });
    listed.await?;
    Ok(tally.into())
}

/// `listItem`: lists one item, puts it on sale and records what became of it. Whether it
/// is on sale, or why it has to be tried again.
async fn list(
    steps: &mut Steps<'_>,
    review: &Review,
    context: &Context,
    ready: &Ready,
) -> Result<bool, Fault> {
    let seller = &review.seller;
    let key = key(&review.pricing, &ready.item);
    let listing = listing_id(seller, &key);
    let asked = Stock {
        item: ready.item.clone(),
        amount: ready.amount.clone(),
        currency: ready.currency.clone(),
    };
    let created = decided(steps, async |handler: &mut Handler<'_>| {
        let created = create(handler, context, seller, &key, &asked).await?;
        if let Outcome::Refused(_) = created {
            record(
                handler,
                review,
                ready,
                tried(&created, ready.attempts),
                None,
            )
            .await?;
        }
        Ok(created)
    });
    let created = created.await?;
    let mut made = None;
    let came = match created {
        Outcome::Done => {
            made = Some(listing.as_str());
            let published = decided(steps, async |handler: &mut Handler<'_>| {
                let published = publish(handler, context, seller, &key, &listing).await?;
                if !matches!(published, Outcome::Failed(_)) {
                    let tried = tried(&published, ready.attempts);
                    record(handler, review, ready, tried, made).await?;
                }
                Ok(published)
            });
            published.await?
        }
        other => other,
    };
    let code = match came {
        Outcome::Done => return Ok(true),
        Outcome::Refused(_) => return Ok(false),
        Outcome::Failed(code) => code,
    };
    let failed = steps.on(MARKETPLACE, async |handler: &mut Handler<'_>| {
        record(handler, review, ready, tried(&came, ready.attempts), made).await
    });
    failed.await?;
    Err(Fault::Failed(code.into()))
}

/// What a command decides in a transaction that settles an open request for the listing or
/// its item. Where what it read moved, it decides again: it begins with what an earlier
/// try did. Only an error that ends the pass is one here.
async fn decided(
    steps: &mut Steps<'_>,
    work: impl AsyncFn(&mut Handler<'_>) -> Result<Outcome, Error>,
) -> Result<Outcome, Error> {
    let mut left = TRIES;
    loop {
        left -= 1;
        let done = steps.on_settling(MARKETPLACE, MARKETPLACE, &work).await;
        return match done {
            Err(Error::Database) if left > 0 => continue,
            Err(error @ (Error::Lease | Error::Drain)) => Err(error),
            Err(Error::Handler | Error::State) => Ok(Outcome::Failed("record-refused")),
            Err(_) => Ok(Outcome::Failed("record-unavailable")),
            done => done,
        };
    }
}

async fn record(
    handler: &Handler<'_>,
    review: &Review,
    ready: &Ready,
    tried: Tried,
    listing: Option<&str>,
) -> Result<(), Error> {
    let Tried {
        outcome,
        reason,
        attempts,
    } = tried;
    let (seller, pricing) = (&review.seller, &review.pricing);
    let params: [&(dyn ToSql + Sync); 7] = [
        seller,
        &ready.item,
        pricing,
        &outcome,
        &reason,
        &listing,
        &attempts,
    ];
    write(handler, TRIED, &params).await.map(drop)
}
