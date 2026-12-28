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

export type CatalogEventPayloads = Readonly<{
  "catalog.catalog-item.blueprint-assigned": CatalogItemBlueprintAssignedPayload;
  "catalog.catalog-item.field-value-set": CatalogItemFieldValueSetPayload;
  "catalog.catalog-item.field-value-cleared": CatalogItemFieldValueClearedPayload;
}>;
