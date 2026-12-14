import type { PgQueryable } from "@chase-sets/event-core-postgres";

type PickProduct = Readonly<{ providerKey: string; sku: string; catalogItemId: string; productId: string }>;

// Resolve labels only if the provider SKU still denotes the exact Product committed to the order.
// A Catalog Item's language alone is not evidence of the language of a particular printing.
export async function readChannelPickProducts(db: PgQueryable, products: readonly PickProduct[]) {
  if (!products.length) return [];
  const result = await db.query<
    PickProduct & { condition: string; printing: string | null; language: string | null; imageUrl: string | null }
  >(
    `SELECT requested.*, item.image_urls->>0 AS "imageUrl", opt.label AS condition,
       CASE WHEN evidence.matches=1 THEN evidence.printing END AS printing,
       CASE WHEN evidence.matches=1 THEN evidence.language END AS language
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
     LEFT JOIN LATERAL (
       SELECT count(*) AS matches,
         max(nullif(btrim(facts.sku->>'variant'),'')) FILTER (WHERE jsonb_typeof(facts.sku->'variant')='string') AS printing,
         max(nullif(btrim(facts.sku->>'language'),'')) FILTER (WHERE jsonb_typeof(facts.sku->'language')='string') AS language
       FROM catalog_external_catalog_item_references source
       JOIN catalog_source_observations observation ON observation.provider_key=source.provider_key
         AND observation.external_key=source.external_key AND observation.promoted_catalog_item_id=source.catalog_item_id
       CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(observation.source_payload->'skus')='array'
         THEN observation.source_payload->'skus' ELSE '[]'::jsonb END) AS facts(sku)
       WHERE source.catalog_item_id=product.catalog_item_id AND source.provider_key=ref.provider_key
         AND source.external_key='product:' || (observation.source_payload->>'productId')
         AND observation.status='promoted' AND facts.sku->>'sku'=requested.sku
         AND lower(btrim(facts.sku->>'condition'))=lower(btrim(opt.label))
     ) AS evidence ON true
     WHERE dim.key='condition' AND btrim(opt.label)<>''`,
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
