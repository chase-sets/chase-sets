import { describe, expect, it } from "vitest";
import { isCalendarDate, isIsoInstant } from "./iso-utc-timestamp";

describe("isIsoInstant", () => {
  it.each([
    "2026-11-02T15:00:00Z",
    "2026-11-02T15:00:00.000Z",
    "2026-11-02T15:00:00.123456789Z",
    "2026-11-02T15:00Z",
    "2026-11-02T15:00:00",
    "2026-11-02",
    "2028-02-29",
    "2026-11-02 15:00:00+00:00",
    "2030-01-01T00:00:00+02:00",
    "2030-01-01T00:00:00-0530",
    "2030-01-01T00:00:00+15:59",
  ])("accepts %s", (value) => {
    expect(isIsoInstant(value)).toBe(true);
  });

  it.each([
    "2026-02-30T00:00:00Z",
    "2023-02-29",
    "2026-13-01",
    "2026",
    "2026-01",
    "0",
    "",
    "Feb 30 2026",
    "January 5, 2026",
    "2026-11-02T25:00:00Z",
    "2026-11-02T15:00:60Z",
    "2026-11-02T15:00:00+16:00",
    "2026-11-02T15:00:00+05",
    "0000-01-01T00:00:00Z",
    "0026-12-28T00:00:00Z",
    "+010000-01-01T00:00:00Z",
    "-000001-01-01T00:00:00Z",
    " 2026-11-02T15:00:00Z",
    "2026-11-02T15:00:00Z\n",
    20261102,
    null,
    undefined,
  ])("refuses %j", (value) => {
    expect(isIsoInstant(value)).toBe(false);
  });
});

describe("isCalendarDate", () => {
  it("accepts only a day that exists", () => {
    expect(["2026-11-02", "2028-02-29"].every(isCalendarDate)).toBe(true);
    expect(
      ["2026-02-30", "2027-02-29", "2026-11-31", "2026-11-02T00:00:00Z", "2026", "0000-01-01", "0026-12-28"].some(
        isCalendarDate,
      ),
    ).toBe(false);
  });
});
