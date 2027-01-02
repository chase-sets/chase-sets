import { definePolicy } from "@chase-sets/platform-policy/define-policy";
import type { JsonObject, JsonValue } from "@chase-sets/primitives/json";
import { compareMoney } from "../../../support/runtime-support/common";
import type { WalletFundingAccountLimits, WalletFundingSpendWait } from "../domain/account-limits";
import { fundingRule } from "../domain/domain";

/**
 * A policy of its own beside `payments.wallet-funding-limits`, whose stored documents and native
 * readers allow no further members.
 */
export const defaultWalletFundingAccountLimits: WalletFundingAccountLimits = {
  maximumBalanceAmount: "2000.00",
  newAccountDays: 30,
  newAccountMaximumAmount: "100.00",
  newAccountRollingThirtyDayMaximumAmount: "200.00",
  spendWaitHours: { card: { newAccount: 72, established: 0 }, "bank-account": { newAccount: 72, established: 0 } },
};

const INVALID = "funding_account_limits_invalid";
const MAXIMUM_NEW_ACCOUNT_DAYS = 365;
const MAXIMUM_SPEND_WAIT_HOURS = 30 * 24;

function closedObject(value: JsonValue | undefined, keys: readonly string[]): JsonObject {
  fundingRule(typeof value === "object" && value !== null && !Array.isArray(value), INVALID);
  const object = value as JsonObject;
  fundingRule(
    Object.keys(object).every((key) => keys.includes(key)),
    INVALID,
  );
  return object;
}

function amount(value: JsonValue | undefined, fallback: string): string {
  if (value === undefined) return fallback;
  fundingRule(
    typeof value === "string" && /^(0|[1-9]\d{0,7})\.\d{2}$/.test(value) && compareMoney(value, "0.00") > 0,
    INVALID,
  );
  return value;
}

function count(value: JsonValue | undefined, fallback: number, maximum: number): number {
  if (value === undefined) return fallback;
  fundingRule(typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= maximum, INVALID);
  return value;
}

/** Reads a stored document. A member it was stored without has its default; an unknown one is refused. */
export function decodeWalletFundingAccountLimits(value: JsonValue): WalletFundingAccountLimits {
  const defaults = defaultWalletFundingAccountLimits;
  const document = closedObject(value, Object.keys(defaults));
  const waits = closedObject(document.spendWaitHours ?? {}, Object.keys(defaults.spendWaitHours));
  const wait = (method: keyof typeof defaults.spendWaitHours): WalletFundingSpendWait => {
    const stored = closedObject(waits[method] ?? {}, ["newAccount", "established"]);
    return {
      newAccount: count(stored.newAccount, defaults.spendWaitHours[method].newAccount, MAXIMUM_SPEND_WAIT_HOURS),
      established: count(stored.established, defaults.spendWaitHours[method].established, MAXIMUM_SPEND_WAIT_HOURS),
    };
  };
  const limits: WalletFundingAccountLimits = {
    maximumBalanceAmount: amount(document.maximumBalanceAmount, defaults.maximumBalanceAmount),
    newAccountDays: count(document.newAccountDays, defaults.newAccountDays, MAXIMUM_NEW_ACCOUNT_DAYS),
    newAccountMaximumAmount: amount(document.newAccountMaximumAmount, defaults.newAccountMaximumAmount),
    newAccountRollingThirtyDayMaximumAmount: amount(
      document.newAccountRollingThirtyDayMaximumAmount,
      defaults.newAccountRollingThirtyDayMaximumAmount,
    ),
    spendWaitHours: { card: wait("card"), "bank-account": wait("bank-account") },
  };
  fundingRule(
    compareMoney(limits.newAccountMaximumAmount, limits.newAccountRollingThirtyDayMaximumAmount) <= 0,
    INVALID,
  );
  return limits;
}

export const walletFundingAccountLimitsPolicy = definePolicy({
  policyKey: "payments.wallet-funding-account-limits",
  contextName: "payments",
  schemaSummary:
    "payments.wallet-funding-account-limits/v1: maximumBalanceAmount, newAccountMaximumAmount and newAccountRollingThirtyDayMaximumAmount: positive decimals; newAccountDays: 0-365; spendWaitHours per card and bank-account: newAccount and established 0-720; absent members take their defaults",
  defaultValue: defaultWalletFundingAccountLimits,
  decodeValue: decodeWalletFundingAccountLimits,
});
