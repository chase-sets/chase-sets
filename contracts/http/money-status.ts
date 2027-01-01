export const moneyStatusLabels = {
  "no-payable-order-balance": "There is no payable order balance.",
  "order-not-found": "One or more orders were not found.",
  "order-not-ready": "One or more orders are not ready for payment.",
  "payout-setup-incomplete": "Finish payout setup before you request a payout.",
  "payout-setup-refresh-required": "Check your payout setup again before you request a payout.",
  "payout-destination-cooling-period":
    "Your payout destination changed recently. You can request a payout once the waiting period ends.",
  "provider-requirements-open": "Finish the payout details Stripe asks for before you request a payout.",
  "no-available-wallet-balance": "Your available balance is zero.",
  "payout-request-permission-required": "Your role on this account doesn't include requesting payouts.",
  "negative-balance-active": "Your balance is below zero. You can request a payout once it is above zero again.",
  "recent-payout-failure": "A payout failed recently. You can't request another for a week after one fails.",
  "payout-reconciliation-required": "We're still confirming an earlier payout.",
  "payout-summary-incomplete":
    "Payout history is incomplete; review the available results before relying on this summary.",
  "platform-balance-insufficient": "Payouts are temporarily unavailable. Try again later.",
  "amount-below-minimum": "Enter at least the minimum payout amount.",
  "amount-above-maximum": "Enter no more than the maximum payout amount.",
  "payout-amount-below-fee": "Enter more than the payout fee.",
  "amount-exceeds-available-balance": "Enter no more than your available balance.",
  "support-hold-active": "Some of this money is on hold until a support request is resolved.",
  "payout-release-hold-active": "Money from recent sales is on hold until delivery and our checks are done.",
  "wallet-terms-not-accepted":
    "A person must agree to the Terms of Service at /account/consents to pay with this balance.",
} as const;

export type MoneyStatusCode = keyof typeof moneyStatusLabels;

export type MoneyStatusDetail = Readonly<{
  code: string;
  message: string;
}>;

export function moneyStatusLabel(code: MoneyStatusCode | string) {
  return moneyStatusLabels[code as MoneyStatusCode] ?? code.replaceAll("-", " ");
}

export function moneyStatusDetails(codes: readonly (MoneyStatusCode | string)[]): readonly MoneyStatusDetail[] {
  return codes.map((code) => ({
    code,
    message: moneyStatusLabel(code),
  }));
}
