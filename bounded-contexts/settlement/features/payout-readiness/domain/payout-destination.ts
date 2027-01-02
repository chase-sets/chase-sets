/**
 * The provider adapter describes a payout destination as
 * `<provider id>:<bank_account|card>:<country>:<currency>:<last four>:<provider status>`.
 */
function withoutStatus(destination: string) {
  const parts = destination.split(":");
  const [, kind] = parts;
  const status = parts.pop() ?? "";
  if (parts.length !== 5 || parts.some((part) => !part.trim()) || !/^[a-z_]+$/.test(status)) {
    return null;
  }
  return kind === "bank_account" || kind === "card" ? parts.join(":") : null;
}

/**
 * Whether two recorded descriptions name the same bank account or card. The provider moves the status by itself, for
 * example when it verifies a bank account, so the status doesn't count. A description in any other form is only the same
 * as itself.
 *
 * The stored form keeps the status: a release that still compares it would read a shorter form as another destination.
 */
export function samePayoutDestination(left: string, right: string) {
  if (left === right) {
    return true;
  }
  const destination = withoutStatus(left);
  return destination !== null && destination === withoutStatus(right);
}
