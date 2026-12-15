import { z } from "zod";
import { countFingerprint } from "./count-acquisition";

const credits = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const instant = z.iso.datetime({ offset: true });

/**
 * The most conservative view of every checked Scrydex usage observation retained
 * for the latest known billing period: the lowest allowance and remaining balance,
 * and the highest consumption and overage. Each API replica stamps its own reads
 * with its own clock, so observation order is not provider order and never decides
 * which balance is true; within a period usage only grows, so the conservative
 * aggregate is order-free. A period counts as a new one only when it starts at or
 * after the held period's end; an overlapping period merges into the held one and
 * never resets it, and a period that ends by the held start is ignored. A row
 * without a period counts toward the latest known one. Overage is held whether or
 * not the read reported an allowance (Scrydex omits it once overage starts). A
 * failed usage read newer than the newest checked one closes authority until a
 * checked read strictly newer than that failure.
 */
export const scrydexUsageAuthoritySchema = z
  .object({
    period: z.object({ startsAt: instant, endsAt: instant }).strict().nullable(),
    allowance: credits.nullable(),
    remaining: credits.nullable(),
    consumed: credits.nullable(),
    overage: credits,
    checkedAt: instant.nullable(),
    failedAt: instant.nullable(),
  })
  .strict();
export type ScrydexUsageAuthority = z.infer<typeof scrydexUsageAuthoritySchema>;
export type ScrydexUsageObservation = Readonly<{
  attemptState: "checked" | "unavailable" | "not-configured";
  remainingCredits: number | null;
  totalCredits: number | null;
  observedAt: string | null;
  billingPeriod?: Readonly<{ startsAt: string; endsAt: string; overageCreditsConsumed: number }> | null;
}>;

export const emptyScrydexUsageAuthority: ScrydexUsageAuthority = {
  period: null,
  allowance: null,
  remaining: null,
  consumed: null,
  overage: 0,
  checkedAt: null,
  failedAt: null,
};

const newest = (held: string | null, next: string) =>
  held === null || Date.parse(next) > Date.parse(held) ? next : held;
const least = (held: number | null, next: number) => (held === null ? next : Math.min(held, next));
const most = (held: number | null, next: number) => (held === null ? next : Math.max(held, next));

/**
 * Folds one retained observation into the authority. `attemptedAt` dates a failed
 * read: a failure's own `observedAt` is the last successful read, not the failure.
 */
export function foldScrydexUsage(
  held: ScrydexUsageAuthority,
  observation: ScrydexUsageObservation,
  attemptedAt: string,
): ScrydexUsageAuthority {
  const { remainingCredits: remaining, totalCredits: allowance, observedAt } = observation;
  if (
    observation.attemptState !== "checked" ||
    observedAt === null ||
    remaining === null ||
    (allowance !== null && remaining > allowance)
  )
    return { ...held, failedAt: newest(held.failedAt, attemptedAt) };
  const period = observation.billingPeriod ?? null;
  const overage = period?.overageCreditsConsumed ?? 0;
  const consumed = allowance === null ? null : allowance - remaining;
  if (period && held.period) {
    if (Date.parse(period.endsAt) <= Date.parse(held.period.startsAt)) return held;
    if (Date.parse(period.startsAt) >= Date.parse(held.period.endsAt))
      return {
        period: { startsAt: period.startsAt, endsAt: period.endsAt },
        allowance,
        remaining,
        consumed,
        overage,
        checkedAt: observedAt,
        failedAt: held.failedAt,
      };
  }
  // The same or an overlapping period, or the first period learned for periodless
  // evidence. The held start stays and the earlier reported end is the conservative one.
  const merged = held.period
    ? period && Date.parse(period.endsAt) < Date.parse(held.period.endsAt)
      ? { startsAt: held.period.startsAt, endsAt: period.endsAt }
      : held.period
    : period && { startsAt: period.startsAt, endsAt: period.endsAt };
  return {
    period: merged,
    allowance: allowance === null ? held.allowance : least(held.allowance, allowance),
    remaining: least(held.remaining, remaining),
    consumed: consumed === null ? held.consumed : most(held.consumed, consumed),
    overage: Math.max(held.overage, overage),
    checkedAt: newest(held.checkedAt, observedAt),
    failedAt: held.failedAt,
  };
}

/**
 * Whether authority is open, the balance it allows, and a fingerprint of the
 * conservative aggregate. The fingerprint carries no timestamps, so newer
 * equivalent evidence keeps a quote, while any change in the aggregate or in
 * open/closed state changes it. Contradictory evidence (more consumed than the
 * lowest allowance) leaves no balance; any overage leaves zero.
 */
export function scrydexUsageAuthorityView(held: ScrydexUsageAuthority | null) {
  const open =
    held !== null &&
    held.checkedAt !== null &&
    (held.failedAt === null || Date.parse(held.checkedAt) > Date.parse(held.failedAt));
  // Any overage stops paid spend for the period, whatever else was reported.
  const bound =
    held?.allowance == null || held.remaining === null || held.consumed === null
      ? null
      : Math.min(held.remaining, held.allowance - held.consumed);
  const balance = held && held.overage > 0 ? 0 : bound === null || bound < 0 ? null : bound;
  return {
    open,
    balance: open ? balance : null,
    fingerprint: countFingerprint(
      held && {
        period: held.period,
        allowance: held.allowance,
        remaining: held.remaining,
        consumed: held.consumed,
        overage: held.overage,
        open,
      },
    ),
  };
}
