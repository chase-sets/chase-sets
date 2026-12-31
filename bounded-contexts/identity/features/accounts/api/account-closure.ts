import type { AccountEnforcementReasonCode } from "@chase-sets/event-core";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { formatMoney, t } from "@chase-sets/localization";
import { compareMoneyAmounts } from "@chase-sets/primitives/money";
import { submitAccountEnforcement } from "./account-enforcement";
import type { AccountEnforcementRequest } from "./contracts";
import type { AccountServices } from "./runtime";

/**
 * What an account's Wallet holds, as Settlement reports it. Amounts are decimal text: `available`
 * is sales money, below zero when the account owes, `pending` is sales money not available yet and
 * `prepaid` is money added by card. `unfinished` says money is set aside for something not over yet,
 * `payoutUnderWay` that a payout left the balance and has not arrived at the bank.
 */
export type AccountWallet = Readonly<{
  currencyCode: string;
  available: string;
  pending: string;
  prepaid: string;
  unfinished: boolean;
  payoutUnderWay: boolean;
}>;

export type AccountWalletReader = Readonly<{ read: (accountId: string) => Promise<AccountWallet> }>;

/**
 * The reasons for which an operator closes an account whatever its Wallet holds. A seller's own
 * request and `operator-other`, which is also what a request without a reason means, are not here.
 */
const CLOSES_WITH_MONEY: ReadonlySet<AccountEnforcementReasonCode> = new Set([
  "policy-violation",
  "fulfillment-failure",
  "payment-risk",
  "identity-verification",
]);

export class AccountCloseRefusedError extends Error {
  constructor(
    readonly code: "account_close_wallet_not_empty" | "account_close_wallet_unavailable",
    readonly status: 409 | 503,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "AccountCloseRefusedError";
  }
}

/** Each thing in the Wallet that stops the closing, as one sentence. None when it is empty. */
function whatIsLeft(wallet: AccountWallet): string[] {
  const money = (amount: string) => ({ amount: formatMoney(amount, wallet.currencyCode) });
  const available = compareMoneyAmounts(wallet.available, "0.00");
  return [
    ...(available > 0 ? [t("identity.features.accounts.api.closure.available", money(wallet.available))] : []),
    ...(available < 0
      ? [t("identity.features.accounts.api.closure.owed", money(wallet.available.replace("-", "")))]
      : []),
    ...(compareMoneyAmounts(wallet.pending, "0.00") !== 0
      ? [t("identity.features.accounts.api.closure.pending", money(wallet.pending))]
      : []),
    ...(compareMoneyAmounts(wallet.prepaid, "0.00") !== 0
      ? [t("identity.features.accounts.api.closure.prepaid", money(wallet.prepaid))]
      : []),
    ...(wallet.payoutUnderWay ? [t("identity.features.accounts.api.closure.payout")] : []),
    ...(wallet.unfinished ? [t("identity.features.accounts.api.closure.unfinished")] : []),
  ];
}

/**
 * Closes an account, unless its Wallet still holds or owes money or a payout is under way. Nobody can sign in to a closed
 * account, so its people could not withdraw what is left. Only an operator with an enforcement
 * reason closes it anyway; Settlement's Money Health then lists what is left for an operator.
 */
export async function closeAccount<Reason extends AccountEnforcementReasonCode>(
  services: Pick<AccountServices, "commandHandler" | "wallet">,
  input: Readonly<{ accountId: string; request: AccountEnforcementRequest<Reason>; operator: boolean }>,
  context: EventStoreContext,
) {
  const { accountId, request, operator } = input;
  if (!(operator && CLOSES_WITH_MONEY.has(request.reason))) {
    let wallet: AccountWallet;
    try {
      if (!services.wallet) throw new Error("Settlement is not composed on this host.");
      wallet = await services.wallet.read(accountId);
    } catch (cause) {
      throw new AccountCloseRefusedError(
        "account_close_wallet_unavailable",
        503,
        t("identity.features.accounts.api.closure.unavailable"),
        { cause },
      );
    }
    const left = whatIsLeft(wallet);
    if (left.length > 0) {
      throw new AccountCloseRefusedError(
        "account_close_wallet_not_empty",
        409,
        [
          t("identity.features.accounts.api.closure.refused"),
          ...left,
          ...(operator ? [t("identity.features.accounts.api.closure.enforcement")] : []),
        ].join(" "),
      );
    }
  }
  return submitAccountEnforcement(services, accountId, "close", request, context);
}
