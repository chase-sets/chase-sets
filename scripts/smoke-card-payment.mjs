// A card payment from its start to the money back: the seller the money smoke registered has its payment to add money
// confirmed with Stripe's test card, sees it in its Wallet and asks for all of it back. Only previews do so.
import { ulid } from "ulid";
import { readEnv } from "./lib/cli-options.mjs";
import { asking, assert } from "./lib/staging-smoke.mjs";
import { isUnrestrictedStripeKeyPair } from "./stripe-key-mode.mjs";

const FUNDINGS = "/api/marketplace/account/wallet-fundings";
const STRIPE = "https://api.stripe.com/v1/payment_intents";
const PREVIEWS = /^https:\/\/[a-z0-9-]+\.preview\.chasesets\.com$/;
const LONGEST_MS = 300_000;
const TO_STRIPE_MS = 30_000;
const NOTHING = "0.00";

/**
 * `funding` is what the smoke's own step made and Stripe is still to be paid for. The card is charged once: an answer that
 * is missing or not "succeeded" ends the probe, and nothing asks Stripe again. What is told names no account or payment.
 */
export async function runCardPaymentProbe(baseUrl, { env, fetchImpl, headers, registered, funding, pauseMs = 3_000 }) {
  if (readEnv("SMOKE_CARD_PAYMENT", env) !== "true") return "skipped";
  const key = readEnv("STRIPE_SECRET_KEY", env);
  assert(
    readEnv("STRIPE_MONEY_SMOKE_ENVIRONMENT", env) === "preview" && PREVIEWS.test(baseUrl),
    "The card payment is for a preview at its own address.",
  );
  assert(
    isUnrestrictedStripeKeyPair(key, readEnv("STRIPE_PUBLISHABLE_KEY", env), "test"),
    "The card payment needs Stripe test mode.",
  );
  assert(registered, "The card payment needs a seller that this run registered.");
  assert(
    /^pi_[A-Za-z0-9_]+$/.test(funding?.processorPaymentReference ?? ""),
    "The card payment needs STAGING_SMOKE_WALLET_FUNDING_AMOUNT, whose payment it confirms.",
  );

  const limit = AbortSignal.timeout(LONGEST_MS);
  const { ask, send } = asking(baseUrl, { fetchImpl, headers, signal: limit });
  /** Asks until the answer suits, and says what it last was where it never does. */
  const until = async (label, look) => {
    let last = "nothing";
    while (!limit.aborted) {
      const { isDone, told } = await look();
      if (isDone) return;
      last = told;
      await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
    throw new Error(`Expected ${label} in time, last was ${last}.`);
  };
  const amount = funding.requestedAmount;
  const path = `${FUNDINGS}/${funding.fundingId}`;
  const holds = (wanted) => async () => {
    const wallet = await ask("the Wallet", "/api/settlement/wallet");
    const held = word(wallet?.prepaid_balance_amount);
    return { isDone: held === wanted, told: held };
  };

  await until("an empty Wallet", holds(NOTHING));
  await pay(fetchImpl, { key, baseUrl, reference: funding.processorPaymentReference });
  await until("the payment to be captured", async () => {
    const checked = await ask("the check of the payment", `${path}/check`, { method: "POST" });
    return { isDone: checked?.paymentState === "captured", told: word(checked?.paymentState) };
  });
  await until("the added money in the Wallet", holds(amount));

  // The same id asks for the same refund, however often it is sent.
  const refundId = `wfr_${ulid()}`;
  await until("the refund to be done", async () => {
    const { status, code, told } = await send("the refund", `${path}/refunds`, { body: { refundId, amount } });
    assert(status === 202, `Expected the refund to return 202, got ${status} ${code}.`);
    return { isDone: told?.refund?.status === "committed", told: word(told?.refund?.status) };
  });
  const after = await ask("the payment after its refund", path);
  assert(after?.refundedAmount === amount, "Expected the payment to tell that all of it was given back.");
  await until("an empty Wallet after the refund", holds(NOTHING));
  return { status: "ok", capture: "observed", credit: "observed", refund: "observed" };
}

async function pay(fetchImpl, { key, baseUrl, reference }) {
  const response = await fetchImpl(`${STRIPE}/${reference}/confirm`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/x-www-form-urlencoded",
      "Idempotency-Key": `smoke-card-payment-${reference}`,
    },
    body: new URLSearchParams({ payment_method: "pm_card_visa", return_url: `${baseUrl}/account/wallet` }).toString(),
    signal: AbortSignal.timeout(TO_STRIPE_MS),
  }).catch(() => {
    throw new Error("Expected Stripe to answer the confirmation of the payment.");
  });
  const told = await response.json().catch(() => null);
  const state = word(told?.error?.code ?? told?.status);
  assert(
    response.status === 200 && state === "succeeded",
    `Expected Stripe to take the test card, got ${response.status} ${state}.`,
  );
}

/** A status, code or amount, and nothing longer that an answer may hold in its place. */
function word(value) {
  return typeof value === "string" && /^[\w.-]{1,60}$/.test(value) ? value : "none";
}
