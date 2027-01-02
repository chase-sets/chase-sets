// Catalog-owned public event payloads: the Catalog Item and reference record facts other contexts read through this map.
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

type LocalizedTextPayload = Readonly<{
  defaultLocale: "en";
  values: Readonly<Record<string, string>>;
}>;

export type CatalogReferenceRecordRevisedPayload = Readonly<{
  /** The kind of record. A revision can change it, and the record keeps its status. */
  typeKey: string;
  key: string;
  name: LocalizedTextPayload;
  description: LocalizedTextPayload;
  attributes: Readonly<Record<string, JsonValue>>;
  relationships: readonly Readonly<{ relationshipType: string; referenceId: string }>[];
}>;

export type CatalogReferenceRecordCreatedPayload = Readonly<{ referenceRecordId: string }> &
  CatalogReferenceRecordRevisedPayload;

export type CatalogReferenceRecordStatusPayload = Readonly<Record<string, never>>;

export type CatalogEventPayloads = Readonly<{
  "catalog.catalog-item.blueprint-assigned": CatalogItemBlueprintAssignedPayload;
  "catalog.catalog-item.field-value-set": CatalogItemFieldValueSetPayload;
  "catalog.catalog-item.field-value-cleared": CatalogItemFieldValueClearedPayload;
  "catalog.reference-record.created": CatalogReferenceRecordCreatedPayload;
  "catalog.reference-record.revised": CatalogReferenceRecordRevisedPayload;
  "catalog.reference-record.published": CatalogReferenceRecordStatusPayload;
  "catalog.reference-record.deprecated": CatalogReferenceRecordStatusPayload;
  "catalog.reference-record.archived": CatalogReferenceRecordStatusPayload;
}>;
