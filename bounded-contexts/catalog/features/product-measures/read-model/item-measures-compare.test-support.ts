/**
 * Every product of both tables side by side, each product of an item row put together again from its measure, id
 * and selected options. Level tables give `only_products`, `only_items` and `different` of zero.
 */
export const compareItemProductMeasuresSql = `SELECT count(*)::int AS products,
       count(*) FILTER (WHERE rebuilt.product_id IS NULL)::int AS only_products,
       count(*) FILTER (WHERE product.product_id IS NULL)::int AS only_items,
       count(*) FILTER (
         WHERE product.product_id IS NOT NULL
           AND rebuilt.product_id IS NOT NULL
           AND (product.catalog_item_id, product.selected_options, product.measure_snapshot)
             IS DISTINCT FROM (rebuilt.catalog_item_id, rebuilt.selected_options, rebuilt.measure_snapshot)
       )::int AS different
FROM catalog_resolved_product_measures AS product
FULL JOIN (
  SELECT kept.catalog_item_id,
         listed.key AS product_id,
         listed.value -> 1 AS selected_options,
         (kept.measures -> (listed.value ->> 0)::int)
           || jsonb_build_object('productId', listed.key, 'selectedOptions', listed.value -> 1) AS measure_snapshot
  FROM catalog_item_product_measures AS kept
  CROSS JOIN LATERAL jsonb_each(kept.products) AS listed
) AS rebuilt ON rebuilt.product_id = product.product_id`;
