import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStripeConnectMoneyMovementGateway } from "./index";

afterEach(() => vi.unstubAllGlobals());

const bank = { id: "ba_1", object: "bank_account", country: "US", currency: "usd", last4: "4242", status: "new" };
const card = { id: "card_1", object: "card", country: "US", currency: "usd", last4: "4242" };

/** Stripe with one connected account. `list` is its answer about the account's bank accounts and cards. */
function stripe(accountsApi: "v1" | "v2", list: (startingAfter: string | null) => unknown, account = {}) {
  const requests: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string) => {
      const { pathname, search, searchParams } = new URL(input);
      requests.push(pathname + (pathname.endsWith("/external_accounts") ? search : ""));
      if (pathname === "/v1/accounts/acct_1/external_accounts") {
        const answer = list(searchParams.get("starting_after"));
        return answer instanceof Response ? answer : Response.json(answer);
      }
      // Only a v1 account carries the list. This was seen in Stripe's test mode for both APIs.
      return Response.json({
        id: "acct_1",
        ...(accountsApi === "v1" ? { external_accounts: list(null) } : {}),
        ...account,
      });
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

  it("comes with the email address Stripe has for the account", async () => {
    const email = { [accountsApi === "v1" ? "email" : "contact_email"]: " seller@example.test " };
    const { read } = stripe(accountsApi, () => ({ data: [bank], has_more: false }), email);
    expect((await read()).contactEmail).toBe("seller@example.test");
  });

  it("is none for an account without a bank account or card", async () => {
    const { read } = stripe(accountsApi, () => ({ data: [], has_more: false }));
    expect((await read()).payoutDestinationFingerprint).toBeNull();
  });

  it("must be there before an account with active payouts counts as ready", async () => {
    const capabilities =
      accountsApi === "v1"
        ? {
            capabilities: { transfers: "active", payouts: "active" },
            controller: {
              fees: { payer: "application" },
              losses: { payments: "application" },
              requirement_collection: "application",
              stripe_dashboard: { type: "none" },
            },
          }
        : {
            configuration: {
              recipient: {
                capabilities: {
                  stripe_balance: { stripe_transfers: { status: "active" }, payouts: { status: "active" } },
                },
              },
            },
          };
    const unknownKind = { id: "x_1", object: "another_kind" };
    for (const [data, expected] of [
      [[bank], { payoutDestinationStatus: "ready" }],
      [[], { payoutDestinationStatus: "missing", onboardingStatus: "pending" }],
      [[unknownKind], { payoutDestinationStatus: "missing", onboardingStatus: "pending" }],
    ] as const) {
      const { read } = stripe(accountsApi, () => ({ data, has_more: false }), capabilities);
      const readiness = await read();
      expect(readiness).toMatchObject(expected);
      expect(readiness.blockingRequirements.includes("external_account")).toBe(data[0] !== bank);
    }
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

  // Stripe tells the endpoint for connected accounts of both kinds of account in the same way.
  it.each([
    ["account.updated", { id: "acct_1", object: "account" }],
    ["account.external_account.created", bank],
    ["account.external_account.updated", bank],
    ["account.external_account.deleted", bank],
  ])("is read again when Stripe sends %s", async (type, object) => {
    const { webhook } = stripe(accountsApi, () => ({ data: [bank], has_more: false }));
    await expect(webhook({ type, account: "acct_1", data: { object } })).resolves.toMatchObject({
      kind: "payout-readiness-updated",
      providerReference: "acct_1",
      readiness: { payoutDestinationFingerprint: "ba_1:bank_account:US:usd:4242:new" },
    });
  });
});

describe("payout destinations of an Accounts v2 account", () => {
  it("are asked for after the account, which does not carry them", async () => {
    const { read, requests } = stripe("v2", () => ({ data: [bank], has_more: false }));
    await read();
    expect(requests).toEqual(["/v2/core/accounts/acct_1", "/v1/accounts/acct_1/external_accounts?limit=100"]);
  });

  it("are not asked for when the account is closed", async () => {
    const active = { status: "active" };
    const { read, requests } = stripe("v2", () => ({}), {
      closed: true,
      configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: active, payouts: active } } } },
    });
    // A closed account isn't paid, even if the answer still calls its payouts active.
    expect(await read()).toMatchObject({
      payoutDestinationFingerprint: null,
      payoutDestinationStatus: "pending",
      transferCapabilityStatus: "inactive",
      payoutCapabilityStatus: "inactive",
    });
    expect(requests).toEqual(["/v2/core/accounts/acct_1"]);
  });

  it.each<readonly [string, () => unknown]>([
    ["refuses", () => Response.json({ error: { message: "Try again later." } }, { status: 503 })],
    ["answers without a list", () => ({})],
    ["answers with nothing", () => null],
    ["does not say whether there is more", () => ({ data: [bank] })],
    ["has more and names nothing to continue from", () => ({ data: [], has_more: true })],
    ["names nothing in a place of the list", () => ({ data: [bank, null], has_more: false })],
    ...["id", "object", "country", "currency", "last4"].flatMap((field): [string, () => unknown][] => [
      [`leaves out the ${field}`, () => ({ data: [{ ...bank, [field]: undefined }], has_more: false })],
      [`leaves the ${field} blank`, () => ({ data: [{ ...bank, [field]: " " }], has_more: false })],
    ]),
    [
      "leaves out the last four of the default beside a whole one",
      () => ({ data: [bank, { ...bank, id: "ba_2", default_for_currency: true, last4: undefined }], has_more: false }),
    ],
    ["does not say which of two is the default", () => ({ data: [bank, { ...bank, id: "ba_2" }], has_more: false })],
  ])("are an error, and not none, when Stripe %s", async (_case, list) => {
    await expect(stripe("v2", list).read()).rejects.toMatchObject({ name: "ProviderAdapterError" });
  });

  it("are known without a status, or a card's country, which don't tell two apart", async () => {
    const { read } = stripe("v2", () => ({
      data: [{ ...card, country: null, status: undefined }],
      has_more: false,
    }));
    expect((await read()).payoutDestinationFingerprint).toBe("card_1:card:unknown:usd:4242:unknown");
  });

  it("are read no further than the default for US dollars", async () => {
    const { read, requests } = stripe("v2", () => ({
      data: [{ ...bank, default_for_currency: true }],
      has_more: true,
    }));
    expect((await read()).payoutDestinationFingerprint).toBe("ba_1:bank_account:US:usd:4242:new");
    expect(requests.filter((request) => request.includes("external_accounts"))).toHaveLength(1);
  });

  it("are read from the next page when the default is not on the first", async () => {
    const other = { ...bank, default_for_currency: false };
    const { read, requests } = stripe("v2", (startingAfter) =>
      startingAfter === "ba_1"
        ? { data: [{ ...bank, id: "ba_2", default_for_currency: true }], has_more: false }
        : { data: [{ ...bank, id: "ba_0", currency: "eur", default_for_currency: true }, other], has_more: true },
    );
    expect((await read()).payoutDestinationFingerprint).toBe("ba_2:bank_account:US:usd:4242:new");
    expect(requests).toContain("/v1/accounts/acct_1/external_accounts?limit=100&starting_after=ba_1");
  });

  it("are an error when a later page can't be read, whatever the first one said", async () => {
    const { read } = stripe("v2", (startingAfter) =>
      startingAfter
        ? Response.json({ error: { message: "Try again later." } }, { status: 503 })
        : { data: [{ ...bank, default_for_currency: false }], has_more: true },
    );
    await expect(read()).rejects.toMatchObject({ name: "ProviderAdapterError" });
  });

  it("are an error after five pages without the default for US dollars", async () => {
    let page = 0;
    const { read, requests } = stripe("v2", () => ({
      data: [{ ...bank, id: `ba_${(page += 1)}`, default_for_currency: false }],
      has_more: true,
    }));
    await expect(read()).rejects.toMatchObject({ name: "ProviderAdapterError" });
    expect(requests.filter((request) => request.includes("external_accounts"))).toHaveLength(5);
  });

  it("refuses a report that does not name its account", async () => {
    const { webhook, requests } = stripe("v2", () => ({ data: [bank], has_more: false }));
    await expect(webhook({ type: "account.external_account.updated", data: { object: bank } })).rejects.toMatchObject({
      failureClass: "schema-mismatch",
    });
    expect(requests).toEqual([]);
  });
});
