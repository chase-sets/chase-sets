//! What was sold on the whole platform, of Pricing's record of trades and what it sums up by day.
//! `insights-dashboards/api/ops-http.ts` with `market-rollups/read-model/platform-queries.ts`.

use crate::days::Days;
use chase_sets_api_mounts::{
    Answer, Failed, Page, Query, coerce,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};

/// `getPlatformKpiSummary`
const SOLD: &str = "SELECT \
      COALESCE(SUM(unit_price_amount * quantity), 0)::numeric(14, 2)::text AS \"gmvAmount\", \
      COUNT(*)::integer AS \"tradeCount\", \
      COUNT(DISTINCT order_id)::integer AS \"orderCount\", \
      COALESCE(SUM(quantity), 0)::integer AS \"unitVolume\", \
      COUNT(*) FILTER (WHERE verified = true)::integer AS \"verifiedTradeCount\", \
      COUNT(DISTINCT buyer_account_id)::integer AS \"activeBuyerCount\", \
      COUNT(DISTINCT seller_account_id)::integer AS \"activeSellerCount\" \
    FROM pricing_market_trades \
    WHERE excluded = false \
      AND sold_at >= ($1::text::date)::timestamp AT TIME ZONE 'UTC' \
      AND sold_at < ($2::text::date + 1)::timestamp AT TIME ZONE 'UTC'";

const SUPPLY: &str = "SELECT \
      (SELECT COALESCE(SUM(volume_30d), 0) FROM pricing_product_market_aggregates)::text AS sold, \
      (SELECT COALESCE(SUM(quantity_cap), 0) FROM pricing_market_listing_inputs \
        WHERE status = 'active')::text AS listed";

const SPREAD: &str = "SELECT \
      ROUND((percentile_cont(0.5) WITHIN GROUP (ORDER BY spread_amount))::numeric, 2)::text AS median, \
      COUNT(*)::integer AS samples \
    FROM pricing_market_state_snapshots WHERE day = $1::text::date AND spread_amount IS NOT NULL";

const TOP: &str = "SELECT trades.catalog_catalog_item_id AS \"catalogItemId\", item.title, \
      SUM(trades.unit_price_amount * trades.quantity)::numeric(14, 2)::text AS \"gmvAmount\", \
      COUNT(*)::integer AS \"tradeCount\", \
      COALESCE(SUM(trades.quantity), 0)::integer AS \"unitVolume\" \
    FROM pricing_market_trades trades \
    LEFT JOIN pricing_catalog_item_inputs item ON item.catalog_item_id = trades.catalog_catalog_item_id \
    WHERE trades.excluded = false \
      AND trades.sold_at >= ($1::text::date)::timestamp AT TIME ZONE 'UTC' \
      AND trades.sold_at < ($2::text::date + 1)::timestamp AT TIME ZONE 'UTC' \
    GROUP BY trades.catalog_catalog_item_id, item.title \
    ORDER BY SUM(trades.unit_price_amount * trades.quantity)::numeric(14, 2) DESC LIMIT $3";

const DAILY: &str = "SELECT day::text AS day, gmv_amount::text AS \"gmvAmount\", \
      trade_count AS \"tradeCount\", unit_volume AS \"unitVolume\", order_count AS \"orderCount\", \
      verified_trade_count AS \"verifiedTradeCount\" \
    FROM pricing_platform_daily_rollups \
    WHERE day BETWEEN $1::text::date AND $2::text::date ORDER BY pricing_platform_daily_rollups.day ASC";

const SUMMED: &str = "SELECT date_trunc($3, day)::date::text AS day, \
      SUM(gmv_amount)::numeric(14, 2)::text AS \"gmvAmount\", \
      SUM(trade_count)::integer AS \"tradeCount\", \
      SUM(unit_volume)::integer AS \"unitVolume\", \
      SUM(order_count)::integer AS \"orderCount\", \
      SUM(verified_trade_count)::integer AS \"verifiedTradeCount\" \
    FROM pricing_platform_daily_rollups \
    WHERE day BETWEEN $1::text::date AND $2::text::date \
    GROUP BY date_trunc($3, day) ORDER BY date_trunc($3, day) ASC";

/// `GET /insights/ops/summary`
pub async fn summary(pricing: &Pool, query: &Query) -> Result<Answer, Failed> {
    let asked =
        Days::asked(query, 29).and_then(|days| Ok((days, Page::limit(query, 10.0, 100.0)?)));
    let (days, limit) = match asked {
        Ok(asked) => asked,
        Err(refusal) => return Ok(refusal),
    };
    let summary = sold(pricing, &days).await?;
    let liquidity = liquidity(pricing, &days.to).await?;
    let binds = [
        Bind::Text(&days.from),
        Bind::Text(&days.to),
        Bind::Whole(limit),
    ];
    let top = rows::all(pricing, TOP, &binds).await?;
    Ok(Answer::ok(json!({
        "from": days.from,
        "to": days.to,
        "summary": summary,
        "liquidity": liquidity,
        "topCatalogItems": top,
    })))
}

/// All that was sold in these days, by how many to how many.
pub async fn sold(pricing: &Pool, days: &Days) -> Result<Map<String, Value>, Failed> {
    let binds = [Bind::Text(&days.from), Bind::Text(&days.to)];
    let sold = rows::all(pricing, SOLD, &binds).await?.pop();
    sold.ok_or_else(rows::unread)
}

/// `getPlatformLiquiditySummary`
async fn liquidity(pricing: &Pool, day: &str) -> Result<Value, Failed> {
    let supply = rows::all(pricing, SUPPLY, &[]).await?.pop();
    let supply = supply.ok_or_else(rows::unread)?;
    let count = |name: &str| {
        let count = supply[name].as_str().map(coerce::number_of);
        count.ok_or_else(rows::unread)
    };
    let (sold, listed) = (count("sold")?, count("listed")?);
    let spread = rows::all(pricing, SPREAD, &[Bind::Text(day)]).await?.pop();
    let spread = spread.ok_or_else(rows::unread)?;
    Ok(json!({
        "asOfDay": day,
        "sellThroughRate": share(sold, sold + listed)?,
        "medianSpreadAmount": spread["median"],
        "spreadSampleCount": spread["samples"],
    }))
}

/// One part of a whole, or none where there is nothing to have a part of.
pub fn share(part: f64, whole: f64) -> Result<Option<String>, Failed> {
    if whole <= 0.0 {
        return Ok(None);
    }
    let share = part / whole;
    let is_told = (0.0..1e21).contains(&share);
    is_told
        .then(|| Some(js::to_fixed_4(share)))
        .ok_or_else(rows::unread)
}

/// `GET /insights/ops/series`
pub async fn series(pricing: &Pool, query: &Query) -> Result<Answer, Failed> {
    let (granularity, usual, by) = match query.get("granularity") {
        Some("weekly") => ("weekly", 119, Some("week")),
        Some("monthly") => ("monthly", 364, Some("month")),
        _ => ("daily", 29, None),
    };
    let days = match Days::asked(query, usual) {
        Ok(days) => days,
        Err(refusal) => return Ok(refusal),
    };
    let mut binds = vec![Bind::Text(&days.from), Bind::Text(&days.to)];
    binds.extend(by.map(Bind::Text));
    let sql = if by.is_some() { SUMMED } else { DAILY };
    let series = rows::all(pricing, sql, &binds).await?;
    Ok(Answer::ok(json!({
        "from": days.from,
        "to": days.to,
        "granularity": granularity,
        "series": series,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_share_is_told_of_something_only() {
        assert_eq!(share(1.0, 3.0), Ok(Some("0.3333".into())));
        assert_eq!(share(0.0, 5.0), Ok(Some("0.0000".into())));
        assert_eq!(share(7.0, 5.0), Ok(Some("1.4000".into())));
        assert_eq!(share(0.0, 0.0), Ok(None));
        assert!(share(-1.0, 5.0).is_err());
        assert!(share(f64::NAN, 5.0).is_err());
    }
}
