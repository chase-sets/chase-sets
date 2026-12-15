import { z } from "zod";
import { countFingerprint } from "./count-acquisition";

const credits = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const instant = z.iso.datetime({ offset: true });

/**
 * The most conservative view of every checked Scrydex usage observation retained
 * for the latest known billing period: the lowest allowance and remaining balance,
 * and the highest consumption and overage. Each API replica stamps its own cached
 * observation with its own clock, so observation order is not provider order and
 * never decides which balance is true. A row from an earlier period never counts;
 * a row without a period counts toward the latest known one. A failed usage read
 * newer than the newest checked one closes authority until a checked read strictly
 * newer than that failure.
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
    allowance === null ||
    remaining > allowance
  )
    return { ...held, failedAt: newest(held.failedAt, attemptedAt) };
  const period = observation.billingPeriod ?? null;
  const overage = period?.overageCreditsConsumed ?? 0;
  if (period && held.period) {
    const start = Date.parse(period.startsAt);
    const heldStart = Date.parse(held.period.startsAt);
    if (start < heldStart) return held;
    if (start > heldStart)
      return {
        period: { startsAt: period.startsAt, endsAt: period.endsAt },
        allowance,
        remaining,
        consumed: allowance - remaining,
        overage,
        checkedAt: observedAt,
        failedAt: held.failedAt,
      };
  }
  // The same period, or the first period learned for periodless evidence. An
  // earlier reported end is the more conservative one.
  const merged = held.period
    ? period && Date.parse(period.endsAt) < Date.parse(held.period.endsAt)
      ? { startsAt: held.period.startsAt, endsAt: period.endsAt }
      : held.period
    : period && { startsAt: period.startsAt, endsAt: period.endsAt };
  return {
    period: merged,
    allowance: least(held.allowance, allowance),
    remaining: least(held.remaining, remaining),
    consumed: most(held.consumed, allowance - remaining),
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
  const bound =
    held?.allowance == null || held.remaining === null || held.consumed === null
      ? null
      : Math.min(held.remaining, held.allowance - held.consumed);
  const balance = bound === null || bound < 0 ? null : held!.overage > 0 ? 0 : bound;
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
