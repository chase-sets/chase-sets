import { describe, expect, it } from "vitest";
import {
  emptyScrydexUsageAuthority,
  foldScrydexUsage,
  scrydexUsageAuthoritySchema,
  scrydexUsageAuthorityView,
  type ScrydexUsageObservation,
} from "./scrydex-usage-authority";
import sharedCases from "../read-model/count-quote-backend/tests/usage-authority-cases.json";

const t = (second: number) => new Date(Date.UTC(2026, 11, 15, 12, 0, second)).toISOString();
const current = { startsAt: "2026-12-01T00:00:00.000Z", endsAt: "2027-01-01T00:00:00.000Z", overageCreditsConsumed: 0 };
const previous = {
  startsAt: "2026-11-01T00:00:00.000Z",
  endsAt: "2026-12-01T00:00:00.000Z",
  overageCreditsConsumed: 0,
};
const checked = (
  second: number,
  remainingCredits: number,
  totalCredits = 123,
  billingPeriod: ScrydexUsageObservation["billingPeriod"] = current,
): ScrydexUsageObservation => ({
  attemptState: "checked",
  remainingCredits,
  totalCredits,
  observedAt: t(second),
  billingPeriod,
});
const failed: ScrydexUsageObservation = {
  attemptState: "unavailable",
  remainingCredits: null,
  totalCredits: null,
  observedAt: null,
};
type Step = readonly [ScrydexUsageObservation, number];
const fold = (...steps: Step[]) =>
  steps.reduce(
    (held, [observation, second]) => foldScrydexUsage(held, observation, t(second)),
    emptyScrydexUsageAuthority,
  );
const view = (...steps: Step[]) => scrydexUsageAuthorityView(fold(...steps));

describe("Scrydex usage authority", () => {
  it("is closed with no checked observation", () => {
    expect(scrydexUsageAuthorityView(null)).toMatchObject({ open: false, balance: null });
    expect(view([failed, 1])).toMatchObject({ open: false, balance: null });
  });

  it("is independent of observation order and replica stamps within a period", () => {
    const steps: Step[] = [
      [checked(1, 123), 1],
      [checked(3, 0), 3],
      [checked(2, 123), 2],
    ];
    const forward = view(...steps);
    expect(forward).toMatchObject({ open: true, balance: 0 });
    expect(view(...[...steps].reverse()).fingerprint).toBe(forward.fingerprint);
  });

  it("keeps the fingerprint for newer equivalent evidence and changes it for adverse evidence", () => {
    const base = view([checked(1, 100), 1]);
    expect(view([checked(1, 100), 1], [checked(9, 100), 9]).fingerprint).toBe(base.fingerprint);
    expect(view([checked(1, 100), 1], [checked(0, 99), 0]).fingerprint).not.toBe(base.fingerprint);
  });

  it("holds the lowest allowance against the highest consumption", () => {
    expect(view([checked(1, 100, 1_000), 1], [checked(2, 49_000, 50_000), 2])).toMatchObject({ balance: 0 });
    expect(view([checked(1, 49_000, 50_000), 1], [checked(2, 0, 1_000), 2])).toMatchObject({ balance: 0 });
    expect(view([checked(1, 1_000, 50_000), 1], [checked(2, 0, 100), 2])).toMatchObject({ open: true, balance: null });
  });

  it("leaves zero after any overage in the period", () => {
    expect(
      view([checked(2, 123, 123, { ...current, overageCreditsConsumed: 9 }), 2], [checked(3, 123), 3]),
    ).toMatchObject({ open: true, balance: 0 });
  });

  it("holds overage the adapter reports without an allowance", () => {
    // Scrydex omits the allowance once overage starts: consumed plus remaining no longer equals it.
    const overage = (second: number): ScrydexUsageObservation => ({
      ...checked(second, 0, 123, { ...current, overageCreditsConsumed: 9 }),
      totalCredits: null,
    });
    // Incomplete, so it closes authority, but its overage is kept.
    const held = fold([checked(1, 123), 1], [overage(2), 2]);
    expect(held).toMatchObject({ overage: 9, allowance: 123, remaining: 0, checkedAt: t(1), failedAt: t(2) });
    const before = view([checked(1, 123), 1]);
    expect(scrydexUsageAuthorityView(held)).toMatchObject({ open: false, balance: null });
    expect(scrydexUsageAuthorityView(held).fingerprint).not.toBe(before.fingerprint);
    // A later complete check reopens, still at zero.
    expect(view([checked(1, 123), 1], [overage(2), 2], [checked(3, 123), 3])).toMatchObject({ open: true, balance: 0 });
    // Even stamped before the healthy read, and even with nothing else retained.
    expect(view([checked(5, 123), 5], [overage(1), 1])).toMatchObject({ open: true, balance: 0 });
    expect(view([overage(1), 1])).toMatchObject({ open: false, balance: null });
  });

  it("resets only for a successor period and merges an overlapping one", () => {
    const shifted = { ...current, startsAt: "2026-12-01T00:00:00.001Z" };
    expect(view([checked(1, 0), 1], [checked(2, 50_000, 50_000, shifted), 2])).toMatchObject({ balance: 0 });
    const early = { ...previous, endsAt: "2026-12-01T00:00:00.001Z" };
    expect(view([checked(1, 0), 1], [checked(2, 50_000, 50_000, early), 2])).toMatchObject({ balance: 0 });
    expect(fold([checked(1, 0), 1], [checked(2, 50_000, 50_000, early), 2]).period).toEqual({
      startsAt: current.startsAt,
      endsAt: early.endsAt,
    });
    const next = { startsAt: current.endsAt, endsAt: "2027-02-01T00:00:00.000Z", overageCreditsConsumed: 0 };
    expect(view([checked(1, 0), 1], [checked(2, 50_000, 50_000, next), 2])).toMatchObject({ balance: 50_000 });
  });

  it("closes on a failure until a strictly newer check", () => {
    expect(view([checked(1, 123), 1], [failed, 5], [checked(4, 123), 4])).toMatchObject({ open: false });
    expect(view([checked(1, 123), 1], [failed, 5], [checked(5, 123), 5])).toMatchObject({ open: false });
    expect(view([checked(1, 123), 1], [failed, 5], [checked(6, 100), 6])).toMatchObject({ open: true, balance: 100 });
    const closed = view([checked(1, 123), 1], [failed, 5]);
    expect(closed.fingerprint).not.toBe(view([checked(1, 123), 1]).fingerprint);
  });

  it("keeps a failure closed through an incomplete check", () => {
    const noAllowance = (second: number, remaining: number): ScrydexUsageObservation => ({
      ...checked(second, remaining),
      totalCredits: null,
    });
    expect(view([checked(1, 123), 1], [failed, 5], [noAllowance(6, 123), 6])).toMatchObject({ open: false });
    expect(view([checked(1, 123), 1], [failed, 5], [checked(6, 123, 123, null), 6])).toMatchObject({ open: false });
    expect(view([checked(1, 123), 1], [failed, 5], [{ ...checked(6, 123), remainingCredits: null }, 6])).toMatchObject({
      open: false,
    });
  });

  it("keeps adverse evidence from an incomplete check", () => {
    const lower: ScrydexUsageObservation = { ...checked(2, 50), totalCredits: null };
    expect(view([checked(1, 123), 1], [lower, 2], [checked(3, 123), 3])).toMatchObject({ open: true, balance: 50 });
    expect(view([checked(1, 123), 1], [checked(2, 123, 123, null), 2], [checked(3, 123), 3])).toMatchObject({
      open: true,
      balance: 123,
    });
  });

  it("never brings a reset forward when an overlap shortens the period", () => {
    const short = { ...previous, endsAt: "2026-11-20T00:00:00.000Z" };
    const fromShort = { startsAt: short.endsAt, endsAt: "2026-12-20T00:00:00.000Z", overageCreditsConsumed: 0 };
    const exhausted: Step[] = [
      [checked(1, 0, 123, previous), 1],
      [checked(2, 0, 123, short), 2],
    ];
    expect(fold(...exhausted)).toMatchObject({ period: { endsAt: short.endsAt }, resetsAt: previous.endsAt });
    expect(view(...exhausted, [checked(3, 50_000, 50_000, fromShort), 3])).toMatchObject({ balance: 0 });
    // The overlapping report extended the latest end to Dec 20, so Dec 1 is still held.
    const merged: Step[] = [...exhausted, [checked(3, 50_000, 50_000, fromShort), 3]];
    expect(view(...merged, [checked(4, 50_000, 50_000), 4])).toMatchObject({ open: true, balance: 0 });
    const successor = { startsAt: fromShort.endsAt, endsAt: "2027-01-20T00:00:00.000Z", overageCreditsConsumed: 0 };
    expect(view(...merged, [checked(4, 50_000, 50_000, successor), 4])).toMatchObject({ open: true, balance: 50_000 });
  });

  it("counts reported consumption from a read missing the remaining balance", () => {
    const consumedOnly = (second: number): ScrydexUsageObservation => ({
      ...checked(second, 0, 50_000),
      remainingCredits: null,
      totalCredits: null,
      usedCredits: 50_000,
    });
    const healthy = (second: number) => checked(second, 123, 50_000);
    const before = view([healthy(2), 2]);
    expect(before).toMatchObject({ open: true, balance: 123 });
    // Stamped before the healthy read: authority stays open, at no headroom.
    const older = view([healthy(2), 2], [consumedOnly(1), 1]);
    expect(older).toMatchObject({ open: true, balance: 0 });
    expect(older.fingerprint).not.toBe(before.fingerprint);
    // Stamped after: closed, and a later clean read with stale values reopens at zero.
    expect(view([healthy(2), 2], [consumedOnly(3), 3])).toMatchObject({ open: false });
    expect(view([healthy(2), 2], [consumedOnly(3), 3], [healthy(4), 4])).toMatchObject({ open: true, balance: 0 });
  });

  it("treats an inconsistent check as a failure", () => {
    expect(view([checked(1, 50), 1], [checked(2, 200, 100), 2])).toMatchObject({ open: false });
    expect(view([checked(1, 50), 1], [{ ...checked(2, 10), observedAt: null }, 2])).toMatchObject({ open: false });
  });

  it("resets for a later period, ignores an earlier one, and holds periodless checks to the latest", () => {
    const reset = view([checked(1, 0, 123, previous), 1], [checked(2, 123), 2]);
    expect(reset).toMatchObject({ open: true, balance: 123 });
    expect(view([checked(1, 0, 123, previous), 1], [checked(2, 123), 2], [checked(3, 0, 123, previous), 3])).toEqual(
      reset,
    );
    expect(
      fold([checked(1, 0), 1], [checked(2, 123, 123, null), 2], [checked(3, 123, 123, previous), 3]),
    ).toMatchObject({ period: { startsAt: current.startsAt }, remaining: 0, failedAt: t(2) });
    // Periodless evidence before any period is known stays held once the period is learned.
    // It is incomplete, so only the later complete check opens authority.
    expect(view([checked(1, 0, 123, null), 1], [checked(2, 123), 2])).toMatchObject({ balance: 0 });
  });

  it("carries a failure across a period change", () => {
    expect(view([checked(1, 0, 123, previous), 1], [failed, 5], [checked(4, 123), 4])).toMatchObject({ open: false });
    expect(view([checked(1, 0, 123, previous), 1], [failed, 5], [checked(6, 123), 6])).toMatchObject({
      open: true,
      balance: 123,
    });
  });

  it("round-trips through its retained schema", () => {
    const held = fold([checked(1, 100), 1], [failed, 2]);
    expect(scrydexUsageAuthoritySchema.parse(JSON.parse(JSON.stringify(held)))).toEqual(held);
  });
});

describe("the cases shared with the native count quote backend", () => {
  it("starts from the shared empty authority and closed view", () => {
    expect(emptyScrydexUsageAuthority).toEqual(sharedCases.initial);
    expect(scrydexUsageAuthorityView(null)).toEqual(sharedCases.closedNull);
  });

  it.each(sharedCases.cases)("folds $name as the native port does", ({ steps, authority, view }) => {
    const folded = steps.reduce(
      (held, { observation, attemptedAt }) =>
        foldScrydexUsage(held, observation as ScrydexUsageObservation, attemptedAt),
      emptyScrydexUsageAuthority,
    );
    expect(folded).toEqual(authority);
    expect(scrydexUsageAuthoritySchema.parse(folded)).toEqual(authority);
    expect(scrydexUsageAuthorityView(folded)).toEqual(view);
  });
});
