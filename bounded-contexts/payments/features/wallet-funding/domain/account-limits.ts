import { compareMoney } from "../../../support/runtime-support/common";

/** How an account pays when it adds money. A new one needs its own entry in `spendWaitHours`. */
export type WalletFundingMethod = "card" | "bank-account";

/** How long added money waits before a purchase can use it. */
export type WalletFundingSpendWait = Readonly<{ newAccount: number; established: number }>;

/** What limits an account's added money beside the limits every payment has. */
export type WalletFundingAccountLimits = Readonly<{
  /** The most unspent added money an account may hold, payments under way included. */
  maximumBalanceAmount: string;
  /** How many days after it was created an account counts as new. Zero means none ever does. */
  newAccountDays: number;
  newAccountMaximumAmount: string;
  newAccountRollingThirtyDayMaximumAmount: string;
  spendWaitHours: Readonly<Record<WalletFundingMethod, WalletFundingSpendWait>>;
}>;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** When an account stops counting as new, or null when nobody can say when it was created. */
export function newAccountUntil(limits: WalletFundingAccountLimits, accountCreatedAt: string | null): string | null {
  const createdAt = accountCreatedAt === null ? Number.NaN : Date.parse(accountCreatedAt);
  return Number.isNaN(createdAt) ? null : new Date(createdAt + limits.newAccountDays * DAY_MS).toISOString();
}

/** Whether an account counts as new at a moment. One whose age is not known does. */
export function isNewAccount(limits: WalletFundingAccountLimits, accountCreatedAt: string | null, at: string): boolean {
  if (limits.newAccountDays === 0) return false;
  const until = newAccountUntil(limits, accountCreatedAt);
  return until === null || Date.parse(at) < Date.parse(until);
}

/** One payment's limits for an account: the lower of its own and everybody's while it is new. */
export function accountFundingLimits<
  Limits extends Readonly<{ maximumAmount: string; rollingThirtyDayMaximumAmount: string }>,
>(limits: Limits, accountLimits: WalletFundingAccountLimits, isNew: boolean): Limits {
  if (!isNew) return limits;
  const lower = (left: string, right: string) => (compareMoney(left, right) <= 0 ? left : right);
  return {
    ...limits,
    maximumAmount: lower(limits.maximumAmount, accountLimits.newAccountMaximumAmount),
    rollingThirtyDayMaximumAmount: lower(
      limits.rollingThirtyDayMaximumAmount,
      accountLimits.newAccountRollingThirtyDayMaximumAmount,
    ),
  };
}

/** The longest any funding may wait under these limits, whatever the account's age. */
export function longestSpendWaitMs(limits: WalletFundingAccountLimits): number {
  return (
    Math.max(...Object.values(limits.spendWaitHours).flatMap((wait) => [wait.newAccount, wait.established])) * HOUR_MS
  );
}

/**
 * When a captured funding can first be spent. The account's age when the payment was started decides,
 * as it decides the payment's limits, so the answer for a funding does not change as the account grows
 * older. The capture itself may have been recorded only when somebody looked, which can be after the
 * account stopped being new: `capturedAt` is never before the capture, and `startedAt`, null when
 * nobody knows it, never after.
 */
export function fundingSpendableAt(
  limits: WalletFundingAccountLimits,
  accountCreatedAt: string | null,
  funding: Readonly<{ startedAt: string | null; capturedAt: string; method: WalletFundingMethod }>,
): string {
  const wait = limits.spendWaitHours[funding.method];
  const isNew = funding.startedAt === null || isNewAccount(limits, accountCreatedAt, funding.startedAt);
  const hours = isNew ? wait.newAccount : wait.established;
  return new Date(Date.parse(funding.capturedAt) + hours * HOUR_MS).toISOString();
}
