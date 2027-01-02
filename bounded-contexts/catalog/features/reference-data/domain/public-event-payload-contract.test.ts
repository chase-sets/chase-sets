import { describe, expect, it } from "vitest";
import type {
  CatalogReferenceRecordCreatedPayload,
  CatalogReferenceRecordRevisedPayload,
  CatalogReferenceRecordStatusPayload,
} from "@chase-sets/event-core/public-event-payloads";
import type {
  ReferenceRecordArchivedEvent,
  ReferenceRecordCreatedEvent,
  ReferenceRecordDeprecatedEvent,
  ReferenceRecordPublishedEvent,
  ReferenceRecordRevisedEvent,
} from "./domain";

type EventData<TEvent extends Readonly<{ data: unknown }>> = TEvent["data"];
type Matches<Source, Target> = [Source] extends [Target]
  ? [Exclude<keyof Source, keyof Target>, Exclude<keyof Target, keyof Source>] extends [never, never]
    ? true
    : false
  : false;

const publisherMatchesPublicPayload = {
  "catalog.reference-record.created": true satisfies Matches<
    EventData<ReferenceRecordCreatedEvent>,
    CatalogReferenceRecordCreatedPayload
  >,
  "catalog.reference-record.revised": true satisfies Matches<
    EventData<ReferenceRecordRevisedEvent>,
    CatalogReferenceRecordRevisedPayload
  >,
  "catalog.reference-record.published": true satisfies Matches<
    EventData<ReferenceRecordPublishedEvent>,
    CatalogReferenceRecordStatusPayload
  >,
  "catalog.reference-record.deprecated": true satisfies Matches<
    EventData<ReferenceRecordDeprecatedEvent>,
    CatalogReferenceRecordStatusPayload
  >,
  "catalog.reference-record.archived": true satisfies Matches<
    EventData<ReferenceRecordArchivedEvent>,
    CatalogReferenceRecordStatusPayload
  >,
} as const;

describe("reference record public event payload contract", () => {
  it("keeps every covered publisher shape assignable with the same field names", () => {
    expect(Object.values(publisherMatchesPublicPayload).every(Boolean)).toBe(true);
  });
});
