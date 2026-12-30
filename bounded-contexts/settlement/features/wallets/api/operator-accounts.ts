import { t } from "@chase-sets/localization";

/** Identity's answer to which accounts a person belongs to, whichever one they are signed in to. */
export type OperatorAccountsPort = Readonly<{
  listAccountIdsForUser: (userId: string) => Promise<readonly string[]>;
}>;

/**
 * The operator's accounts, or null when they cannot be told. The port throws while it can miss one of
 * them. The account they are signed in to is always one, so an answer without it is not complete either.
 */
export async function readOperatorAccounts(
  port: OperatorAccountsPort | undefined,
  userId: string,
  signedInAccountId?: string,
): Promise<readonly string[] | null> {
  const accounts = await port?.listAccountIdsForUser(userId).catch(() => null);
  if (!accounts?.length) return null;
  return signedInAccountId === undefined || accounts.includes(signedInAccountId) ? accounts : null;
}

/** An operator may not decide about an account they belong to, nor while that cannot be told. */
export class OperatorAccountRefusal extends Error {
  public constructor(public readonly reason: "own-account" | "accounts-unread") {
    super(
      reason === "own-account"
        ? t("settlement.features.wallets.api.payout.review.hold.own.account")
        : t("settlement.features.wallets.api.operator.accounts.unread"),
    );
    this.name = "OperatorAccountRefusal";
  }
}
