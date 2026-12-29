//! The curves products are served by, for whoever has a way to read rows.

/// `listDemandCurvesAsOf`: the place of each product that has a curve at `$3`, among those named by
/// the ids of their items, `$1`, and their own, `$2`, and the curve with its points. A time is cut to
/// the whole milliseconds a JavaScript date holds, and an infinite one is null.
pub const SERVED: &str = r#"SELECT products.place, jsonb_build_object(
       'catalogItemId', curve.catalog_item_id,
       'productId', curve.product_id,
       'version', curve.version,
       'providerCondition', curve.provider_condition,
       'providerVariant', curve.provider_variant,
       'providerLanguage', curve.provider_language,
       'fingerprint', curve.fingerprint,
       'modelVersion', curve.model_version,
       'policyRevisionId', curve.policy_revision_id,
       'ladderMethod', curve.ladder_method,
       'anchorCondition', curve.anchor_condition,
       'exposureStartReason', curve.exposure_start_reason,
       'salesCoverage', curve.sales_coverage,
       'supplyStatus', curve.supply_status,
       'ownSellerExclusionApplied', curve.own_seller_exclusion_applied,
       'builtAt', to_char(curve.built_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
       'currencyCode', curve.currency_code,
       'freshUntil', to_char(curve.fresh_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
       'points', COALESCE((
         SELECT jsonb_agg(jsonb_build_object(
           'percentile', point.percentile,
           'priceAmount', point.price_amount::text,
           'buyerArrivalIntervalDays', point.buyer_arrival_interval_days,
           'competingSellerCount', point.competing_seller_count,
           'storeWinShare', point.store_win_share,
           'medianSellDays', point.median_sell_days,
           'qualifyingSaleCount', point.qualifying_sale_count,
           'historyCapped', point.history_capped,
           'hopeless', point.hopeless,
           'supplyStatus', point.supply_status,
           'salesCoverage', curve.sales_coverage
         ) ORDER BY point.percentile)
         FROM pricing_demand_curve_points AS point
         WHERE point.catalog_item_id = curve.catalog_item_id
           AND point.product_id = curve.product_id
           AND point.version = curve.version
       ), '[]')) AS curve
     FROM unnest($1::text[], $2::text[]) WITH ORDINALITY
       AS products(catalog_item_id, product_id, place)
     CROSS JOIN LATERAL (
       SELECT *
       FROM pricing_demand_curve_versions
       WHERE catalog_item_id = products.catalog_item_id
         AND product_id = products.product_id
         AND built_at <= $3::text::timestamptz
         AND (superseded_at IS NULL OR superseded_at > $3::text::timestamptz)
       ORDER BY version DESC
       LIMIT 1
     ) AS curve"#;
