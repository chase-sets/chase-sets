use crate::{
    AMOUNTS, BATCH_LOCK_KEY, BATCH_LOCK_SQL, CHECKPOINT, CREATED, ENDED_CHECKPOINT, ENDED_REPLAY,
    ENDED_SQL, EXPLAIN_SQL, Group, INPUT_WAIT_MS, NOT_AVAILABLE, NOT_ENOUGH, Next, ORDERED_SQL,
    OfferBatch, REPLAY, SOURCE_TYPE, Stop, Supply, Turn, UNITS_CLAIM_MINUTES, accept, batch_size,
    ended::{END_SQL, End, RECORDED_SQL, Recorded, ends},
    ended_key, explain,
    order::{Group as Shared, Ids, Reservation, Terms, Units, events, groups, units},
    plan::{Listing, Offer, Stock, Usage, price, trimmed},
    present,
    rates::{self, Rates},
    text, turn,
};
use chase_sets_ordering_order_page_runner::{
    LOCK_CAPACITY_SQL, SEED_CAPACITY_SQL, Statement,
    postgres::{reconcile_capacity, run},
};
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    package_plan::Policy,
    postgres::{
        self, Handler, Projection,
        append::{self, Decided},
    },
    recovery::Reset,
    time::{self, Parsed},
};
use serde_json::{Map, Value, json};
use std::collections::{BTreeSet, HashMap, HashSet};
use tokio_postgres::{Row, types::FromSql};

/// `listAcceptedOfferBatchInputs`, each row under the fact's member names:
/// every batch of the id, whoever sells it.
const BATCH_SQL: &str = "SELECT jsonb_build_object(
       'offerId', offer_id,
       'acceptanceBatchSize', acceptance_batch_size,
       'buyerAccountId', buyer_account_id,
       'sellerAccountId', seller_account_id,
       'listingId', listing_id,
       'inventoryItemId', inventory_item_id,
       'inventoryItemVersion', inventory_item_version,
       'catalogItemId', catalog_catalog_item_id,
       'productId', product_id,
       'selectedOptions', selected_options,
       'priceAmount', price_amount::text,
       'marketplaceSalesFeePercentageBps', marketplace_sales_fee_percentage_bps,
       'marketplaceSalesFeeFixedAmount', marketplace_sales_fee_fixed_amount::text,
       'marketplaceSalesFeeCapAmount', marketplace_sales_fee_cap_amount::text,
       'marketplaceSalesFeeUnitAmount', marketplace_sales_fee_unit_amount::text,
       'sellerNetUnitAmount', seller_net_unit_amount::text,
       'shippingAllowancePercentageBps', shipping_allowance_percentage_bps,
       'shippingDestinationSnapshot', shipping_destination_snapshot,
       'termsScheduleId', terms_schedule_id,
       'termsAgreementId', terms_agreement_id,
       'termsResolvedAt', terms_resolved_at::text,
       'listingEvidenceSnapshot', listing_evidence_snapshot,
       'quantityRequested', quantity_requested,
       'recordedMs', floor(extract(epoch FROM updated_at) * 1000)::bigint
     )
     FROM ordering_offer_acceptance_inputs
     WHERE acceptance_batch_id = $1
       AND price_currency_code = 'USD'
       AND offer_stream_version > 0
     ORDER BY buyer_account_id ASC, offer_id ASC";

/// `hasAcceptedOfferSupplyInputs`. A later item event can advance its version
/// while the hold stream is blocked.
const SUPPLY_SQL: &str =
    "SELECT EXISTS (SELECT 1 FROM ordering_market_listing_inputs WHERE listing_id = $1)
        AND EXISTS (
          SELECT 1 FROM ordering_inventory_item_inputs
          WHERE item_id = $2 AND ($3::bigint IS NULL OR last_stream_version >= $3::bigint)
        )
        AND NOT EXISTS (
          SELECT 1 FROM ordering_inventory_pending_hold_claims WHERE item_id = $2
        ) AS ready";

/// `getOrderingSupplyCandidateByListingId` with `committedUnits`: the columns
/// an order reads. The listing is already sold, so its status, its quantity,
/// its seller's status and their Order Capacity do not matter. Its item's free
/// stock decides only which orders of a batch the offer may share.
const LISTING_SQL: &str = "SELECT jsonb_build_object(
       'sellerAccountId', listing.seller_account_id,
       'inventoryItemId', listing.inventory_item_id,
       'catalogItemId', listing.catalog_catalog_item_id,
       'productId', listing.product_id,
       'itemTitle', listing.item_title,
       'itemSubtitle', listing.item_subtitle,
       'selectedOptions', listing.selected_options,
       'productSummary', listing.product_summary,
       'productMeasureSnapshot', listing.product_measure_snapshot,
       'gradedCard', listing.graded_card,
       'shipFromAddress', listing.ship_from_address,
       'shippingAllowancePercentageBps', listing.shipping_allowance_percentage_bps,
       'maxUnitsPerOrder', listing.max_units_per_order,
       'maxUnitsPerDay', listing.max_units_per_day,
       'maxUnitsPerCustomerAccount', listing.max_units_per_customer_account,
       'unheldQuantity', GREATEST(
         item.total_quantity - COALESCE((
           SELECT SUM(hold.quantity)::integer
           FROM ordering_inventory_hold_inputs AS hold
           WHERE hold.item_id = item.item_id AND hold.status = 'active'
         ), 0),
         0
       )
     )
     FROM ordering_market_listing_inputs AS listing
     INNER JOIN ordering_inventory_item_inputs AS item
       ON item.item_id = listing.inventory_item_id
     WHERE listing.listing_id = $1
       AND listing.terms_resolved_at IS NOT NULL
       AND listing.price_currency_code = 'USD'
       AND listing.listing_stream_version > 0";

/// The refusal of a committed listing as the message of the fact's quarantine,
/// where the shared runner writes one text for every rejection.
const REFUSED_SQL: &str = "UPDATE event_projection_poison_events
     SET error_message = $3
     WHERE projection_key = $1 AND event_id = $2";

/// `loadPurchaseLimitUsage`, as the statements below that a checkout runs too.
pub const USAGE_SQL: &str = "WITH order_usage AS (
       SELECT
         COALESCE(SUM(line.quantity) FILTER (WHERE page.created_at >= $3::timestamptz), 0)::integer AS day_quantity,
         COALESCE(SUM(line.quantity), 0)::integer AS customer_account_quantity
       FROM ordering_order_pages AS page
       JOIN ordering_order_line_pages AS line ON line.order_id = page.order_id
       WHERE page.buyer_account_id = $1
         AND line.listing_id = $2
         AND page.status <> 'cancelled'
     ),
     active_claim_usage AS (
       SELECT
         COALESCE(SUM(claim.quantity) FILTER (WHERE claim.claimed_at >= $3::timestamptz), 0)::integer AS day_quantity,
         COALESCE(SUM(claim.quantity), 0)::integer AS customer_account_quantity
       FROM ordering_listing_purchase_limit_claims AS claim
       WHERE claim.buyer_account_id = $1
         AND claim.listing_id = $2
         AND claim.status = 'claimed'
         AND NOT (claim.source_type = $4 AND claim.source_reference_id = $5)
         AND NOT EXISTS (
           SELECT 1
           FROM ordering_order_pages AS page
           WHERE page.source_type = claim.source_type
             AND page.source_reference_id = claim.source_reference_id
             AND page.buyer_account_id = claim.buyer_account_id
             AND page.status <> 'cancelled'
         )
     )
     SELECT
       COALESCE(order_usage.day_quantity, 0) + COALESCE(active_claim_usage.day_quantity, 0) AS day_quantity,
       COALESCE(order_usage.customer_account_quantity, 0) + COALESCE(active_claim_usage.customer_account_quantity, 0) AS customer_account_quantity
     FROM order_usage, active_claim_usage";

/// `getActivePostagePolicy`
const POLICY_SQL: &str = "SELECT payload
     FROM ordering_postage_policy_pages
     WHERE status = 'active'
       AND effective_from <= clock_timestamp()
       AND (effective_until IS NULL OR effective_until > clock_timestamp())
     ORDER BY activated_at DESC NULLS LAST, updated_at DESC
     LIMIT 1";

/// `loadSellerOrderCapacityCap`
pub const CAP_SQL: &str = "SELECT max_open_orders
     FROM ordering_seller_order_capacity_inputs
     WHERE seller_account_id = $1";

/// `getCardVariants`
pub const CARD_VARIANTS_SQL: &str = "SELECT catalog_item_id, card_variant
     FROM ordering_catalog_card_variants
     WHERE catalog_item_id = ANY($1::text[])
       AND blueprint_id IN (
         'bpr_seed_pokemon_card_single',
         'bpr_seed_magic_card_print',
         'bpr_seed_one_piece_card_print',
         'bpr_seed_lorcana_card_print',
         'bpr_seed_yugioh_card_print'
       )
       AND card_variant IS NOT NULL";

/// The two statements of `moveOfferListingQuantitiesToOrders`: the units the
/// source's offers claimed when they were accepted end here, as rows that show
/// their batch has begun, and the orders claim them instead.
pub(crate) const END_UNITS_SQL: &str = "UPDATE ordering_listing_quantity_claims AS claim
       SET expires_at = now() - interval '1 minute'
       FROM unnest($1::text[], $2::text[], $3::text[]) AS ordered(source_id, seller_account_id, listing_id)
       WHERE claim.source_id = ordered.source_id
         AND claim.seller_account_id = ordered.seller_account_id
         AND claim.listing_id = ordered.listing_id
         AND claim.expires_at > now()";
pub(crate) const STORE_UNITS_SQL: &str = "INSERT INTO ordering_listing_quantity_claims
       (attempt_id, claim_id, listing_id, source_id, seller_account_id, units, expires_at)
     SELECT claim.attempt_id, claim.claim_id, claim.listing_id, claim.source_id, claim.seller_account_id, claim.units,
            now() + make_interval(mins => $2)
     FROM jsonb_to_recordset($1::jsonb) AS claim(
       attempt_id text, claim_id text, listing_id text, source_id text, seller_account_id text, units integer
     )
     ON CONFLICT (attempt_id, claim_id, listing_id) DO UPDATE
     SET units = EXCLUDED.units,
         expires_at = EXCLUDED.expires_at";

pub const CLAIM_SQL: &str = "INSERT INTO ordering_seller_open_order_claims (order_id, seller_account_id, status, claimed_at)
     VALUES ($1, $2, 'claimed', now())
     ON CONFLICT (order_id) DO NOTHING";

/// The places Marketplace reserved for the source's orders before it accepted
/// the offers (`offer-order-admission.ts`), which the orders now take. The
/// incumbent names the plan's sources, which are one.
pub(crate) const USE_ADMISSIONS_SQL: &str = "UPDATE ordering_offer_order_admissions
     SET status = 'used'
     WHERE seller_account_id = $1
       AND source_id = $2
       AND status = 'reserved'";

pub async fn run_once(
    group: Group,
    endpoints: Endpoints<'_>,
    owner: &str,
) -> Result<Receipt, Error> {
    match group {
        Group::Acceptance => postgres::run_once(OfferAcceptance, endpoints, owner).await,
        Group::Ended => postgres::run_once(EndedBatches, endpoints, owner).await,
    }
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(
    group: Group,
    endpoints: Endpoints<'_>,
    owner: &str,
) -> Result<Option<Applied>, Error> {
    match group {
        Group::Acceptance => postgres::run_fenced(OfferAcceptance, endpoints, owner).await,
        Group::Ended => postgres::run_fenced(EndedBatches, endpoints, owner).await,
    }
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    group: Group,
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    match group {
        Group::Acceptance => {
            postgres::recover_fenced(OfferAcceptance, endpoints, owner, request).await
        }
        Group::Ended => postgres::recover_fenced(EndedBatches, endpoints, owner, request).await,
    }
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    group: Group,
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    match group {
        Group::Acceptance => {
            postgres::retry_fenced(OfferAcceptance, endpoints, owner, stream).await
        }
        Group::Ended => postgres::retry_fenced(EndedBatches, endpoints, owner, stream).await,
    }
}

fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison => Error::Handler,
        Stop::Data | Stop::Shape => Error::State,
    }
}

/// The fact a handler applies, as its group records a refusal of it.
#[derive(Clone, Copy)]
struct Cause<'a> {
    checkpoint: &'static str,
    event: &'a str,
}

/// Public so the host's registry reads that this group is a reaction.
pub struct OfferAcceptance;
impl Projection for OfferAcceptance {
    const REPLAY: Replay = REPLAY;
    // context.json: replay-only. A replay finds each offer's row at its own
    // version, so it writes nothing and orders nothing again.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const REACTION: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some((upsert, next)) = accept(row).map_err(stopped)? else {
            return Ok(());
        };
        if run(handler, &upsert).await?.is_empty() {
            return Ok(());
        }
        let cause = Cause {
            checkpoint: CHECKPOINT,
            event: &row.id,
        };
        let alone = match next {
            Next::Kept => return Ok(()),
            Next::Offer(alone) => alone,
            Next::Batch { batch, alone } => {
                lock(handler, &batch.id).await?;
                let rows = inputs(handler, &batch).await?;
                let key = ended_key(&batch.seller, &batch.id);
                let ended = first(&run(handler, &statement(ENDED_SQL, &[&key])).await?)?;
                match turn(rows.len(), ended, batch.size) {
                    Turn::Wait => return Ok(()),
                    Turn::Order => return order(handler, cause, batch.id, rows).await,
                    Turn::Alone => alone.map_err(stopped)?,
                }
            }
        };
        if !ordered(handler, std::slice::from_ref(&alone.id))
            .await?
            .is_empty()
        {
            return Ok(());
        }
        if !ready(handler, &alone.supply).await? {
            return Err(missing(
                handler,
                cause,
                &alone.supply.listing,
                alone.recorded_ms,
            )?);
        }
        let data = row.payload.as_object().ok_or(Error::State)?;
        let offer = Offer::read(data).map_err(stopped)?;
        create(handler, cause, alone.id, &[offer]).await
    }
}

/// Public so the host's registry reads that this group is a reaction.
pub struct EndedBatches;
impl Projection for EndedBatches {
    const REPLAY: Replay = ENDED_REPLAY;
    // context.json: replay-only. A replay finds each sale's batches ended
    // already, so it writes nothing and orders nothing again.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const REACTION: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let cause = Cause {
            checkpoint: ENDED_CHECKPOINT,
            event: &row.id,
        };
        for end in ends(row).map_err(stopped)? {
            finish(handler, cause, &end.map_err(stopped)?, &row.recorded_at).await?;
        }
        Ok(())
    }
}

/// Ends the seller's batches of one id, and orders each that holds enough
/// offers and was not whole.
async fn finish(
    handler: &mut Handler<'_>,
    cause: Cause<'_>,
    end: &End,
    ended_at: &str,
) -> Result<(), Error> {
    lock(handler, &end.batch).await?;
    let rows = run(
        handler,
        &statement(RECORDED_SQL, &[&end.batch, &end.seller]),
    )
    .await?;
    let recorded = rows.iter().map(recorded).collect::<Result<Vec<_>, _>>();
    let Some(ending) = end.ending(&recorded.map_err(|_| Error::State)?) else {
        return Ok(());
    };
    let count = ending.count.to_string();
    let key = ended_key(&end.seller, &end.batch);
    let mark = statement(END_SQL, &[&key, &count, ended_at]);
    if run(handler, &mark).await?.is_empty() {
        return Ok(());
    }
    for size in ending.complete {
        let batch = OfferBatch {
            id: end.batch.clone(),
            seller: end.seller.clone(),
            size: f64::from(size),
        };
        let rows = inputs(handler, &batch).await?;
        order(handler, cause, batch.id, rows).await?;
    }
    Ok(())
}

fn recorded(row: &Row) -> Result<Recorded, tokio_postgres::Error> {
    Ok(Recorded {
        offer: row.try_get(0)?,
        size: row.try_get(1)?,
        orderable: row.try_get::<_, Option<bool>>(2)?.unwrap_or(false),
    })
}

fn statement(sql: &'static str, values: &[&str]) -> Statement {
    let values = values.iter().map(|value| Some((*value).to_owned()));
    Statement {
        sql,
        values: values.collect(),
    }
}

/// The first row's only column, `None` for no row or NULL.
fn first<T: for<'a> FromSql<'a>>(rows: &[Row]) -> Result<Option<T>, Error> {
    rows.first()
        .map_or(Ok(None), |row| row.try_get(0).map_err(|_| Error::State))
}

/// The objects a statement built, one per row.
fn objects(rows: &[Row]) -> Result<Vec<Map<String, Value>>, Error> {
    rows.iter()
        .map(|row| match row.try_get(0) {
            Ok(Value::Object(object)) => Ok(object),
            _ => Err(Error::State),
        })
        .collect()
}

/// The offers among these that the order pages already show an order for.
async fn ordered(handler: &mut Handler<'_>, offers: &[String]) -> Result<HashSet<String>, Error> {
    let rows = run(handler, &statement(ORDERED_SQL, &[&text_array(offers)])).await?;
    rows.iter()
        .map(|row| row.try_get(0).map_err(|_| Error::State))
        .collect()
}

async fn ready(handler: &mut Handler<'_>, supply: &Supply) -> Result<bool, Error> {
    let mut read = statement(SUPPLY_SQL, &[&supply.listing, &supply.item]);
    read.values
        .push(supply.version.map(|version| version.to_string()));
    first(&run(handler, &read).await?)?.ok_or(Error::State)
}

/// The incumbent's throw for a committed listing: the fact is
/// quarantined with the incumbent's message.
fn refused(handler: &mut Handler<'_>, cause: Cause<'_>, listing: &str, reason: &str) -> Error {
    let message = format!("Committed Listing {listing} {reason}.");
    handler.on_rejection(
        REFUSED_SQL,
        vec![cause.checkpoint.to_owned(), cause.event.to_owned(), message],
    );
    Error::Handler
}

/// What missing supply inputs are to an offer recorded then: still on their
/// way, so the group tries the fact again, or a failure.
fn missing(
    handler: &mut Handler<'_>,
    cause: Cause<'_>,
    listing: &str,
    recorded_ms: i64,
) -> Result<Error, Error> {
    Ok(if overdue(recorded_ms)? {
        refused(handler, cause, listing, NOT_AVAILABLE)
    } else {
        Error::Source
    })
}

fn overdue(recorded_ms: i64) -> Result<bool, Error> {
    match time::parse(&append::now()?) {
        Parsed::Ms(now) => Ok(now - recorded_ms > INPUT_WAIT_MS),
        _ => Err(Error::State),
    }
}

/// `explainUnavailableCommittedListing`, once the lookup did not find it.
async fn unavailable(
    handler: &mut Handler<'_>,
    cause: Cause<'_>,
    listing: &str,
) -> Result<Error, Error> {
    let rows = run(handler, &statement(EXPLAIN_SQL, &[listing])).await?;
    let reason = match rows.first() {
        None => NOT_AVAILABLE,
        Some(row) => {
            let is = |name: &str| row.try_get::<_, bool>(name).map_err(|_| Error::State);
            explain(is("has_item")?, is("has_terms")?, is("in_usd")?)
        }
    };
    Ok(refused(handler, cause, listing, reason))
}

/// Holds every batch of the id until the transaction ends. Under READ COMMITTED
/// each later statement sees what the holder before this pass committed, an
/// ended batch's row among it.
async fn lock(handler: &mut Handler<'_>, id: &str) -> Result<(), Error> {
    let key = format!("{BATCH_LOCK_KEY}{id}");
    let locked = run(handler, &statement(BATCH_LOCK_SQL, &[&key])).await;
    locked.map(drop)
}

/// `listOffersInBatch`: the batch's recorded offers that can be ordered. The
/// incumbent reads every offer of the id before it leaves out other batches.
async fn inputs(
    handler: &mut Handler<'_>,
    batch: &OfferBatch,
) -> Result<Vec<Map<String, Value>>, Error> {
    let mut rows = objects(&run(handler, &statement(BATCH_SQL, &[&batch.id])).await?)?;
    for row in &rows {
        trimmed(row.get("selectedOptions").unwrap_or(&Value::Null)).map_err(stopped)?;
    }
    rows.retain(|row| {
        let size = row.get("acceptanceBatchSize").and_then(Value::as_f64);
        let seller = row.get("sellerAccountId").and_then(Value::as_str);
        seller == Some(&batch.seller) && batch_size(size) == batch.size
    });
    Ok(rows)
}

/// `orderAcceptedOfferBatch`: the batch's offers the order pages do not show an
/// order for, ordered together once each has its inputs.
async fn order(
    handler: &mut Handler<'_>,
    cause: Cause<'_>,
    id: String,
    mut rows: Vec<Map<String, Value>>,
) -> Result<(), Error> {
    let offers = rows.iter().map(|row| text(row, "offerId"));
    let offers = offers.collect::<Result<Vec<_>, _>>().map_err(stopped)?;
    let shown = ordered(handler, &offers).await?;
    rows.retain(|row| {
        let offer = row.get("offerId").and_then(Value::as_str);
        offer.is_some_and(|offer| !shown.contains(offer))
    });
    if rows.is_empty() {
        return Ok(());
    }
    // One offer whose inputs will not come fails the batch at once. One whose
    // inputs may still come makes it wait, after every other was checked.
    let mut waiting = None;
    for row in &rows {
        let number = |name: &str| present(row.get(name)).and_then(Value::as_i64);
        let supply = Supply {
            listing: text(row, "listingId").map_err(stopped)?,
            item: text(row, "inventoryItemId").map_err(stopped)?,
            version: number("inventoryItemVersion"),
        };
        if !ready(handler, &supply).await? {
            let recorded_ms = number("recordedMs").ok_or(Error::State)?;
            match missing(handler, cause, &supply.listing, recorded_ms)? {
                Error::Source => waiting = Some(Error::Source),
                failed => return Err(failed),
            }
        }
    }
    if let Some(waiting) = waiting {
        return Err(waiting);
    }
    let offers = rows.iter().map(Offer::read).collect::<Result<Vec<_>, _>>();
    create(handler, cause, id, &offers.map_err(stopped)?).await
}

/// Every offer is planned before anything is claimed, then each buyer's orders
/// are claimed and created together.
async fn create(
    handler: &mut Handler<'_>,
    cause: Cause<'_>,
    source: String,
    offers: &[Offer],
) -> Result<(), Error> {
    let now = append::now()?;
    let rates = run(handler, &statement(rates::ACTIVE_SQL, &[rates::POLICY_KEY])).await?;
    let policy = run(handler, &statement(POLICY_SQL, &[])).await?;
    let policy = first::<Value>(&policy)?.filter(|policy| !policy.is_null());
    let terms = Terms {
        policy: Policy::stored(policy.as_ref()).map_err(|stop| stopped(stop.into()))?,
        rates: Rates::stored(first(&rates)?).map_err(stopped)?,
        source_type: SOURCE_TYPE,
        source,
        option: "standard",
        authenticity: None,
        now,
        card_variants: card_variants(handler, offers).await?,
    };
    let mut priced = Vec::with_capacity(offers.len());
    let mut stock = Stock::default();
    for offer in offers {
        let rows = objects(&run(handler, &statement(LISTING_SQL, &[&offer.listing])).await?)?;
        let listing = rows.first().map(Listing::read).transpose();
        let Some(listing) = listing.map_err(stopped)? else {
            return Err(unavailable(handler, cause, &offer.listing).await?);
        };
        let usage = if listing.limited() {
            usage(handler, offer, &terms).await?
        } else {
            Usage::default()
        };
        if listing.short(offer, usage) {
            return Err(refused(handler, cause, &offer.listing, NOT_ENOUGH));
        }
        let in_stock = stock.take(offer, &listing);
        priced.push(price(offer, &listing, usage, in_stock).map_err(stopped)?);
    }
    let context = handler.source_context().await?;
    for group in groups(priced) {
        let mut minted = Vec::with_capacity(group.drafts.len());
        for draft in &group.drafts {
            let order = handler.mint("ord").await?;
            let (mut lines, mut reservations) = (Vec::new(), Vec::new());
            for line in &draft.lines {
                lines.push(handler.mint("oli").await?);
                reservations.push(Reservation {
                    id: handler.mint("rsv").await?,
                    item: line.item.clone(),
                    quantity: line.quantity,
                    hold: None,
                });
            }
            minted.push(Ids {
                order,
                lines,
                reservations,
            });
        }
        take_units(handler, &group, &minted, &terms.source).await?;
        claim(handler, &group, &minted, &terms.source).await?;
        for (draft, ids) in group.drafts.iter().zip(&minted) {
            let [created, amounts] = events(&group, draft, ids, &terms).map_err(stopped)?;
            let events = [(CREATED, created), (AMOUNTS, amounts)]
                .map(|(kind, payload)| Decided { kind, payload });
            let stream = format!("ordering.order-{}", ids.order);
            handler.append(&context, &stream, 0, &events).await?;
        }
    }
    Ok(())
}

fn text_array(values: &[String]) -> String {
    let values = values
        .iter()
        .map(|value| format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\"")));
    format!("{{{}}}", values.collect::<Vec<_>>().join(","))
}

async fn card_variants(
    handler: &mut Handler<'_>,
    offers: &[Offer],
) -> Result<HashMap<String, String>, Error> {
    let catalog_items: Vec<String> = offers
        .iter()
        .map(|offer| offer.catalog.clone())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    if catalog_items.is_empty() {
        return Ok(HashMap::new());
    }
    let statement = Statement {
        sql: CARD_VARIANTS_SQL,
        values: vec![Some(text_array(&catalog_items))],
    };
    run(handler, &statement)
        .await?
        .into_iter()
        .map(|row| {
            Ok((
                row.try_get(0).map_err(|_| Error::State)?,
                row.try_get(1).map_err(|_| Error::State)?,
            ))
        })
        .collect()
}

async fn usage(handler: &mut Handler<'_>, offer: &Offer, terms: &Terms) -> Result<Usage, Error> {
    // `marketplaceDayStart`: midnight UTC.
    let day = format!("{}T00:00:00.000Z", terms.now.get(..10).ok_or(Error::State)?);
    let read = statement(
        USAGE_SQL,
        &[
            &offer.buyer,
            &offer.listing,
            &day,
            SOURCE_TYPE,
            &terms.source,
        ],
    );
    let rows = run(handler, &read).await?;
    let row = rows.first().ok_or(Error::State)?;
    let count = |at| row.try_get::<_, i32>(at).map(i64::from);
    Ok(Usage {
        day: count(0).map_err(|_| Error::State)?,
        customer: count(1).map_err(|_| Error::State)?,
    })
}

/// `moveOfferListingQuantitiesToOrders`: an accepted offer is a binding sale, so
/// nothing is checked and no listing is locked.
async fn take_units(
    handler: &mut Handler<'_>,
    group: &Shared,
    minted: &[Ids],
    source: &str,
) -> Result<(), Error> {
    let units = units(group, minted).map_err(stopped)?;
    let column = |of: fn(&Units) -> &String| {
        let values = units.iter().map(|units| of(units).clone());
        text_array(&values.collect::<Vec<_>>())
    };
    let sources = text_array(&vec![source.to_owned(); units.len()]);
    let sellers = column(|units| &units.seller);
    let listings = column(|units| &units.listing);
    let end = statement(END_UNITS_SQL, &[&sources, &sellers, &listings]);
    run(handler, &end).await?;
    let rows: Value = units
        .iter()
        .map(|units| {
            json!({
                "attempt_id": units.order,
                "claim_id": units.order,
                "listing_id": units.listing,
                "source_id": source,
                "seller_account_id": units.seller,
                "units": units.count,
            })
        })
        .collect();
    let minutes = UNITS_CLAIM_MINUTES.to_string();
    let store = statement(STORE_UNITS_SQL, &[&rows.to_string(), &minutes]);
    run(handler, &store).await?;
    Ok(())
}

/// `claimSellerOrderCapacity` for accepted offers (`mayExceedCap`): every
/// seller's orders in the group are claimed, over the seller's cap too. The
/// lock keeps a cart that counts the claims behind them, and the source's
/// reserved places become these orders' own. A seller with no cap is recorded
/// without a lock or a signal, and their places are used too: they may have
/// cleared the cap since, and a cap set again counts both.
async fn claim(
    handler: &mut Handler<'_>,
    group: &Shared,
    minted: &[Ids],
    source: &str,
) -> Result<(), Error> {
    let mut sellers: Vec<(&str, Vec<&str>)> = Vec::new();
    for (draft, ids) in group.drafts.iter().zip(minted) {
        match sellers
            .iter_mut()
            .find(|(seller, _)| *seller == draft.seller)
        {
            Some((_, orders)) => orders.push(&ids.order),
            None => sellers.push((&draft.seller, vec![&ids.order])),
        }
    }
    for (seller, orders) in sellers {
        let cap: Option<i32> = first(&run(handler, &statement(CAP_SQL, &[seller])).await?)?;
        if cap.is_some() {
            run(handler, &statement(SEED_CAPACITY_SQL, &[seller])).await?;
            run(handler, &statement(LOCK_CAPACITY_SQL, &[seller])).await?;
        }
        for order in orders {
            run(handler, &statement(CLAIM_SQL, &[order, seller])).await?;
        }
        run(handler, &statement(USE_ADMISSIONS_SQL, &[seller, source])).await?;
        if cap.is_some() {
            reconcile_capacity(handler, seller).await?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        for stall in [Stop::Data, Stop::Shape] {
            assert!(matches!(stopped(stall), Error::State));
        }
        const { assert!(OfferAcceptance::REACTION && EndedBatches::REACTION) }
    }

    #[test]
    fn missing_inputs_wait_a_quarter_of_an_hour() {
        let Parsed::Ms(now) = time::parse(&append::now().unwrap()) else {
            panic!("the clock renders a time");
        };
        let slack = 60_000;
        for (recorded, late) in [
            (now, false),
            (now - INPUT_WAIT_MS + slack, false),
            (now - INPUT_WAIT_MS - slack, true),
        ] {
            assert_eq!(overdue(recorded).unwrap(), late);
        }
    }
}
