/** The Products of the Catalog Item $1 and the measure of each, in the order of their ids, from the item's one row. */
export const itemProductsSql = `SELECT
    product.key AS product_id,
    product.value->1 AS selected_options,
    (item.measures->(product.value->>0)::int)
      || jsonb_build_object('productId', product.key, 'selectedOptions', product.value->1) AS measure_snapshot
  FROM catalog_item_product_measures AS item
  CROSS JOIN LATERAL jsonb_each(item.products) AS product
  WHERE item.catalog_item_id = $1
  ORDER BY product.key`;
