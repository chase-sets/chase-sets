import { expect } from "vitest";
import type { StoredEvent } from "@chase-sets/event-core/storage";

export function expectSourceEvent(
  event: StoredEvent | undefined,
  expected: Pick<StoredEvent, "eventType" | "payload" | "tenantId" | "performedByUserId" | "forAccountId">,
) {
  expect(event).toBeDefined();
  expect(event).toMatchObject(expected);
  expect(event!.payload).toEqual(expected.payload);
  expect(event!.eventId).toEqual(expect.any(String));
  expect(event!.recordedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  expect(Number.isNaN(Date.parse(event!.recordedAt))).toBe(false);
}
