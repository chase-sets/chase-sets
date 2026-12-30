//! `pricing.demand-curve-closer`: builds each product's demand curve again when
//! its evidence, a policy or the model changed, and ends one whose evidence no
//! longer supports it.
use super::curve::{Ask, Curve, Dials, OBSERVED, Policy, Sale, Source, Supply, TRUNCATED};
use super::curve::{calculate, known};
use super::estimate::{self, DAY_MS, HOUR_MS};
use super::estimates_closer::{execute, get, millis, rows};
use crate::js::{number_to_string, to_number};
use chase_sets_projection_runner::{
    postgres::{
        Endpoint, Error, Handler,
        append::now,
        job::{Job, JobPass, Schedule, Write, run_job_fenced},
        policy::Document,
    },
    time::{Parsed, iso, parse},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};
use std::num::NonZeroU32;
use std::sync::Arc;
use std::time::Duration;
use tokio_postgres::Row;
use tokio_postgres::types::{ToSql, Type};

pub(crate) const CURVE_POLICY: &str = "pricing.demand-curve";
pub(crate) const HYGIENE_POLICY: &str = "pricing.market-stat-hygiene";
pub(crate) const OBSERVATION_POLICY: &str = "pricing.provider-observation";
pub(crate) const STREAM: &str = "pricing.demand-curve-";
pub(crate) const BUILT: &str = "pricing.liquidity-estimated";
pub(crate) const MODEL: &str = "pooled-supply-v2";
pub(crate) const PROVIDER: &str = "tcgplayer";
/// How many tuples one pass considers, beside the rest of its last product's.
pub(crate) const LIMIT: i64 = 500;

pub(crate) const CURSOR: &str = "SELECT after_priority,after_catalog_item_id,after_product_id,generation FROM pricing_demand_curve_closer_cursors WHERE closer_name='demand-curve'";
pub(crate) const START: &str = "INSERT INTO pricing_demand_curve_closer_cursors
      (closer_name,after_priority,after_catalog_item_id,after_product_id,generation,updated_at)
      VALUES ('demand-curve',$1,$2,$3,1,$4::text::timestamptz) ON CONFLICT DO NOTHING";
pub(crate) const MOVE: &str = "UPDATE pricing_demand_curve_closer_cursors AS cursor
    SET after_priority=$2,after_catalog_item_id=$3,after_product_id=$4,generation=cursor.generation+1,updated_at=$5::text::timestamptz
    WHERE cursor.closer_name='demand-curve' AND cursor.generation=$1
      AND cursor.after_priority=$6 AND cursor.after_catalog_item_id=$7 AND cursor.after_product_id=$8";
pub(crate) const CANDIDATES: &str = "WITH bindings AS (
        SELECT bucket.catalog_item_id, bucket.provider_condition, bucket.provider_variant, bucket.provider_language,
               MIN(bucket.catalog_product_key) AS product_id,
               COUNT(DISTINCT bucket.catalog_product_key) AS bound_keys,
               BOOL_OR(bucket.catalog_product_key IS NULL) AS has_unbound
        FROM pricing_external_weekly_sale_buckets AS bucket
        WHERE bucket.last_observed_at <= $2::text::timestamptz AND bucket.week_start >= $1::text::date
        GROUP BY bucket.catalog_item_id,bucket.provider_condition,bucket.provider_variant,bucket.provider_language
      ), identities AS (
        SELECT binding.catalog_item_id,binding.product_id,binding.provider_condition,binding.provider_variant,binding.provider_language
        FROM bindings AS binding WHERE binding.bound_keys = 1 AND NOT binding.has_unbound
        UNION
        SELECT curve.catalog_item_id,curve.product_id,curve.provider_condition,curve.provider_variant,curve.provider_language
        FROM pricing_demand_curve_versions AS curve WHERE curve.superseded_at IS NULL
      ), candidates AS (
        SELECT identity.catalog_item_id,identity.product_id,identity.provider_condition,identity.provider_variant,identity.provider_language,
          CASE WHEN EXISTS (SELECT 1 FROM pricing_market_listing_inputs AS listing
                            WHERE listing.catalog_catalog_item_id=identity.catalog_item_id AND listing.product_id=identity.product_id
                              AND listing.status = 'active')
                    OR EXISTS (SELECT 1 FROM pricing_inventory_item_inputs AS item
                               WHERE item.catalog_catalog_item_id=identity.catalog_item_id AND item.product_id=identity.product_id
                                 AND (item.total_quantity > 0 OR EXISTS (
                                   SELECT 1 FROM pricing_inventory_hold_inputs AS hold
                                   WHERE hold.item_id=item.item_id AND hold.status='active' AND hold.quantity > 0)))
               THEN 0 ELSE 1 END AS priority
        FROM identities AS identity
      )
      SELECT page.catalog_item_id,page.product_id,page.provider_condition,page.provider_variant,
             page.provider_language,page.priority
      FROM (
        SELECT candidate.* FROM candidates AS candidate
        WHERE ($3::integer IS NULL OR (candidate.priority,candidate.catalog_item_id,candidate.product_id)
          > ($3::integer,$4::text,$5::text))
        ORDER BY candidate.priority,candidate.catalog_item_id,candidate.product_id
        FETCH FIRST ($6::bigint) ROWS WITH TIES
      ) AS page
      ORDER BY page.priority,page.catalog_item_id,page.product_id,
               page.provider_condition,page.provider_variant,page.provider_language";
pub(crate) const WEEKLY: &str = "SELECT external_key, week_start::text, catalog_product_key, provider_condition, provider_variant,
            provider_language, transaction_count, quantity_sold, low_sale_amount::text, high_sale_amount::text,
            low_delivered_amount::text, high_delivered_amount::text, provider_market_amount::text,
            last_capture_id, last_observed_at::text
     FROM pricing_external_weekly_sale_buckets
     WHERE provider_key = $1 AND catalog_item_id = $2 AND week_start >= $3::text::date AND last_observed_at <= $4::text::timestamptz
     ORDER BY external_key, week_start";
/// Beside the incumbent's columns, the one its `ownSellerExclusion` reads. With a time as `$4`, the
/// newest since then with good listings.
pub(crate) const CAPTURE: &str = "SELECT capture_id, external_key, capture_started_at::text, capture_completed_at::text,
            signal_pass_started_at::text, signal_policy_revision_id, products_per_pass,
            observation_policy_revision_id, stat_hygiene_policy_revision_id, captures_per_pass,
            currency, outcome_kind, reason_code, sales_status, sales_coverage,
            listings_status, listings_coverage, history_status, history_coverage,
            own_seller_exclusion_applied
     FROM pricing_external_market_captures
     WHERE provider_key = $1 AND catalog_item_id = $2 AND capture_started_at <= $3::text::timestamptz
       AND ($4::text::timestamptz IS NULL
         OR (capture_started_at >= $4::text::timestamptz AND listings_status = 'observed'
             AND listings_coverage NOT IN ('inconsistent','unknown')))
     ORDER BY capture_started_at DESC, capture_id DESC
     LIMIT 1";
pub(crate) const PROVIDER_SALES: &str = "SELECT s.sale_fingerprint, s.observed_occurrence_count, s.provider_condition, s.provider_variant,
            s.provider_language, s.listing_type, s.sold_at::text, s.quantity, s.unit_price::text,
            s.order_shipping::text, c.currency, c.sales_coverage
     FROM pricing_external_sale_observations s
     JOIN pricing_external_market_captures c ON c.capture_id = s.capture_id
     WHERE c.provider_key = $1 AND c.catalog_item_id = $2
       AND s.sold_at >= $3::text::timestamptz AND s.sold_at < $4::text::timestamptz
       AND c.sales_coverage NOT IN ('inconsistent','unknown')
     ORDER BY s.sold_at, s.sale_fingerprint, c.capture_started_at, s.capture_id";
pub(crate) const TRADES: &str = "SELECT chosen.unit_price_amount,chosen.currency_code,chosen.sold_at,chosen.verified,chosen.buyer_account_id
           FROM (
             SELECT DISTINCT ON (trade.buyer_account_id,trade.seller_account_id)
                    trade.unit_price_amount::text,trade.currency_code,trade.sold_at,trade.verified,trade.buyer_account_id,
                    trade.order_id,trade.line_id
             FROM pricing_market_trades AS trade
             WHERE trade.catalog_catalog_item_id=$1 AND trade.product_id=$2 AND trade.excluded=false
               AND trade.sold_at >= $3::text::timestamptz AND trade.sold_at <= $4::text::timestamptz AND trade.currency_code IS NOT NULL
             ORDER BY trade.buyer_account_id,trade.seller_account_id,trade.sold_at DESC,trade.order_id DESC,trade.line_id DESC
           ) AS chosen
           ORDER BY sold_at DESC, order_id DESC, line_id DESC LIMIT $5";
/// The incumbent reads every day's snapshots and keeps the latest capture's.
pub(crate) const SNAPSHOTS: &str = "WITH ranked_observed_captures AS (
       SELECT capture_id,
              (capture_started_at AT TIME ZONE 'UTC')::date AS observed_on,
              ROW_NUMBER() OVER (
                PARTITION BY (capture_started_at AT TIME ZONE 'UTC')::date
                ORDER BY capture_started_at DESC, capture_id DESC
              ) AS capture_rank
       FROM pricing_external_market_captures
       WHERE provider_key = $1
         AND catalog_item_id = $2
         AND listings_status = 'observed'
         AND listings_coverage NOT IN ('inconsistent','unknown')
         AND (capture_started_at AT TIME ZONE 'UTC')::date >= $3::text::date
     )
     SELECT s.observed_on::text, s.provider_variant, s.provider_language, s.provider_condition,
            s.distinct_seller_count, s.cheapest_delivered_amount::text, s.second_cheapest_delivered_amount::text,
            s.last_capture_id, s.last_observed_at::text, c.listings_coverage
     FROM pricing_external_listing_snapshots s
     JOIN pricing_external_market_captures c ON c.capture_id = s.last_capture_id
     JOIN ranked_observed_captures latest
       ON latest.capture_id = s.last_capture_id
      AND latest.observed_on = s.observed_on
      AND latest.capture_rank = 1
     WHERE s.last_capture_id = $4
     ORDER BY s.observed_on, s.provider_variant, s.provider_language, s.provider_condition";
pub(crate) const ASKS: &str = "SELECT d.provider_condition, d.delivered_amount::text, d.anonymous_capture_seller_ordinal, d.coverage
     FROM pricing_external_listing_ask_depth d
     WHERE d.capture_id = $1
     ORDER BY d.provider_condition, d.delivered_amount, d.anonymous_capture_seller_ordinal";
/// The incumbent reads the served version first and fences this update by it.
pub(crate) const SUPERSEDE: &str = "UPDATE pricing_demand_curve_versions AS curve SET superseded_at = $3::text::timestamptz
    WHERE curve.catalog_item_id = $1 AND curve.product_id = $2 AND curve.superseded_at IS NULL
      AND curve.version = (
        SELECT newest.version FROM pricing_demand_curve_versions AS newest
        WHERE newest.catalog_item_id=$1 AND newest.product_id=$2 AND newest.superseded_at IS NULL
          AND newest.provider_condition=$4 AND newest.provider_variant=$5 AND newest.provider_language=$6
        ORDER BY newest.version DESC LIMIT 1)";
pub(crate) const NEWEST_FACT: &str = "SELECT stream_version, payload FROM event_store_events
     WHERE stream_id = $1 ORDER BY stream_version DESC LIMIT 1";
pub(crate) const NEWEST: &str =
    "SELECT curve.version, curve.fingerprint, curve.superseded_at IS NOT NULL
       FROM pricing_demand_curve_versions AS curve
       WHERE curve.catalog_item_id = $1 AND curve.product_id = $2
       ORDER BY curve.version DESC LIMIT 1";
pub(crate) const REFRESH: &str = "UPDATE pricing_demand_curve_versions AS curve SET fresh_until = GREATEST(curve.fresh_until, $3::text::timestamptz)
         WHERE curve.catalog_item_id = $1 AND curve.product_id = $2 AND curve.superseded_at IS NULL
           AND curve.version = $4 AND curve.fingerprint = $5";
pub(crate) const REPLACE: &str = "UPDATE pricing_demand_curve_versions AS curve SET superseded_at = $4::text::timestamptz
         WHERE curve.catalog_item_id = $1 AND curve.product_id = $2 AND curve.version = $3 AND curve.superseded_at IS NULL";
pub(crate) const VERSION: &str = "INSERT INTO pricing_demand_curve_versions
      (catalog_item_id,product_id,version,provider_condition,provider_variant,provider_language,fingerprint,model_version,
       policy_revision_id,ladder_method,anchor_condition,exposure_start_reason,sales_coverage,supply_status,
       own_seller_exclusion_applied,built_at,currency_code,fresh_until)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::text::timestamptz,$17,$18::text::timestamptz)";
pub(crate) const POINTS: &str = "INSERT INTO pricing_demand_curve_points
      (catalog_item_id,product_id,version,percentile,price_amount,buyer_arrival_interval_days,competing_seller_count,
       store_win_share,median_sell_days,qualifying_sale_count,history_capped,hopeless,supply_status)
      SELECT $1,$2,$3,point.percentile,point.price_amount,point.buyer_arrival_interval_days,
             point.competing_seller_count,point.store_win_share,point.median_sell_days,
             point.qualifying_sale_count,point.history_capped,point.hopeless,point.supply_status
      FROM jsonb_to_recordset($4::jsonb) AS point(
        percentile integer,price_amount numeric(12,2),buyer_arrival_interval_days numeric(20,8),
        competing_seller_count integer,store_win_share numeric(12,10),median_sell_days numeric(20,8),
        qualifying_sale_count integer,history_capped boolean,hopeless boolean,supply_status text)";

/// One leased pass of the closer.
pub async fn run_demand_curves(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<JobPass, Error> {
    run_job_fenced(&DemandCurves, interval_ms, target, control, owner).await
}

/// The one time, the policies and the stored cursor a pass runs with.
struct Pass {
    at: i64,
    now: String,
    since: String,
    /// Just after `now`: a provider's sales are read up to here.
    until: String,
    fresh_until: String,
    dials: Dials,
    /// The curve policy's revision, as a version records it.
    revision: String,
    /// The members of a fingerprint that every product of the pass shares.
    fingerprint: String,
    cursor: Option<Cursor>,
}

struct Cursor {
    priority: i32,
    catalog_item: String,
    product: String,
    generation: i64,
}

/// A provider's tuple of one product, and the pass it belongs to.
pub struct Candidate {
    catalog_item: String,
    product: String,
    condition: String,
    variant: String,
    language: String,
    then: Then,
    /// Where the cursor goes when the pass ends with this tuple.
    settled: Place,
    pass: Arc<Pass>,
}

/// A product in the order of the candidates: its priority, catalog item and id.
pub(crate) type Place = (i32, String, String);

/// Where the next pass starts once an item is done.
enum Then {
    /// Another item follows.
    Continue,
    /// The page was full: after this product.
    Resume,
    /// The page reached the end: from the beginning.
    Restart,
}

/// Public so the host's registry reads its schedule.
pub struct DemandCurves;
impl Job for DemandCurves {
    const SCHEDULE: Schedule = Schedule {
        name: "pricing.demand-curve-closer",
        target: "pricing",
        statement_seconds: NonZeroU32::new(15).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
    type Item = Candidate;

    async fn due(&self, handler: &mut Handler<'_>) -> Result<Vec<Candidate>, Error> {
        let pass = Arc::new(pass(handler).await?);
        let after = pass.cursor.as_ref();
        let page = rows(
            handler,
            CANDIDATES,
            &[
                &pass.since,
                &pass.now,
                &after.map(|cursor| cursor.priority),
                &after.map(|cursor| cursor.catalog_item.as_str()),
                &after.map(|cursor| cursor.product.as_str()),
                &LIMIT,
            ],
        )
        .await?;
        if page.is_empty() {
            keep(handler, &pass, (0, "", "")).await?;
        }
        let full = page.len() as i64 >= LIMIT;
        let places = page
            .iter()
            .map(|row| Ok((get(row, 5)?, get(row, 0)?, get(row, 1)?)))
            .collect::<Result<Vec<Place>, Error>>()?;
        page.iter()
            .zip(settled(&places))
            .enumerate()
            .map(|(index, (row, settled))| {
                Ok(Candidate {
                    catalog_item: get(row, 0)?,
                    product: get(row, 1)?,
                    condition: get(row, 2)?,
                    variant: get(row, 3)?,
                    language: get(row, 4)?,
                    settled,
                    then: match (index + 1 == page.len(), full) {
                        (false, _) => Then::Continue,
                        (true, true) => Then::Resume,
                        (true, false) => Then::Restart,
                    },
                    pass: pass.clone(),
                })
            })
            .collect()
    }

    /// Whether a curve was built or ended.
    async fn run(&self, handler: &mut Handler<'_>, item: &Candidate) -> Result<bool, Error> {
        let changed = close(handler, item).await?;
        match item.then {
            Then::Continue => {}
            Then::Resume => item.settle(handler).await?,
            Then::Restart => keep(handler, &item.pass, (0, "", "")).await?,
        }
        Ok(changed)
    }

    async fn cut_short(&self, handler: &mut Handler<'_>, last: &Candidate) -> Result<(), Error> {
        last.settle(handler).await
    }
}

impl Candidate {
    async fn settle(&self, handler: &Handler<'_>) -> Result<(), Error> {
        let (priority, item, product) = &self.settled;
        keep(handler, &self.pass, (*priority, item, product)).await
    }
}

/// For each tuple of a page, the last product with none left. The cursor names
/// only products, so one with tuples left must come again. The page's first
/// product does not: one that takes a whole pass would hold back all the others.
pub(crate) fn settled(page: &[Place]) -> Vec<Place> {
    let Some(mut last) = page.first() else {
        return Vec::new();
    };
    let next = page.iter().skip(1).map(Some).chain([None]);
    page.iter()
        .zip(next)
        .map(|(place, next)| {
            if next != Some(place) {
                last = place;
            }
            last.clone()
        })
        .collect()
}

/// The active documents of the four policies a curve is built by.
struct Documents {
    curve: Option<Document>,
    estimate: Option<Document>,
    hygiene: Option<Document>,
    observation: Option<Document>,
}

impl Documents {
    async fn read(handler: &Handler<'_>, at: &str) -> Result<Self, Error> {
        Ok(Self {
            curve: handler.active_document(CURVE_POLICY, at).await?,
            estimate: handler
                .active_document(super::estimates_closer::POLICY_KEY, at)
                .await?,
            hygiene: handler.active_document(HYGIENE_POLICY, at).await?,
            observation: handler.active_document(OBSERVATION_POLICY, at).await?,
        })
    }

    /// Their values, or the launch value of a policy without one.
    fn dials(&self) -> Result<Dials, Error> {
        let curve = match &self.curve {
            Some(document) => Policy::decode(&document.value).ok_or(Error::Handler)?,
            None => Policy::launch(),
        };
        let estimate = match &self.estimate {
            Some(document) => estimate::Policy::decode(&document.value).ok_or(Error::Handler)?,
            None => estimate::Policy::LAUNCH,
        };
        let (minimum_sample, trim_percentile) = match &self.hygiene {
            Some(document) => hygiene_dials(&document.value).ok_or(Error::Handler)?,
            None => (3, 5.0),
        };
        let free_shipping = match &self.observation {
            Some(document) => free_shipping(&document.value).ok_or(Error::Handler)?,
            None => 5.0,
        };
        Ok(Dials {
            curve,
            estimate,
            minimum_sample,
            trim_percentile,
            free_shipping,
        })
    }
}

/// What the policies in effect at a time say of how a curve is built, for a caller
/// that builds one itself.
pub async fn market_dials(handler: &Handler<'_>, at: &str) -> Result<Dials, Error> {
    Documents::read(handler, at).await?.dials()
}

async fn pass(handler: &Handler<'_>) -> Result<Pass, Error> {
    let now = now()?;
    let Parsed::Ms(at) = parse(&now) else {
        return Err(Error::State);
    };
    let documents = Documents::read(handler, &now).await?;
    let dials = documents.dials()?;
    let Documents {
        curve,
        estimate,
        hygiene,
        observation,
    } = &documents;
    let policy = &dials.curve;
    let revisions = [curve, estimate, hygiene, observation].map(|document| {
        let of = |member: fn(&Document) -> &str| nullable(document.as_ref().map(member));
        list([of(|d| &d.id), of(|d| &d.effective_from)])
    });
    let time = |ms: i64| iso(ms).ok_or(Error::State);
    let cursor = rows(handler, CURSOR, &[]).await?;
    let cursor = cursor.first().map(|row| {
        Ok::<_, Error>(Cursor {
            priority: get(row, 0)?,
            catalog_item: get(row, 1)?,
            product: get(row, 2)?,
            generation: get(row, 3)?,
        })
    });
    Ok(Pass {
        at,
        since: time(at - policy.history_days * DAY_MS)?,
        until: time(at + 1)?,
        fresh_until: time(at + policy.fresh_for_hours * HOUR_MS)?,
        now,
        revision: match curve {
            Some(document) => format!("{}:{}", document.id, document.effective_from),
            None => "fallback".into(),
        },
        fingerprint: shared_members(policy, &revisions),
        dials,
        cursor: cursor.transpose()?,
    })
}

/// The two dials the curve takes of `decodeMarketStatHygienePolicyValue`.
pub(crate) fn hygiene_dials(value: &Value) -> Option<(usize, f64)> {
    let whole = |name: &str, least: f64, most: f64| {
        let number = to_number(value.get(name));
        ((least..=most).contains(&number) && number.fract() == 0.0).then_some(number)
    };
    let sample = whole("minimumTradeSample", 1.0, 50.0)?;
    Some((sample as usize, whole("outlierTrimPercentile", 0.0, 25.0)?))
}

/// The one member the curve takes of `decodeProviderObservationPolicyValue`.
pub(crate) fn free_shipping(value: &Value) -> Option<f64> {
    let text = value.get("freeShippingThreshold")?.as_str()?;
    let (whole, cents) = text.split_once('.')?;
    let digits = |part: &str| part.bytes().all(|b| b.is_ascii_digit());
    (!whole.is_empty() && digits(whole) && cents.len() == 2 && digits(cents))
        .then(|| text.parse().ok())?
}

/// Moves the cursor from where the pass read it. A pass from the beginning that
/// ends there has none to store.
async fn keep(
    handler: &Handler<'_>,
    pass: &Pass,
    (priority, item, product): (i32, &str, &str),
) -> Result<(), Error> {
    let moved = match &pass.cursor {
        None if (priority, item, product) == (0, "", "") => 1,
        None => execute(handler, START, &[&priority, &item, &product, &pass.now]).await?,
        Some(read) => {
            let binds: [&(dyn ToSql + Sync); 8] = [
                &read.generation,
                &priority,
                &item,
                &product,
                &pass.now,
                &read.priority,
                &read.catalog_item,
                &read.product,
            ];
            execute(handler, MOVE, &binds).await?
        }
    };
    if moved == 1 {
        Ok(())
    } else {
        Err(Error::Handler)
    }
}

async fn close(handler: &mut Handler<'_>, item: &Candidate) -> Result<bool, Error> {
    let pass = &item.pass;
    let policy = &pass.dials.curve;
    let Some(target) = policy.rank(&item.condition) else {
        return supersede(handler, item).await;
    };
    let catalog_item = &item.catalog_item;
    let read: [&(dyn ToSql + Sync); 4] = [&PROVIDER, catalog_item, &pass.since, &pass.now];
    let weekly = rows(handler, WEEKLY, &read).await?;
    let read: [&(dyn ToSql + Sync); 4] =
        [&PROVIDER, catalog_item, &pass.now, &Option::<&str>::None];
    let mut captures = rows(handler, CAPTURE, &read).await?;

    let mut bound: HashSet<Option<&str>> = HashSet::new();
    let mut siblings = HashMap::new();
    for row in &weekly {
        let condition: &str = get(row, 3)?;
        if get::<&str>(row, 4)? != item.variant || get::<&str>(row, 5)? != item.language {
            continue;
        }
        if condition == item.condition {
            bound.insert(get(row, 2)?);
        }
        if let Some(amount) = get::<Option<&str>>(row, 12)? {
            siblings.insert(condition.to_owned(), number(amount)?);
        }
    }
    if bound != HashSet::from([Some(item.product.as_str())]) {
        return supersede(handler, item).await;
    }
    let coverage = match captures.first() {
        Some(row) => get::<Option<&str>>(row, 16)?,
        None => None,
    };
    // Listings that contradict themselves set no price. The newest good ones do, while they are fresh.
    if matches!(coverage, Some("inconsistent" | "unknown")) {
        let since = iso(pass.at - policy.fresh_for_hours * HOUR_MS).ok_or(Error::State)?;
        let read: [&(dyn ToSql + Sync); 4] = [&PROVIDER, catalog_item, &pass.now, &Some(since)];
        let usable = rows(handler, CAPTURE, &read).await?;
        if !usable.is_empty() {
            captures = usable;
        }
    }
    let capture = captures.first();

    let mut sales = provider_sales(handler, item).await?;
    sales.extend(trades(handler, item).await?);
    let snapshots = match capture {
        Some(row) => {
            let id: &str = get(row, 0)?;
            let read: [&(dyn ToSql + Sync); 4] = [&PROVIDER, catalog_item, &pass.since, &id];
            rows(handler, SNAPSHOTS, &read).await?
        }
        None => Vec::new(),
    };
    let supply = supply(handler, item, capture, &snapshots).await?;

    let currencies: HashSet<_> = known(&sales, policy, pass.at)
        .into_iter()
        .map(|sale| sale.currency.as_str())
        .collect();
    let asked = match capture {
        Some(row) => get::<Option<&str>>(row, 10)?.map(str::to_uppercase),
        None => None,
    };
    let mut currencies = currencies.into_iter();
    let currency = match (currencies.next(), currencies.next()) {
        (Some(only), None)
            if only.len() == 3
                && only.bytes().all(|b| b.is_ascii_uppercase())
                && (supply.asks.is_empty() || asked.as_deref() == Some(only)) =>
        {
            only
        }
        _ => return supersede(handler, item).await,
    };
    let Some(curve) = calculate(&pass.dials, &sales, &siblings, target, &supply, pass.at) else {
        return supersede(handler, item).await;
    };
    let fingerprint = sha256(&object(
        [
            ("currencyCode", text(currency)),
            (
                "sales",
                list(
                    sales
                        .iter()
                        .map(|sale| sale_json(sale, &item.variant, &item.language)),
                ),
            ),
            ("weekly", json_rows(&weekly, &WEEKLY_MEMBERS)?),
            ("snapshots", json_rows(&snapshots, &SNAPSHOT_MEMBERS)?),
            (
                "capture",
                match capture {
                    Some(row) => capture_json(row)?,
                    None => "null".into(),
                },
            ),
            ("supply", supply_json(&supply)),
        ]
        .map(|(name, value)| member(name, &value))
        .into_iter()
        .chain([pass.fingerprint.clone()]),
    ));
    write(handler, item, &curve, &supply, currency, &fingerprint).await
}

/// Ends the product's served curve, if this tuple built it.
async fn supersede(handler: &Handler<'_>, item: &Candidate) -> Result<bool, Error> {
    let read: [&(dyn ToSql + Sync); 6] = [
        &item.catalog_item,
        &item.product,
        &item.pass.now,
        &item.condition,
        &item.variant,
        &item.language,
    ];
    Ok(execute(handler, SUPERSEDE, &read).await? == 1)
}

/// The `provider-sales` builder: each observed sale as often as the capture that
/// saw it most often did.
async fn provider_sales(handler: &Handler<'_>, item: &Candidate) -> Result<Vec<Sale>, Error> {
    let pass = &item.pass;
    let limit = pass.dials.curve.sales_limit;
    let read: [&(dyn ToSql + Sync); 4] = [&PROVIDER, &item.catalog_item, &pass.since, &pass.until];
    let observed = rows(handler, PROVIDER_SALES, &read).await?;
    // The first observation of a sale stands for it.
    let mut places: HashMap<&str, usize> = HashMap::new();
    let mut sales: Vec<(&str, i32, bool, &Row)> = Vec::new();
    for row in &observed {
        let (fingerprint, count) = (get(row, 0)?, get(row, 1)?);
        let complete = get::<Option<&str>>(row, 11)? == Some("complete");
        let place = *places.entry(fingerprint).or_insert(sales.len());
        match sales.get_mut(place) {
            None => sales.push((fingerprint, count, complete, row)),
            Some((_, most, all, _)) => {
                *most = count.max(*most);
                *all &= complete;
            }
        }
    }

    let mut relevant = Vec::new();
    for (fingerprint, count, complete, row) in sales {
        let listed: &str = get(row, 5)?;
        let sold_at: &str = get(row, 6)?;
        let (unit, shipping) = (number(get(row, 8)?)?, number(get(row, 9)?)?);
        let units = f64::from(get::<i32>(row, 7)?);
        // `effectiveSaleAmountExact`: a stored quantity is above zero.
        let price = if unit >= pass.dials.free_shipping {
            unit + shipping / units
        } else {
            unit
        };
        // False for `NaN` too.
        let sold = price > 0.0;
        let condition: &str = get(row, 2)?;
        let Some(currency) = get::<Option<&str>>(row, 10)? else {
            continue;
        };
        if get::<&str>(row, 3)? != item.variant
            || get::<&str>(row, 4)? != item.language
            || !["ListingWithoutPhotos", "ListingWithPhotos", "All"].contains(&listed)
            || pass.dials.curve.rank(condition).is_none()
            || !sold
        {
            continue;
        }
        let Parsed::Ms(at) = parse(sold_at) else {
            return Err(Error::Handler);
        };
        let sale = Sale {
            price,
            currency: currency.to_uppercase(),
            sold_at: sold_at.to_owned(),
            at,
            condition: condition.to_owned(),
            source: Source::External,
            complete,
        };
        let count = usize::try_from(count).map_err(|_| Error::State)?;
        relevant.push((fingerprint, count, sale));
    }
    let total: usize = relevant.iter().map(|(_, count, _)| count).sum();
    relevant.sort_by_key(|(fingerprint, _, sale)| {
        (
            Reverse(if total > limit { sale.at } else { 0 }),
            *fingerprint,
        )
    });
    Ok(relevant
        .into_iter()
        .flat_map(|(_, count, sale)| std::iter::repeat_n(sale, count))
        .take(limit)
        .collect())
}

/// The `platform-trades` builder: each buyer and seller's latest trade.
async fn trades(handler: &Handler<'_>, item: &Candidate) -> Result<Vec<Sale>, Error> {
    let pass = &item.pass;
    let limit = i64::try_from(pass.dials.curve.sales_limit).map_err(|_| Error::State)?;
    let read: [&(dyn ToSql + Sync); 5] = [
        &item.catalog_item,
        &item.product,
        &pass.since,
        &pass.now,
        &limit,
    ];
    let traded = rows(handler, TRADES, &read).await?;
    traded
        .iter()
        .map(|row| {
            let at = millis(row, 2)?;
            Ok(Sale {
                price: number(get(row, 0)?)?,
                currency: get(row, 1)?,
                sold_at: iso(at).ok_or(Error::State)?,
                at,
                condition: item.condition.clone(),
                source: Source::Trade {
                    verified: get(row, 3)?,
                    buyer: get(row, 4)?,
                },
                complete: true,
            })
        })
        .collect()
}

/// The asks of the latest capture, where it lists only this tuple's.
async fn supply(
    handler: &Handler<'_>,
    item: &Candidate,
    capture: Option<&Row>,
    snapshots: &[Row],
) -> Result<Supply, Error> {
    let mut supply = Supply {
        status: "unavailable",
        asks: Vec::new(),
        own_seller_excluded: None,
    };
    let Some(row) = capture else {
        return Ok(supply);
    };
    supply.own_seller_excluded = Some(get(row, 19)?);
    match get::<Option<&str>>(row, 15)? {
        Some("observed") => {}
        Some("disabled") => {
            supply.status = "disabled";
            return Ok(supply);
        }
        _ => return Ok(supply),
    }
    let asks = rows(handler, ASKS, &[&get::<&str>(row, 0)?]).await?;
    for snapshot in snapshots {
        if get::<&str>(snapshot, 1)? != item.variant || get::<&str>(snapshot, 2)? != item.language {
            return Ok(supply);
        }
    }
    if snapshots.is_empty() && !asks.is_empty() {
        return Ok(supply);
    }
    supply.status = TRUNCATED;
    if get::<Option<&str>>(row, 16)? != Some("complete") {
        return Ok(supply);
    }
    supply.status = OBSERVED;
    for ask in &asks {
        if get::<&str>(ask, 3)? != "complete" {
            supply.status = TRUNCATED;
        }
        supply.asks.push(Ask {
            condition: get(ask, 0)?,
            amount: number(get(ask, 1)?)?,
            seller: get(ask, 2)?,
        });
    }
    Ok(supply)
}

/// `writeDemandCurve`. Whether it built a version: one of the same evidence only
/// stays fresh for longer.
async fn write(
    handler: &mut Handler<'_>,
    item: &Candidate,
    curve: &Curve,
    supply: &Supply,
    currency: &str,
    fingerprint: &str,
) -> Result<bool, Error> {
    let (pass, catalog_item, product) = (&item.pass, &item.catalog_item, &item.product);
    let stream = stream_of(catalog_item, product);
    let newest = rows(handler, NEWEST_FACT, &[&stream]).await?;
    let (length, fact) = match newest.first() {
        Some(row) => (get::<i64>(row, 0)?, get::<Value>(row, 1)?),
        None => (0, Value::Null),
    };
    let built = match fact.get("curveVersion") {
        None | Some(Value::Null) => 0,
        Some(version) => version.as_i64().ok_or(Error::Handler)?,
    };
    let served = rows(handler, NEWEST, &[catalog_item, product]).await?;
    let served = match served.first() {
        Some(row) => Some((
            get::<i64>(row, 0)?,
            get::<&str>(row, 1)?,
            get::<bool>(row, 2)?,
        )),
        None => None,
    };
    if served == Some((built, fingerprint, false))
        && fact.get("fingerprint").and_then(Value::as_str) == Some(fingerprint)
    {
        let refresh: [&(dyn ToSql + Sync); 5] = [
            catalog_item,
            product,
            &pass.fresh_until,
            &built,
            &fingerprint,
        ];
        return match execute(handler, REFRESH, &refresh).await? {
            1 => Ok(false),
            _ => Err(Error::Handler),
        };
    }
    let version = built + 1;
    if let Some((served, _, false)) = served {
        let replace: [&(dyn ToSql + Sync); 4] = [catalog_item, product, &served, &pass.now];
        if execute(handler, REPLACE, &replace).await? != 1 {
            return Err(Error::Handler);
        }
    }
    let coverage = if curve.complete {
        "complete"
    } else {
        TRUNCATED
    };
    let row: [&(dyn ToSql + Sync); 18] = [
        catalog_item,
        product,
        &version,
        &item.condition,
        &item.variant,
        &item.language,
        &fingerprint,
        &MODEL,
        &pass.revision,
        &curve.method,
        &curve.anchor,
        &curve.exposure_start,
        &coverage,
        &supply.status,
        &supply.own_seller_excluded,
        &pass.now,
        &currency,
        &pass.fresh_until,
    ];
    execute(handler, VERSION, &row).await?;
    let points = Value::from_iter(curve.points.iter().map(|point| {
        json!({
            "percentile": double(point.percentile),
            "price_amount": point.price,
            "buyer_arrival_interval_days": point.interval_days.map(double),
            "competing_seller_count": point.sellers,
            "store_win_share": point.win_share.map(double),
            "median_sell_days": point.sell_days.map(double),
            "qualifying_sale_count": point.qualifying,
            "history_capped": point.capped,
            "hopeless": point.hopeless,
            "supply_status": supply.status,
        })
    }));
    execute(handler, POINTS, &[catalog_item, product, &version, &points]).await?;

    let middle = curve.points.iter().find(|point| point.percentile == 50.0);
    let middle = middle.unwrap_or(&curve.points[curve.points.len() / 2]);
    let fastest = curve.points.iter().filter_map(|point| point.sell_days);
    let payload = json!({
        "schemaVersion": 1,
        "catalogItemId": catalog_item,
        "productId": product,
        "curveVersion": version,
        "fastestMedianSellDays": fastest.min_by(f64::total_cmp).map(double),
        "marketMedianSellDays": middle.sell_days.map(double),
        "competingSellerCount": middle.sellers,
        "supplyStatus": supply.status,
        "builtAt": pass.now,
        "fingerprint": fingerprint,
    });
    let write = Write {
        stream,
        length: usize::try_from(length).map_err(|_| Error::State)?,
        events: vec![(BUILT, payload)],
    };
    handler
        .append_as("usr_pricing_system", "acc_pricing_system", vec![write])
        .await
}

/// `demandCurveStreamId`.
pub(crate) fn stream_of(catalog_item: &str, product: &str) -> String {
    let identity = list([text(catalog_item), text(product)]);
    format!("{STREAM}{}", sha256(&identity))
}

pub(crate) fn sha256(of: &str) -> String {
    let digest = Sha256::digest(of);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// `Number` of an amount rendered as text.
fn number(text: &str) -> Result<f64, Error> {
    text.parse().map_err(|_| Error::State)
}

/// A double as JSON holds it in JavaScript: a whole one has no fraction.
pub(crate) fn double(value: f64) -> Value {
    if value.fract() == 0.0 && value.abs() < 9e15 {
        json!(value as i64)
    } else {
        json!(value)
    }
}

// The evidence as the incumbent's `JSON.stringify` renders it, whose digest
// tells a changed curve from an unchanged one. The members keep its order.

const WEEKLY_MEMBERS: [&str; 15] = [
    "externalKey",
    "weekStart",
    "catalogProductKey",
    "providerCondition",
    "providerVariant",
    "providerLanguage",
    "transactionCount",
    "quantitySold",
    "lowSaleAmount",
    "highSaleAmount",
    "lowDeliveredAmount",
    "highDeliveredAmount",
    "providerMarketAmount",
    "captureId",
    "observedAt",
];
const SNAPSHOT_MEMBERS: [&str; 10] = [
    "observedOn",
    "providerVariant",
    "providerLanguage",
    "providerCondition",
    "distinctSellerCount",
    "cheapestDeliveredAmount",
    "secondCheapestDeliveredAmount",
    "captureId",
    "observedAt",
    "coverage",
];
const CAPTURE_MEMBERS: [&str; 13] = [
    "captureId",
    "externalKey",
    "captureStartedAt",
    "captureCompletedAt",
    "signalPassStartedAt",
    "signalPolicyRevisionId",
    "productsPerPass",
    "observationPolicyRevisionId",
    "statHygienePolicyRevisionId",
    "capturesPerPass",
    "currency",
    "outcomeKind",
    "reasonCode",
];

fn text(value: &str) -> String {
    Value::from(value).to_string()
}

fn nullable(value: Option<&str>) -> String {
    value.map_or_else(|| "null".into(), text)
}

fn member(name: &str, value: &str) -> String {
    format!("{}:{value}", text(name))
}

fn object(members: impl IntoIterator<Item = String>) -> String {
    format!("{{{}}}", joined(members))
}

fn list(items: impl IntoIterator<Item = String>) -> String {
    format!("[{}]", joined(items))
}

fn joined(items: impl IntoIterator<Item = String>) -> String {
    items.into_iter().collect::<Vec<_>>().join(",")
}

/// A row's columns from `first` on, under these names.
fn members(row: &Row, first: usize, names: &[&str]) -> Result<Vec<String>, Error> {
    let columns = names.iter().zip(first..);
    columns
        .map(|(name, column)| {
            let value = if *row.columns()[column].type_() == Type::INT4 {
                get::<Option<i32>>(row, column)?
                    .map_or_else(|| "null".into(), |value| value.to_string())
            } else {
                nullable(get(row, column)?)
            };
            Ok(member(name, &value))
        })
        .collect()
}

fn json_rows(rows: &[Row], names: &[&str]) -> Result<String, Error> {
    let rows = rows.iter().map(|row| members(row, 0, names).map(object));
    Ok(list(rows.collect::<Result<Vec<_>, _>>()?))
}

fn capture_json(row: &Row) -> Result<String, Error> {
    let mut capture = members(row, 0, &CAPTURE_MEMBERS)?;
    let endpoint = |name: &str, first: usize| {
        let endpoint = members(row, first, &["status", "coverage"])?;
        Ok::<_, Error>(member(name, &object(endpoint)))
    };
    let endpoints = [
        endpoint("sales", 13)?,
        endpoint("listings", 15)?,
        endpoint("history", 17)?,
    ];
    capture.push(member("endpoints", &object(endpoints)));
    Ok(object(capture))
}

pub(crate) fn sale_json(sale: &Sale, variant: &str, language: &str) -> String {
    let (source, buyer) = match &sale.source {
        Source::Trade {
            verified: true,
            buyer,
        } => ("platform-verified-trade", Some(buyer)),
        Source::Trade { buyer, .. } => ("platform-trade", Some(buyer)),
        Source::External => ("external-comp", None),
    };
    let coverage = if sale.complete { "complete" } else { TRUNCATED };
    let members = [
        ("price", number_to_string(sale.price)),
        ("currencyCode", text(&sale.currency)),
        ("soldAt", text(&sale.sold_at)),
        ("condition", text(&sale.condition)),
        ("variant", text(variant)),
        ("language", text(language)),
        ("source", text(source)),
        ("coverage", text(coverage)),
    ];
    // A provider's sale names nobody.
    let buyer = buyer.map(|buyer| ("participantId", text(buyer)));
    let members = members.into_iter().chain(buyer);
    object(members.map(|(name, value)| member(name, &value)))
}

pub(crate) fn supply_json(supply: &Supply) -> String {
    let asks = supply.asks.iter().map(|ask| {
        object([
            member("condition", &text(&ask.condition)),
            member("deliveredAmount", &number_to_string(ask.amount)),
            member("sellerOrdinal", &ask.seller.to_string()),
        ])
    });
    let excluded = supply.own_seller_excluded;
    object([
        member("status", &text(supply.status)),
        member("asks", &list(asks)),
        member(
            "ownSellerExclusionApplied",
            &excluded.map_or_else(|| "null".into(), |applied| applied.to_string()),
        ),
    ])
}

/// The policies, their revisions, the builders and the model.
pub(crate) fn shared_members(policy: &Policy, revisions: &[String; 4]) -> String {
    let conditions = policy.conditions.iter().map(|condition| text(condition));
    let percentiles = policy.percentiles.iter().map(|at| number_to_string(*at));
    let dials = object([
        member("conditionOrder", &list(conditions)),
        member(
            "decayHalfLifeDays",
            &number_to_string(policy.half_life_days),
        ),
        member("historyDays", &policy.history_days.to_string()),
        member("salesLimit", &policy.sales_limit.to_string()),
        member(
            "hopelessHorizonDays",
            &number_to_string(policy.hopeless_days),
        ),
        member("freshForHours", &policy.fresh_for_hours.to_string()),
        member(
            "minimumObservationsPerCondition",
            &policy.minimum_per_condition.to_string(),
        ),
        member("percentiles", &list(percentiles)),
        member(
            "siblingRatioReachLimit",
            &number_to_string(policy.sibling_reach),
        ),
        member(
            "zipfExponentBounds",
            &object([
                member("minimum", &number_to_string(policy.zipf_minimum)),
                member("maximum", &number_to_string(policy.zipf_maximum)),
            ]),
        ),
    ]);
    let [curve, estimate, hygiene, observation] = revisions;
    joined([
        member("policy", &dials),
        member("policyRevision", curve),
        member("estimateRevision", estimate),
        member("hygieneRevision", hygiene),
        member("observationRevision", observation),
        member(
            "builders",
            r#"[["platform-trades","1"],["provider-sales","1"]]"#,
        ),
        member("modelVersion", &text(MODEL)),
    ])
}
