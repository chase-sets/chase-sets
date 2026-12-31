import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStripeConnectMoneyMovementGateway } from "./index";

afterEach(() => vi.unstubAllGlobals());

const bank = { id: "ba_1", object: "bank_account", country: "US", currency: "usd", last4: "4242", status: "new" };
const card = { id: "card_1", object: "card", country: "US", currency: "usd", last4: "4242" };

/** Stripe with one connected account. `list` is its answer about the account's bank accounts and cards. */
function stripe(accountsApi: "v1" | "v2", list: () => unknown) {
  const requests: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string) => {
      const { pathname, search } = new URL(input);
      requests.push(pathname + (pathname.endsWith("/external_accounts") ? search : ""));
      if (pathname === "/v1/accounts/acct_1/external_accounts") {
        const answer = list();
        return answer instanceof Response ? answer : Response.json(answer);
      }
      // Only a v1 account carries the list. This was seen in Stripe's test mode for both APIs.
      return Response.json({ id: "acct_1", ...(accountsApi === "v1" ? { external_accounts: list() } : {}) });
    }),
  );
  const gateway = createStripeConnectMoneyMovementGateway({
    secretKey: "sk_test",
    webhookSecret: "whsec_test",
    apiBaseUrl: "https://stripe.test",
    accountsApi,
  });
  const read = () => gateway.refreshPayoutReadiness({ accountId: "acc_seller", providerReference: "acct_1" });
  const webhook = (event: Record<string, unknown>) => {
    const rawBody = JSON.stringify({ id: "evt_1", ...event });
    const at = Math.floor(Date.now() / 1000);
    const signature = createHmac("sha256", "whsec_test").update(`${at}.${rawBody}`).digest("hex");
    return gateway.parseMoneyMovementWebhook({ rawBody, signatureHeader: `t=${at},v1=${signature}` });
  };
  return { requests, read, webhook };
}

describe.each(["v1", "v2"] as const)("payout destination of an Accounts %s account", (accountsApi) => {
  // Settlement leaves the last part, Stripe's status, out when it compares two of these (payout-destination.ts).
  it.each([
    [bank, "ba_1:bank_account:US:usd:4242:new"],
    [card, "card_1:card:US:usd:4242:unknown"],
  ])("puts the id first and the status last", async (destination, expected) => {
    const { read } = stripe(accountsApi, () => ({ data: [destination], has_more: false }));
    expect((await read()).payoutDestinationFingerprint).toBe(expected);
  });

  it("is none for an account without a bank account or card", async () => {
    const { read } = stripe(accountsApi, () => ({ data: [], has_more: false }));
    expect((await read()).payoutDestinationFingerprint).toBeNull();
  });

  it("is the default for US dollars, the currency of payouts", async () => {
    const data = [
      { ...bank, id: "ba_0", currency: "eur", default_for_currency: true },
      { ...bank, id: "ba_1", default_for_currency: false },
      { ...bank, id: "ba_2", default_for_currency: true },
    ];
    const { read } = stripe(accountsApi, () => ({ data, has_more: false }));
    expect((await read()).payoutDestinationFingerprint).toBe("ba_2:bank_account:US:usd:4242:new");
  });
});

describe("payout destinations of an Accounts v2 account", () => {
  it("are asked for beside the account, which does not carry them", async () => {
    const { read, requests } = stripe("v2", () => ({ data: [bank], has_more: false }));
    await read();
    expect([...requests].sort()).toEqual([
      "/v1/accounts/acct_1/external_accounts?limit=100",
      "/v2/core/accounts/acct_1",
    ]);
  });

  it.each([
    ["refuses", () => Response.json({ error: { message: "Try again later." } }, { status: 503 })],
    ["answers without a list", () => ({})],
    ["answers with nothing", () => null],
    ["does not say whether there is more", () => ({ data: [bank] })],
    ["has more and did not name the default yet", () => ({ data: [bank], has_more: true })],
    ["names one without an id", () => ({ data: [{ ...bank, id: null }], has_more: false })],
  ])("are an error, and not none, when Stripe %s", async (_case, list) => {
    await expect(stripe("v2", list).read()).rejects.toMatchObject({ name: "ProviderAdapterError" });
  });

  it("are known when the default is on a page that is not the last", async () => {
    const { read } = stripe("v2", () => ({ data: [{ ...bank, default_for_currency: true }], has_more: true }));
    expect((await read()).payoutDestinationFingerprint).toBe("ba_1:bank_account:US:usd:4242:new");
  });

  it.each(["created", "updated", "deleted"])("are read again when Stripe reports one %s", async (what) => {
    const { webhook, requests } = stripe("v2", () => ({ data: [bank], has_more: false }));

    await expect(
      webhook({ type: `account.external_account.${what}`, account: "acct_1", data: { object: bank } }),
    ).resolves.toMatchObject({
      kind: "payout-readiness-updated",
      providerReference: "acct_1",
      readiness: { payoutDestinationFingerprint: "ba_1:bank_account:US:usd:4242:new" },
    });
    expect(requests).toContain("/v2/core/accounts/acct_1");
  });

  it("refuses a report that does not name its account", async () => {
    const { webhook, requests } = stripe("v2", () => ({ data: [bank], has_more: false }));
    await expect(webhook({ type: "account.external_account.updated", data: { object: bank } })).rejects.toMatchObject({
      failureClass: "schema-mismatch",
    });
    expect(requests).toEqual([]);
  });
});
