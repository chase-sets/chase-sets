import type { PgQueryable } from "@chase-sets/event-core-postgres";

type PickProduct = Readonly<{ providerKey: string; sku: string; catalogItemId: string; productId: string }>;

// Resolve labels only if the provider SKU still denotes the exact Product committed to the order.
// A Catalog Item's language alone is not evidence of the language of a particular printing.
export async function readChannelPickProducts(db: PgQueryable, products: readonly PickProduct[]) {
  if (!products.length) return [];
  const result = await db.query<
    PickProduct & { condition: string; printing: string; language: string; imageUrl: string | null }
  >(
    `SELECT requested.*, max(item.image_urls->>0) AS "imageUrl", max(opt.label) FILTER (WHERE dim.key='condition') AS condition,
       max(opt.label) FILTER (WHERE dim.key='printing') AS printing,
       max(opt.label) FILTER (WHERE dim.key='language') AS language
     FROM jsonb_to_recordset($1::jsonb) AS requested("providerKey" text, sku text, "catalogItemId" text, "productId" text)
     JOIN catalog_external_product_references ref ON ref.provider_key=requested."providerKey"
       AND ref.external_key='sku:' || requested.sku AND ref.catalog_item_id=requested."catalogItemId"
     JOIN catalog_resolved_product_measures product ON product.product_id=requested."productId"
       AND product.catalog_item_id=ref.catalog_item_id
       AND product.selected_options @> ref.selected_options AND ref.selected_options @> product.selected_options
     JOIN catalog_items item ON item.catalog_item_id=product.catalog_item_id
     CROSS JOIN LATERAL jsonb_array_elements(product.selected_options) AS selection
     JOIN catalog_dimensions dim ON dim.dimension_id=selection->>'dimensionId'
     JOIN catalog_dimension_options opt ON opt.dimension_id=dim.dimension_id AND opt.option_id=selection->>'optionId'
     WHERE dim.key IN ('condition','printing','language') AND btrim(opt.label)<>''
     GROUP BY requested."providerKey", requested.sku, requested."catalogItemId", requested."productId"
     HAVING count(*)=3 AND count(DISTINCT dim.key)=3`,
    [JSON.stringify(products)],
  );
  return result.rows.map((row) => ({
    ...row,
    imageUrl:
      row.imageUrl &&
      /^(?:https:\/\/assets\.(?:(?:staging|preview)\.)?chasesets\.com\/|\/fake-cdn\/)/.test(row.imageUrl)
        ? row.imageUrl
        : null,
  }));
}
