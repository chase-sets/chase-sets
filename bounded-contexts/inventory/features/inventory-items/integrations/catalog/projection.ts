import { catalogSeedIds } from "@chase-sets/catalog-seed";
import type { ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import { extractIdFromStreamId } from "@chase-sets/event-core";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  CATALOG_ITEM_STREAM_PREFIX,
  buildCatalogMirrorProjectionHandlers,
} from "@chase-sets/event-core-postgres/catalog-mirror";
import { reopenChannelSkuLinksOnCatalogEvidenceChange } from "../../../channel-sku-links/api/catalog-evidence";

type CardEvidenceField = "cardVariant" | "cardNumber";

/**
 * The card evidence field fact in a Catalog field-value event, read by narrowing rather than a
 * cast: null for any other field. `value` is absent for a cleared field.
 */
function cardEvidenceFact(data: unknown): Readonly<{ field: CardEvidenceField; value: unknown }> | null {
  if (typeof data !== "object" || data === null || !("fieldId" in data)) return null;
  const field =
    data.fieldId === catalogSeedIds.fields.cardVariant
      ? "cardVariant"
      : data.fieldId === catalogSeedIds.fields.cardNumber
        ? "cardNumber"
        : null;
  if (!field) return null;
  return { field, value: "value" in data ? data.value : undefined };
}

/** Any value but non-blank text reads as no evidence. */
function cardEvidenceText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function buildInventoryCatalogItemProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {
  /**
   * Mirrors one card evidence field. Only an actual change touches channel SKU links: the item row
   * is written first, so a link resolution holding the row waits for it or is reopened after it.
   * Reopened links are due again from the event's recorded time, like the mirror's other writes.
   */
  async function mirrorCardEvidence(
    itemId: string,
    field: CardEvidenceField,
    value: string | null,
    recordedAt: string,
  ) {
    const changed =
      field === "cardVariant"
        ? await db.query(
            `UPDATE inventory_catalog_items SET card_variant = $2
             WHERE catalog_item_id = $1 AND card_variant IS DISTINCT FROM $2::text`,
            [itemId, value],
          )
        : await db.query(
            `UPDATE inventory_catalog_items SET card_number = $2
             WHERE catalog_item_id = $1 AND card_number IS DISTINCT FROM $2::text`,
            [itemId, value],
          );
    if ((changed.rowCount ?? 0) > 0) await reopenChannelSkuLinksOnCatalogEvidenceChange(db, itemId, recordedAt);
  }

  return {
    ...buildCatalogMirrorProjectionHandlers(db, {
      tablePrefix: "inventory_catalog",
      refreshProductSchemaOnItemPublished: true,
      blueprintDraftStatusOnUpsert: false,
      optionalHandlers: { displayIdentityResolved: true },
    }),
    "catalog.catalog-item.external-product-reference-linked": async (event) => {
      const itemId = extractIdFromStreamId(event.streamId, CATALOG_ITEM_STREAM_PREFIX);
      const { providerKey, externalKey, selectedOptions } = event.data as {
        providerKey: string;
        externalKey: string;
        selectedOptions: unknown;
      };

      await db.query(
        `INSERT INTO inventory_catalog_external_product_references (
           provider_key,
           external_key,
           catalog_item_id,
           selected_options,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (provider_key, external_key) DO UPDATE SET
           catalog_item_id = EXCLUDED.catalog_item_id,
           selected_options = EXCLUDED.selected_options,
           updated_at = EXCLUDED.updated_at`,
        [
          providerKey,
          externalKey,
          itemId,
          JSON.stringify(Array.isArray(selectedOptions) ? selectedOptions : []),
          event.timing.recordedAt,
        ],
      );
    },
    "catalog.catalog-item.external-catalog-item-reference-linked": async (event) => {
      const itemId = extractIdFromStreamId(event.streamId, CATALOG_ITEM_STREAM_PREFIX);
      const { providerKey, externalKey } = event.data as {
        providerKey: string;
        externalKey: string;
      };

      await db.query(
        `INSERT INTO inventory_catalog_external_catalog_item_references (
           provider_key,
           external_key,
           catalog_item_id,
           updated_at
         ) VALUES ($1, $2, $3, $4)
         ON CONFLICT (provider_key, external_key) DO UPDATE SET
           catalog_item_id = EXCLUDED.catalog_item_id,
           updated_at = EXCLUDED.updated_at`,
        [providerKey, externalKey, itemId, event.timing.recordedAt],
      );
    },
    "catalog.catalog-item.external-product-reference-unlinked": async (event) => {
      const { providerKey, externalKey } = event.data as {
        providerKey: string;
        externalKey: string;
      };

      await db.query(
        `DELETE FROM inventory_catalog_external_product_references
         WHERE provider_key = $1
           AND external_key = $2`,
        [providerKey, externalKey],
      );
    },
    "catalog.catalog-item.external-catalog-item-reference-unlinked": async (event) => {
      const { providerKey, externalKey } = event.data as {
        providerKey: string;
        externalKey: string;
      };

      await db.query(
        `DELETE FROM inventory_catalog_external_catalog_item_references
         WHERE provider_key = $1
           AND external_key = $2`,
        [providerKey, externalKey],
      );
    },
    // Only card evidence is mirrored: the Card Variant proves the printing of an item without a
    // printing dimension, and the card number tells a channel listing for another card apart.
    "catalog.catalog-item.field-value-set": async (event) => {
      const fact = cardEvidenceFact(event.data);
      if (!fact) return;
      const itemId = extractIdFromStreamId(event.streamId, CATALOG_ITEM_STREAM_PREFIX);
      await mirrorCardEvidence(itemId, fact.field, cardEvidenceText(fact.value), event.timing.recordedAt);
    },
    "catalog.catalog-item.field-value-cleared": async (event) => {
      const fact = cardEvidenceFact(event.data);
      if (!fact) return;
      const itemId = extractIdFromStreamId(event.streamId, CATALOG_ITEM_STREAM_PREFIX);
      await mirrorCardEvidence(itemId, fact.field, null, event.timing.recordedAt);
    },
    "catalog.catalog-item.gtin-linked": async (event) => {
      const itemId = extractIdFromStreamId(event.streamId, CATALOG_ITEM_STREAM_PREFIX);
      const { gtin, productForm } = event.data as {
        gtin: string;
        productForm: string | null;
      };

      await db.query(
        `INSERT INTO inventory_catalog_gtins (
           gtin,
           catalog_item_id,
           product_form,
           updated_at
         ) VALUES ($1, $2, $3, $4)
         ON CONFLICT (gtin) DO UPDATE SET
           catalog_item_id = EXCLUDED.catalog_item_id,
           product_form = EXCLUDED.product_form,
           updated_at = EXCLUDED.updated_at`,
        [gtin, itemId, productForm, event.timing.recordedAt],
      );
    },
    "catalog.catalog-item.gtin-unlinked": async (event) => {
      const { gtin } = event.data as { gtin: string };

      await db.query(`DELETE FROM inventory_catalog_gtins WHERE gtin = $1`, [gtin]);
    },
  };
}
