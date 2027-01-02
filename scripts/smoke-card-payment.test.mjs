import { describe, expect, it } from "vitest";
import { runCardPaymentProbe } from "./smoke-card-payment.mjs";

const baseUrl = "https://gate-1-1-marketplace.preview.chasesets.com";
const env = {
  SMOKE_CARD_PAYMENT: "true",
  STRIPE_MONEY_SMOKE_ENVIRONMENT: "preview",
  STRIPE_SECRET_KEY: "sk_test_synthetic",
  STRIPE_PUBLISHABLE_KEY: "pk_test_synthetic",
};
const funding = { fundingId: "wfp_synthetic", processorPaymentReference: "pi_synthetic", requestedAmount: "10.00" };
const registered = { accountId: "acc_synthetic" };
const headers = new Headers({ Authorization: "Bearer synthetic-session" });
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

/** The API and Stripe, where the worker counts each change of the Wallet only when it is asked a second time. */
function world({ confirmed = () => json({ status: "succeeded" }), refunds = ["submitting", "committed"] } = {}) {
  const asked = [];
  const waiting = ["0.00"];
  const wallet = () => json({ prepaid_balance_amount: waiting.length > 1 ? waiting.shift() : waiting[0] });
  const fetchImpl = async (url, init) => {
    const { pathname, host } = new URL(url);
    asked.push({ host, pathname, method: init.method, headers: new Headers(init.headers), body: init.body });
    if (host === "api.stripe.com") {
      waiting.splice(0, 1, "0.00", "10.00");
      return confirmed();
    }
    if (pathname === "/api/settlement/wallet") return wallet();
    if (pathname.endsWith("/check")) return json({ paymentState: "captured" });
    if (pathname.endsWith("/refunds")) {
      const status = refunds.length > 1 ? refunds.shift() : refunds[0];
      if (status === "committed") waiting.splice(0, 1, "10.00", "0.00");
      return json({ refund: { status } }, status === "refused" ? 409 : 202);
    }
    return json({ refundedAmount: "10.00" });
  };
  return { asked, fetchImpl };
}

const run = (fetchImpl, more = {}) =>
  runCardPaymentProbe(baseUrl, { env, fetchImpl, headers, registered, funding, pauseMs: 0, ...more });

describe("the card payment of a preview's smoke", () => {
  it("pays with the test card once, sees the money and has all of it back", async () => {
    const { asked, fetchImpl } = world();
    const result = await run(fetchImpl);
    expect(result).toEqual({ status: "ok", capture: "observed", credit: "observed", refund: "observed" });

    const paid = asked.filter(({ host }) => host === "api.stripe.com");
    expect(paid).toHaveLength(1);
    expect(paid[0]).toMatchObject({ pathname: "/v1/payment_intents/pi_synthetic/confirm", method: "POST" });
    expect(new URLSearchParams(paid[0].body).get("payment_method")).toBe("pm_card_visa");
    // Neither side gets what the other is asked with.
    expect(paid[0].headers.get("Authorization")).toBe("Bearer sk_test_synthetic");
    for (const one of asked.filter(({ host }) => host !== "api.stripe.com")) {
      expect(one.headers.get("Authorization")).toBe("Bearer synthetic-session");
    }
    // Every time it asks for the same refund.
    const refunds = asked.filter(({ pathname }) => pathname.endsWith("/refunds")).map(({ body }) => JSON.parse(body));
    expect(refunds).toHaveLength(2);
    expect(refunds[0]).toEqual({ refundId: expect.stringMatching(/^wfr_[0-9A-HJKMNP-TV-Z]{26}$/), amount: "10.00" });
    expect(refunds[1]).toEqual(refunds[0]);
  });

  it("is off unless it is asked for, and then asks nobody", async () => {
    const { asked, fetchImpl } = world();
    for (const mode of [undefined, "", "false"]) {
      expect(await run(fetchImpl, { env: { ...env, SMOKE_CARD_PAYMENT: mode } })).toBe("skipped");
    }
    expect(asked).toEqual([]);
  });

  it.each([
    ["staging", { env: { ...env, STRIPE_MONEY_SMOKE_ENVIRONMENT: "staging" } }, "for a preview"],
    ["a live key", { env: { ...env, STRIPE_SECRET_KEY: "sk_live_synthetic" } }, "Stripe test mode"],
    ["a seller of somebody else", { registered: undefined }, "that this run registered"],
    ["no payment to confirm", { funding: "skipped" }, "STAGING_SMOKE_WALLET_FUNDING_AMOUNT"],
  ])("refuses %s before it asks anybody", async (_what, more, reason) => {
    const { asked, fetchImpl } = world();
    await expect(run(fetchImpl, more)).rejects.toThrow(reason);
    expect(asked).toEqual([]);
  });

  it("refuses an address that is no preview's", async () => {
    const { asked, fetchImpl } = world();
    const elsewhere = { env, fetchImpl, headers, registered, funding };
    for (const url of ["https://marketplace.staging.chasesets.com", "https://x.preview.chasesets.com.example.com"]) {
      await expect(runCardPaymentProbe(url, elsewhere)).rejects.toThrow("for a preview");
    }
    expect(asked).toEqual([]);
  });

  it.each([
    ["an answer that is lost", () => Promise.reject(new Error("sk_test_synthetic")), "Expected Stripe to answer"],
    [
      "a declined card",
      () => json({ error: { code: "card_declined", message: "pi_synthetic" } }, 402),
      "402 card_declined",
    ],
    ["a card that asks for more", () => json({ status: "requires_action" }), "200 requires_action"],
  ])("ends at %s without paying again", async (_what, confirmed, reason) => {
    const { asked, fetchImpl } = world({ confirmed });
    const error = await run(fetchImpl).catch((thrown) => thrown);
    expect(error.message).toContain(reason);
    expect(error.message).not.toMatch(/synthetic/);
    expect(asked.filter(({ host }) => host === "api.stripe.com")).toHaveLength(1);
    expect(asked.at(-1).host).toBe("api.stripe.com");
  });

  it("says that a refund was refused and doesn't ask for it again", async () => {
    const { asked, fetchImpl } = world({ refunds: ["refused"] });
    await expect(run(fetchImpl)).rejects.toThrow("Expected the refund to return 202, got 409 none.");
    expect(asked.filter(({ pathname }) => pathname.endsWith("/refunds"))).toHaveLength(1);
  });
});
