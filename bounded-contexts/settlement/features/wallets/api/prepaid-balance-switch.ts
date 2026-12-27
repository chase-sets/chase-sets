import { isPrepaidBalanceEnabled } from "./prepaid-balance-setting";

/**
 * Tells Payments whether Settlement holds added funds as Prepaid Balance in this process, so a card is
 * never charged for money the wallet would not show. The shape matches Payments'
 * `prepaidBalanceSwitch` host port; the composition root binds it.
 */
export function createSettlementPrepaidBalanceSwitch(
  environment?: Readonly<Record<string, string | undefined>>,
): Readonly<{ acceptsFunding: () => boolean }> {
  return { acceptsFunding: () => isPrepaidBalanceEnabled(environment) };
}
