import { describe, expect, it } from "vitest";
import type {
  CatalogItemBlueprintAssignedPayload,
  CatalogItemFieldValueClearedPayload,
  CatalogItemFieldValueSetPayload,
} from "@chase-sets/event-core/public-event-payloads";
import type { ItemBlueprintAssignedEvent, ItemFieldValueClearedEvent, ItemFieldValueSetEvent } from "./domain";

type EventData<TEvent extends Readonly<{ data: unknown }>> = TEvent["data"];
type Matches<Source, Target> = [Source] extends [Target]
  ? [Exclude<keyof Source, keyof Target>, Exclude<keyof Target, keyof Source>] extends [never, never]
    ? true
    : false
  : false;

const publisherMatchesPublicPayload = {
  "catalog.catalog-item.blueprint-assigned": true satisfies Matches<
    EventData<ItemBlueprintAssignedEvent>,
    CatalogItemBlueprintAssignedPayload
  >,
  "catalog.catalog-item.field-value-set": true satisfies Matches<
    EventData<ItemFieldValueSetEvent>,
    CatalogItemFieldValueSetPayload
  >,
  "catalog.catalog-item.field-value-cleared": true satisfies Matches<
    EventData<ItemFieldValueClearedEvent>,
    CatalogItemFieldValueClearedPayload
  >,
} as const;

describe("Catalog Item public event payload contract", () => {
  it("keeps every covered publisher shape assignable with the same field names", () => {
    expect(Object.values(publisherMatchesPublicPayload).every(Boolean)).toBe(true);
  });
});
