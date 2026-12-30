/**
 * The one setting that lets Settlement hold added funds as a Prepaid Balance. It is off unless the
 * environment sets it to exactly `true`.
 *
 * While it is off nothing writes a `settlement.wallet.prepaid-*` event: captured fundings, paid
 * refunds and lost disputes that Payments reports are kept aside (see the wallet funding source
 * reaction) and the refund authority refuses every refund as unavailable. No wallet then holds a
 * Prepaid Lot, so no ledger entry or spend hold carries prepaid portions either. A process that
 * does not know the prepaid events therefore never meets one until every process that reads wallet
 * streams has been updated and this is turned on.
 */
export const PREPAID_BALANCE_SETTING = "SETTLEMENT_PREPAID_BALANCE_ENABLED";

export function isPrepaidBalanceEnabled(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return environment[PREPAID_BALANCE_SETTING] === "true";
}

export const PREPAID_BALANCE_OFF_MESSAGE = "Prepaid Balance is not turned on.";
