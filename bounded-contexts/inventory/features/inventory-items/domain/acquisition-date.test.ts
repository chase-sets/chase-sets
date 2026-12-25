import { describe, expect, it } from "vitest";
import { acquisitionDateRefusal, EARLIEST_ACQUISITION_AT } from "./acquisition-date";

const now = "2026-09-07T06:00:00Z";

describe("purchase date", () => {
  it.each([
    EARLIEST_ACQUISITION_AT,
    "1999-01-09T00:00:00Z",
    "2024-02-29T12:00:00-05:00",
    "2026-09-07T01:00:00-05:00",
    "2026-09-01T00:00:00+14:00",
    "2026-09-01T00:00:00-15:59",
    now,
  ])("accepts %s", (occurredAt) => {
    expect(acquisitionDateRefusal(occurredAt, now)).toBeNull();
  });

  it.each([
    ["0000-01-01T00:00:00Z", /before 1900/],
    ["0005-12-25T00:00:00Z", /before 1900/],
    ["0026-08-01T00:00:00Z", /before 1900/],
    ["1899-12-31T23:59:59Z", /before 1900/],
    ["2026-02-30T00:00:00Z", /isn't a real date/],
    ["2025-02-29T00:00:00Z", /isn't a real date/],
    ["2026-09-01T00:00:00+16:00", /time zone that doesn't exist/],
    ["2026-09-01T00:00:00-23:59", /time zone that doesn't exist/],
    ["2026-09-07T06:00:01Z", /in the future/],
  ])("refuses %s", (occurredAt, reason) => {
    expect(acquisitionDateRefusal(occurredAt, now)).toMatch(reason);
  });
});
