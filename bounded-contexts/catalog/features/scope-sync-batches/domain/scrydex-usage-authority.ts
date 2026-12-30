import { z } from "zod";
import { countFingerprint } from "./count-acquisition";

const credits = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const instant = z.iso.datetime({ offset: true });

/**
 * The most conservative view of every Scrydex usage response retained for the
 * latest known billing period: the lowest allowance and remaining balance, and the
 * highest consumption and overage. Each API replica stamps its own reads with its
 * own clock, so observation order is not provider order and never decides which
 * balance is true; within a period usage only grows, so the aggregate is order-free.
 *
 * Adverse evidence (any overage, a lower remaining balance or allowance, more
 * consumption, whether reported or derived) is kept from every checked response,
 * complete or not. Only a
 * complete response (allowance, remaining and the period with its overage, with
 * remaining within the allowance) counts as a check that can reopen authority; a
 * failed or incomplete one is a failure at its attempt time, and authority stays
 * closed until a complete check strictly newer than the latest failure.
 *
 * A period counts as new only when it starts at or after `resetsAt`, the latest end
 * ever reported for the held period, which never shrinks. An overlapping period
 * merges into the held one (whose `endsAt` keeps the earliest reported end for the
 * period gate), a period that ends by the held start is ignored, and a response
 * without a period counts toward the latest known one.
 */
export const scrydexUsageAuthoritySchema = z
  .object({
    period: z.object({ startsAt: instant, endsAt: instant }).strict().nullable(),
    resetsAt: instant.nullable(),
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
  /** Consumption the provider reported, which may include overage. */
  usedCredits?: number | null;
  observedAt: string | null;
  billingPeriod?: Readonly<{ startsAt: string; endsAt: string; overageCreditsConsumed: number }> | null;
}>;

export const emptyScrydexUsageAuthority: ScrydexUsageAuthority = {
  period: null,
  resetsAt: null,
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

const later = (held: string | null, next: string | undefined) =>
  next === undefined ? held : held === null ? next : newest(held, next);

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
  // A failed read carries only the last success's values, which are not new evidence.
  if (observation.attemptState !== "checked" || observedAt === null)
    return { ...held, failedAt: newest(held.failedAt, attemptedAt) };
  const period = observation.billingPeriod ?? null;
  const consistent = remaining !== null && allowance !== null && remaining <= allowance;
  const complete = consistent && period !== null;
  // Reported consumption counts whenever present, whatever else the read omitted.
  const reported = observation.usedCredits ?? null;
  const derived = consistent ? allowance - remaining : null;
  const consumed = reported === null ? derived : derived === null ? reported : Math.max(reported, derived);
  const overage = period?.overageCreditsConsumed ?? 0;
  const failedAt = complete ? held.failedAt : newest(held.failedAt, attemptedAt);
  if (period && held.period) {
    if (Date.parse(period.endsAt) <= Date.parse(held.period.startsAt)) return { ...held, failedAt };
    if (Date.parse(period.startsAt) >= Date.parse(held.resetsAt ?? held.period.endsAt))
      return {
        period: { startsAt: period.startsAt, endsAt: period.endsAt },
        resetsAt: period.endsAt,
        allowance,
        remaining,
        consumed,
        overage,
        checkedAt: complete ? observedAt : null,
        failedAt,
      };
  }
  // The same or an overlapping period, or the first period learned for periodless
  // evidence. The held start stays; the gate's end is the earliest reported, while
  // `resetsAt` keeps the latest so an overlap never brings a reset forward.
  const merged = held.period
    ? period && Date.parse(period.endsAt) < Date.parse(held.period.endsAt)
      ? { startsAt: held.period.startsAt, endsAt: period.endsAt }
      : held.period
    : period && { startsAt: period.startsAt, endsAt: period.endsAt };
  return {
    period: merged,
    resetsAt: later(held.resetsAt, period?.endsAt),
    allowance: allowance === null ? held.allowance : least(held.allowance, allowance),
    remaining: remaining === null ? held.remaining : least(held.remaining, remaining),
    consumed: consumed === null ? held.consumed : most(held.consumed, consumed),
    overage: Math.max(held.overage, overage),
    checkedAt: complete ? newest(held.checkedAt, observedAt) : held.checkedAt,
    failedAt,
  };
}

/** The balance the evidence allows: zero after any overage, null when it is missing or contradicts itself. */
export function scrydexUsageBalance(held: ScrydexUsageAuthority | null): number | null {
  // Any overage stops paid spend for the period, whatever else was reported.
  if (held && held.overage > 0) return 0;
  if (held?.allowance == null || held.remaining === null || held.consumed === null) return null;
  const bound = Math.min(held.remaining, held.allowance - held.consumed);
  return bound < 0 ? null : bound;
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
  return {
    open,
    balance: open ? scrydexUsageBalance(held) : null,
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
