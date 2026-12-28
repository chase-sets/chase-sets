// Catalog-owned public event payloads: the Catalog Item facts other contexts read through this map.

export type CatalogItemBlueprintAssignedPayload = Readonly<{
  blueprintId: string;
}>;

export type CatalogItemFieldValueSetPayload = Readonly<{
  fieldId: string;
  /** Any JSON value; the Field's definition decides its shape. */
  value: unknown;
}>;

export type CatalogItemFieldValueClearedPayload = Readonly<{
  fieldId: string;
}>;

export type CatalogEventPayloads = Readonly<{
  "catalog.catalog-item.blueprint-assigned": CatalogItemBlueprintAssignedPayload;
  "catalog.catalog-item.field-value-set": CatalogItemFieldValueSetPayload;
  "catalog.catalog-item.field-value-cleared": CatalogItemFieldValueClearedPayload;
}>;
