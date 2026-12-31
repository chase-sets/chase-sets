import { afterEach, describe, expect, it, vi } from "vitest";
import { createStripeConnectMoneyMovementGateway } from "./index";

afterEach(() => vi.unstubAllGlobals());

describe("payout destination description", () => {
  // Settlement leaves the last part, Stripe's status, out when it compares two of these (payout-destination.ts).
  it.each([
    [
      { id: "ba_1", object: "bank_account", country: "US", currency: "usd", last4: "4242", status: "new" },
      "ba_1:bank_account:US:usd:4242:new",
    ],
    [
      { id: "card_1", object: "card", country: "US", currency: "usd", last4: "4242" },
      "card_1:card:US:usd:4242:unknown",
    ],
  ])("puts the id first and the status last", async (account, expected) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ id: "acct_1", external_accounts: { data: [account] } }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
      ),
    );
    const gateway = createStripeConnectMoneyMovementGateway({
      secretKey: "sk_test",
      webhookSecret: "whsec_test",
      apiBaseUrl: "https://stripe.test",
      accountsApi: "v1",
    });

    const readiness = await gateway.refreshPayoutReadiness({ accountId: "acc_seller", providerReference: "acct_1" });

    expect(readiness.payoutDestinationFingerprint).toBe(expected);
  });
});
