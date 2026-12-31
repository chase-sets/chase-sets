//! What the sellers without a sales fee sold, and what the standard fee would have been.
//! `offer-economics` of Platform Operations, with what it reads of Marketplace, Pricing, Commercial Terms and
//! Settlement.

use crate::{
    days::Days,
    insights::{share, sold},
};
use chase_sets_api_mounts::{
    Answer, Failed, Hosted, Query, coerce,
    rows::{self, Bind, unread},
};
use chase_sets_event_store::{Pool, now};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;

const FREE: &str = "terms_agreement_id IS NOT NULL AND marketplace_sales_fee_unit_amount = 0 \
      AND created_at >= ($1::text::date)::timestamp AT TIME ZONE 'UTC' \
      AND created_at < ($2::text::date + 1)::timestamp AT TIME ZONE 'UTC'";

const OF_SELLERS: &str = "excluded = false AND seller_account_id = ANY($1::text[]) \
      AND sold_at >= ($2::text::date)::timestamp AT TIME ZONE 'UTC' \
      AND sold_at < ($3::text::date + 1)::timestamp AT TIME ZONE 'UTC'";

/// `getActiveSchedule`. Two at once are a mistake nobody may build a number on.
const SCHEDULE: &str = "SELECT document_id AS id, value->>'label' AS label, \
      (value->>'marketplaceSalesFeePercentageBps')::integer AS bps, \
      value->>'marketplaceSalesFeeFixedAmount' AS fixed \
    FROM platform_policy_documents \
    WHERE policy_key = $1 AND status = 'active' AND effective_from <= $2::text::timestamptz \
      AND (effective_until IS NULL OR effective_until > $2::text::timestamptz) \
    ORDER BY effective_from DESC, updated_at DESC, document_id DESC LIMIT 2";

pub(crate) const OVERLAPPING: &str =
    "Overlapping active marketplace sales fee schedules were found.";
pub(crate) const SCHEDULES: &str = "commercial-terms.marketplace-sales-fee-schedule";

const RESERVE: &str = "SELECT \
      COALESCE(SUM(CASE WHEN fact_kind = 'contribution' THEN protection_amount ELSE -protection_amount END), 0)::text AS \"contributionAmount\", \
      COALESCE(SUM(CASE WHEN fact_kind = 'contribution' THEN allowance_amount ELSE -allowance_amount END), 0)::text AS \"allowanceAmount\", \
      COALESCE(SUM(CASE WHEN fact_kind = 'contribution' THEN overage_amount ELSE -overage_amount END), 0)::text AS \"overageAmount\", \
      COALESCE(SUM(CASE WHEN fact_kind = 'reversal' THEN protection_amount ELSE 0 END), 0)::text AS \"reversalAmount\", \
      COUNT(DISTINCT order_id) FILTER (WHERE fact_kind = 'contribution')::integer AS \"coveredOrderCount\" \
    FROM settlement_protection_reserve_facts \
    WHERE recorded_at >= $1::text::timestamptz AND recorded_at < $2::text::timestamptz";

type Row = Map<String, Value>;

/// The databases it is put together from.
pub struct Economics {
    marketplace: Pool,
    pricing: Pool,
    terms: Pool,
    settlement: Pool,
}

/// What the sellers without a fee sold.
struct Sold {
    amount: String,
    trades: i64,
    weeks: Vec<Row>,
}

impl Economics {
    pub fn new(hosted: &Hosted) -> Self {
        Self {
            marketplace: hosted.database("marketplace"),
            pricing: hosted.database("pricing"),
            terms: hosted.database("commercial-terms"),
            settlement: hosted.database("settlement"),
        }
    }

    /// `GET /insights/offer-economics/summary`. The type of account it may be asked for changes nothing.
    pub async fn snapshot(&self, query: &Query) -> Result<Answer, Failed> {
        let days = match Days::asked(query, 59) {
            Ok(days) => days,
            Err(refusal) => return Ok(refusal),
        };
        let within = [Bind::Text(&days.from), Bind::Text(&days.to)];
        let listed = format!(
            "SELECT COUNT(*)::integer AS count, \
                COALESCE(array_agg(DISTINCT account_id), ARRAY[]::text[]) AS sellers \
            FROM marketplace_listing_pages WHERE {FREE}"
        );
        let listed = rows::all(&self.marketplace, &listed, &within).await?.pop();
        let listed = listed.ok_or_else(unread)?;
        let weeks = format!(
            "SELECT date_trunc('week', created_at)::date::text AS week, COUNT(*)::integer AS count \
            FROM marketplace_listing_pages WHERE {FREE} GROUP BY date_trunc('week', created_at)"
        );
        let weeks = rows::all(&self.marketplace, &weeks, &within).await?;
        let sellers = listed["sellers"].as_array().ok_or_else(unread)?;
        let sellers: Option<Vec<&str>> = sellers.iter().map(Value::as_str).collect();
        let sellers = sellers.ok_or_else(unread)?;
        let theirs = self.sold_by(&sellers, &days).await?;
        let all = sold(&self.pricing, &days).await?;
        let all = all["gmvAmount"].as_str().ok_or_else(unread)?;
        let schedule = match self.schedule().await? {
            Ok(schedule) => schedule,
            Err(refusal) => return Ok(refusal),
        };
        let of = |name: &str| schedule.get(name).unwrap_or(&Value::Null);
        let bps = of("bps").as_i64().unwrap_or(0);
        let fixed = of("fixed").as_str().unwrap_or("0.00");
        let reserve = self.reserve(&days).await?;
        let (amount, trades) = (coerce::number_of(&theirs.amount), theirs.trades);
        Ok(Answer::ok(json!({ "snapshot": {
            "from": days.from,
            "to": days.to,
            "listingsCreatedCount": listed["count"],
            "lockedSellerAccountCount": sellers.len(),
            "lockedGmvAmount": theirs.amount,
            "lockedTradeCount": trades,
            "platformGmvAmount": all,
            "lockedGmvShareRatio": share(amount, coerce::number_of(all))?,
            "standardFeePercentageBps": bps,
            "standardFeeFixedAmount": fixed,
            "standardScheduleSource": { "scheduleId": of("id"), "scheduleLabel": of("label") },
            "foregoneFeeEstimateAmount": forgone(amount, trades, bps, fixed)?,
            "weeklySellThrough": sell_through(&weeks, &theirs.weeks)?,
            "protectionReserve": reserve,
        }})))
    }

    /// `getSellerCohortGmvSummary` and `getSellerCohortWeeklyGmv`
    async fn sold_by(&self, sellers: &[&str], days: &Days) -> Result<Sold, Failed> {
        if sellers.is_empty() {
            return Ok(Sold {
                amount: "0.00".into(),
                trades: 0,
                weeks: Vec::new(),
            });
        }
        let binds = [
            Bind::Texts(sellers),
            Bind::Text(&days.from),
            Bind::Text(&days.to),
        ];
        let total = format!(
            "SELECT COALESCE(SUM(unit_price_amount * quantity), 0)::numeric(14, 2)::text AS amount, \
                COUNT(*)::integer AS count FROM pricing_market_trades WHERE {OF_SELLERS}"
        );
        let total = rows::all(&self.pricing, &total, &binds).await?.pop();
        let total = total.ok_or_else(unread)?;
        let weeks = format!(
            "SELECT date_trunc('week', sold_at)::date::text AS week, COUNT(*)::integer AS count \
            FROM pricing_market_trades WHERE {OF_SELLERS} GROUP BY date_trunc('week', sold_at)"
        );
        Ok(Sold {
            amount: total["amount"].as_str().ok_or_else(unread)?.to_owned(),
            trades: total["count"].as_i64().ok_or_else(unread)?,
            weeks: rows::all(&self.pricing, &weeks, &binds).await?,
        })
    }

    /// The published fee of now, or nothing.
    async fn schedule(&self) -> Result<Result<Row, Answer>, Failed> {
        let now = now();
        let binds = [Bind::Text(SCHEDULES), Bind::Text(&now)];
        let mut found = rows::all(&self.terms, SCHEDULE, &binds).await?;
        if found.len() > 1 {
            return Ok(Err(Answer::error(
                StatusCode::BAD_REQUEST,
                "validation_failed",
                OVERLAPPING,
            )));
        }
        Ok(Ok(found.pop().unwrap_or_default()))
    }

    /// `getProtectionReserveSummary`
    async fn reserve(&self, days: &Days) -> Result<Value, Failed> {
        let midnight = |day: &str| format!("{day}T00:00:00.000Z");
        let (from, end) = (
            midnight(&days.from),
            midnight(&days.end().ok_or_else(unread)?),
        );
        let binds = [Bind::Text(&from), Bind::Text(&end)];
        let row = rows::all(&self.settlement, RESERVE, &binds).await?.pop();
        let mut told = Map::from_iter([("available".to_owned(), true.into())]);
        told.extend(row.ok_or_else(unread)?);
        Ok(told.into())
    }
}

/// The share of what was sold, and the fixed part once for each trade.
fn forgone(sold: f64, trades: i64, bps: i64, fixed: &str) -> Result<String, Failed> {
    let of_amount = (sold * bps as f64) / 10_000.0;
    let forgone = of_amount + coerce::number_of(fixed) * trades as f64;
    forgone
        .is_finite()
        .then(|| js::to_fixed_2(forgone))
        .ok_or_else(unread)
}

/// Week by week how many of all that were listed until then were sold until then.
fn sell_through(listed: &[Row], sold: &[Row]) -> Result<Vec<Value>, Failed> {
    let mut weeks: BTreeMap<&str, [i64; 2]> = BTreeMap::new();
    for (place, rows) in [listed, sold].into_iter().enumerate() {
        for row in rows {
            let week = row["week"].as_str().ok_or_else(unread)?;
            weeks.entry(week).or_default()[place] = row["count"].as_i64().ok_or_else(unread)?;
        }
    }
    let (mut all_listed, mut all_sold) = (0, 0);
    let told = weeks.into_iter().map(|(week, [listed, sold])| {
        all_listed += listed;
        all_sold += sold;
        Ok(json!({
            "weekStart": week,
            "listingsCreatedCount": listed,
            "cumulativeListingsCreatedCount": all_listed,
            "tradeCount": sold,
            "cumulativeTradeCount": all_sold,
            "sellThroughRate": share(all_sold as f64, all_listed as f64)?,
        }))
    });
    told.collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(week: &str, count: i64) -> Row {
        let row = json!({ "week": week, "count": count });
        row.as_object().unwrap().clone()
    }

    #[test]
    fn the_fixed_part_counts_once_for_each_trade() {
        assert_eq!(forgone(1_000.0, 4, 650, "0.30"), Ok("66.20".into()));
        assert_eq!(forgone(0.0, 0, 0, "0.00"), Ok("0.00".into()));
        assert!(forgone(10.0, 1, 650, "none").is_err());
    }

    #[test]
    fn a_week_without_one_of_the_two_still_counts() {
        let listed = [row("2026-01-12", 4), row("2026-01-05", 1)];
        let sold = [row("2025-12-29", 1), row("2026-01-12", 2)];
        let told = sell_through(&listed, &sold).unwrap();
        let column = |name: &str| {
            told.iter()
                .map(|week| week[name].clone())
                .collect::<Vec<_>>()
        };
        assert_eq!(
            column("weekStart"),
            ["2025-12-29", "2026-01-05", "2026-01-12"]
        );
        assert_eq!(column("cumulativeListingsCreatedCount"), [0, 1, 5]);
        assert_eq!(column("cumulativeTradeCount"), [1, 1, 3]);
        assert_eq!(
            column("sellThroughRate"),
            [Value::Null, "1.0000".into(), "0.6000".into()]
        );
    }
}
