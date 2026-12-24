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
      // A sealed product is given a printing too, but it says nothing about a box.
      const printing = row.condition ? (link?.printing ?? row.printing) : "";
      return { ...row, printing, language: link?.language ?? row.language };
    }),
  ];
  const cards = await readSetsAndNumbers(db, [...new Set(rows.map((row) => row.catalogItemId))]);
  return rows.map((row) => ({
    ...row,
    setName: cards.get(row.catalogItemId)?.setName ?? null,
    number: cards.get(row.catalogItemId)?.number ?? null,
    imageUrl:
      row.imageUrl &&
      /^(?:https:\/\/assets\.(?:(?:staging|preview)\.)?chasesets\.com\/|\/fake-cdn\/)/.test(row.imageUrl)
        ? row.imageUrl
        : null,
  }));
}

/** The set each item came in and its number there. Null when Catalog has none, as with a sealed product's number. */
async function readSetsAndNumbers(db: PgQueryable, catalogItemIds: readonly string[]) {
  if (!catalogItemIds.length) return new Map<string, { setName: string | null; number: string | null }>();
  const { cardNumber, set, expansion } = catalogSeedIds.fields;
  const { rows } = await db.query<{ catalogItemId: string; setName: string | null; number: string | null }>(
    `SELECT item.catalog_item_id AS "catalogItemId",released.name AS "setName",card.number
     FROM catalog_items item
     LEFT JOIN LATERAL (
       SELECT nullif(btrim(field->>'value'),'') AS number FROM jsonb_array_elements(item.field_values) AS field
       WHERE field->>'fieldId'=$2 LIMIT 1
     ) card ON true
     LEFT JOIN LATERAL (
       SELECT nullif(btrim(reference.name),'') AS name FROM jsonb_array_elements(item.field_values) AS field
       JOIN catalog_reference_records reference ON reference.reference_record_id=
         coalesce(field->'value'->>'referenceId',field->'value'->>'reference_record_id')
       WHERE field->>'fieldId'=ANY($3::text[])
       ORDER BY array_position($3::text[],field->>'fieldId') LIMIT 1
     ) released ON true
     WHERE item.catalog_item_id=ANY($1::text[])`,
    [catalogItemIds, cardNumber, [set, expansion]],
  );
  return new Map(rows.map((row) => [row.catalogItemId, row]));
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
