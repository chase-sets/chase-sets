import { catalogSeedIds } from "@chase-sets/catalog-seed";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { tcgplayerAutomationClientProviderProfile } from "../../source-observations/api/providers/tcgplayer/profiles";

const conditionCodes = Object.fromEntries(
  tcgplayerAutomationClientProviderProfile.selectedOptionMapping.dimensions
    .filter((rule) => rule.dimensionKey === "condition")
    .flatMap((rule) =>
      rule.valueSynonyms.flatMap((group) =>
        group.providerValues.map((value) => [value.toLowerCase(), group.optionKey]),
      ),
    ),
);

type PickProduct = Readonly<{ providerKey: string; sku: string; catalogItemId: string; productId: string }>;
/** What TCGplayer calls a SKU, from the seller's own link of that SKU to this exact Product. */
type LinkedSku = Readonly<{ sku: string; productId: string; printing: string; language: string }>;
type PickVariantRow = PickProduct & {
  condition: string;
  printing: string | null;
  language: string | null;
  imageUrl: string | null;
  evidenceVersion: string | null;
};

export async function readChannelPickProducts(
  db: PgQueryable,
  products: readonly PickProduct[],
  linkedSkus: readonly LinkedSku[] = [],
) {
  const linked = new Map(linkedSkus.map((link) => [JSON.stringify([link.sku, link.productId]), link]));
  const linkOf = ({ providerKey, sku, productId }: PickProduct) =>
    providerKey === "tcgplayer" ? linked.get(JSON.stringify([sku, productId])) : undefined;
  // Only TCGplayer sells by its own SKU, so its Product is confirmed by the seller's link or by Catalog.
  // Other channels sell exactly the Product the seller listed here.
  const bySku = products.filter((product) => product.providerKey === "tcgplayer" && !linkOf(product));
  const byProduct = products.filter((product) => product.providerKey !== "tcgplayer" || linkOf(product));
  const rows = [
    ...(bySku.length ? await readBySku(db, bySku) : []),
    ...(byProduct.length ? await readByProduct(db, byProduct) : []).map((row) => {
      const link = linkOf(row);
      // TCGplayer gives a sealed product a printing too, but it says nothing about a box.
      return link ? { ...row, printing: row.condition ? link.printing : "", language: link.language } : row;
    }),
  ];
  return rows.map((row) => ({
    ...row,
    imageUrl:
      row.imageUrl &&
      /^(?:https:\/\/assets\.(?:(?:staging|preview)\.)?chasesets\.com\/|\/fake-cdn\/)/.test(row.imageUrl)
        ? row.imageUrl
        : null,
  }));
}

const languageNames = new Intl.DisplayNames(["en"], { type: "language", fallback: "code" });

/** Labels from the Product itself. Blank text means the item has no such detail, as with sealed products. */
async function readByProduct(db: PgQueryable, products: readonly PickProduct[]) {
  const { rows } = await db.query<PickVariantRow & { language: string }>(
    `SELECT requested.*,item.image_urls->>0 AS "imageUrl",coalesce(choice.label,'') AS condition,
       coalesce(btrim(variant.value),'') AS printing,item.language_code AS language,NULL::text AS "evidenceVersion"
     FROM jsonb_to_recordset($1::jsonb) AS requested("providerKey" text, sku text, "catalogItemId" text, "productId" text)
     JOIN catalog_resolved_product_measures product ON product.product_id=requested."productId"
       AND product.catalog_item_id=requested."catalogItemId"
     JOIN catalog_items item ON item.catalog_item_id=product.catalog_item_id
     LEFT JOIN LATERAL (
       SELECT string_agg(opt.label,' ' ORDER BY selection.position) AS label
       FROM jsonb_array_elements(product.selected_options) WITH ORDINALITY AS selection(value,position)
       JOIN catalog_dimensions dim ON dim.dimension_id=selection.value->>'dimensionId' AND dim.key<>'form'
       JOIN catalog_dimension_options opt ON opt.dimension_id=dim.dimension_id
         AND opt.option_id=selection.value->>'optionId'
     ) choice ON true
     LEFT JOIN LATERAL (
       SELECT field->>'value' AS value FROM jsonb_array_elements(item.field_values) AS field
       WHERE field->>'fieldId'=$2 LIMIT 1
     ) variant ON true`,
    [JSON.stringify(products), catalogSeedIds.fields.cardVariant],
  );
  return rows.map((row) => ({ ...row, language: languageNames.of(row.language) ?? row.language }));
}

// Resolve labels only if the provider SKU still denotes the exact Product committed to the order.
// A Catalog Item's language alone is not evidence of the language of a particular printing.
async function readBySku(db: PgQueryable, products: readonly PickProduct[]) {
  const result = await db.query<PickVariantRow>(
    `SELECT requested.*, item.image_urls->>0 AS "imageUrl", opt.label AS condition,
       CASE WHEN evidence.matches=1 THEN evidence.version END AS "evidenceVersion",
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
         max(jsonb_build_array(observation.observation_id, observation.source_record_hash,
           observation.source_mapping_fingerprint)::text) AS version,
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
         AND source.provider_key='tcgplayer'
         AND ($2::jsonb->>lower(btrim(facts.sku->>'condition')))=opt.code
     ) AS evidence ON true
     WHERE dim.key='condition' AND btrim(opt.label)<>''`,
    [JSON.stringify(products), JSON.stringify(conditionCodes)],
  );
  return result.rows;
}
