import type { Branded } from "./brand";

export type IsoUtcTimestamp = Branded<string, "IsoUtcTimestamp">;

// Accepts: 2026-02-23T21:26:00.123Z  (or without fractional seconds if you want)
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export function parseIsoUtcTimestamp(s: string): IsoUtcTimestamp {
  if (!ISO_UTC_RE.test(s)) throw new Error("Not ISO-8601 UTC (Z) format");
  const t = Date.parse(s);
  if (Number.isNaN(t)) throw new Error("Invalid date");
  return s as IsoUtcTimestamp;
}

// Safe constructors
export function nowIsoUtcTimestamp(): IsoUtcTimestamp {
  return new Date().toISOString() as IsoUtcTimestamp; // always canonical UTC ISO
}

export function isoUtcFromDate(d: Date): IsoUtcTimestamp {
  return d.toISOString() as IsoUtcTimestamp;
}

const ISO_INSTANT_RE =
  /^(\d{4}-\d{2}-\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-](?:0\d|1[0-5]):?[0-5]\d)?)?$/i;

/** A day that exists, as `YYYY-MM-DD`. `Date.parse` alone rolls February 30 over to March 2. */
export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return false;
  const day = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === value;
}

/**
 * An ISO 8601 date or time that both `Date.parse` and a `timestamptz` column read, as the same moment.
 * Use it before a time from outside is recorded in an event: `Date.parse` also takes text such as
 * "2026" or February 30, which PostgreSQL refuses, and an event cannot be corrected afterwards.
 * A value without a zone counts as UTC. Do not use it to read events that are already stored.
 */
export function isIsoInstant(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const day = ISO_INSTANT_RE.exec(value)?.[1];
  return day !== undefined && isCalendarDate(day) && !Number.isNaN(Date.parse(value));
}
