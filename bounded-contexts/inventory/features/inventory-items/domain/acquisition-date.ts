/** The earliest purchase date Inventory accepts. Anything older is a typing mistake, such as year 0026 for 2026. */
export const EARLIEST_ACQUISITION_AT = "1900-01-01T00:00:00Z";

/** Why a well-formed purchase instant cannot be right, in words the seller can act on, or null when it can. */
export function acquisitionDateRefusal(occurredAt: string, now: string): string | null {
  const instant = Date.parse(occurredAt);
  if (instant < Date.parse(EARLIEST_ACQUISITION_AT)) return "Purchase date is before 1900. Check the year.";
  // Date.parse rolls February 30 over into March, and the database refuses it.
  const [year, month, day] = occurredAt.slice(0, 10).split("-").map(Number);
  if (new Date(Date.UTC(year!, month! - 1, day)).toISOString().slice(0, 10) !== occurredAt.slice(0, 10)) {
    return "Purchase date isn't a real date. Check the day and month.";
  }
  // PostgreSQL has no offset of 16 hours or more; JavaScript reads them up to 23:59.
  if (Number(/[+-](\d{2}):\d{2}$/.exec(occurredAt)?.[1] ?? 0) > 15) {
    return "Purchase date has a time zone that doesn't exist. Check the end of the date.";
  }
  if (instant > Date.parse(now)) return "Purchase date is in the future. Check the date.";
  return null;
}
