// Catalog-owned public event payloads: the Catalog Item facts other contexts read through this map.
import type { JsonValue } from "../../primitives/json";

export type CatalogItemBlueprintAssignedPayload = Readonly<{
  blueprintId: string;
}>;

export type CatalogItemFieldValueSetPayload = Readonly<{
  fieldId: string;
  /** The Field's definition decides its shape. */
  value: JsonValue;
}>;

export type CatalogItemFieldValueClearedPayload = Readonly<{
  fieldId: string;
}>;

/** A picture in Catalog's own storage. Where it came from is for Catalog alone. */
export type CatalogReferencePicturePayload = Readonly<{
  url: string;
  width: number;
  height: number;
  sourceUrl: string;
  sourceHash: string;
}>;

/** Always holds both pictures. Null is none. */
export type CatalogReferenceArtworkSetPayload = Readonly<{
  referenceRecordId: string;
  logo: CatalogReferencePicturePayload | null;
  symbol: CatalogReferencePicturePayload | null;
}>;

export type CatalogEventPayloads = Readonly<{
  "catalog.catalog-item.blueprint-assigned": CatalogItemBlueprintAssignedPayload;
  "catalog.catalog-item.field-value-set": CatalogItemFieldValueSetPayload;
  "catalog.catalog-item.field-value-cleared": CatalogItemFieldValueClearedPayload;
  "catalog.reference-artwork.set": CatalogReferenceArtworkSetPayload;
}>;
