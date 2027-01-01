import { describeParity } from "./native-parity/spec";

const confirms = () => import("./native-parity/checkout-confirms");

describeParity(
  "the native host confirms a checkout",
  async () => (await import("./native-parity/checkout-confirms")).checkoutConfirms,
  {
    "every caller who confirms": async () => (await confirms()).callers,
    "what is refused": async () => (await confirms()).refusals,
    "cards and carts that are paid": async () => (await confirms()).buys,
    "cards that are typed": async () => (await confirms()).cards,
    "stock that somebody else has": async () => (await confirms()).stock,
    "a hold that is lost": async () => (await confirms()).lost,
    "what an order takes out of the carts": async () => (await confirms()).carts,
    "an Offer": async () => (await confirms()).offers,
    "a host without an account": async () => (await confirms()).relayed,
    "a payment that is not noted": async () => (await confirms()).unnoted,
    "confirmations at once": async () => (await confirms()).crowds,
    "a host that dies at a step": async () => (await confirms()).failures,
    "a confirmation without room": async () => (await confirms()).roomless,
    "too many payments": async () => (await confirms()).starts,
    "what is logged": async () => (await confirms()).kept,
  },
  // One buyer starts more payments here than Payments lets anybody start in ten minutes. And Payments is told the site
  // a buyer is on, as it is where a proxy stands in front.
  {
    CHASE_SETS_TRUST_FORWARDED_HEADERS: "true",
    CHASE_SETS_RATE_LIMIT_PAYMENTS_PAYMENT_CREATE_ACCOUNT_MAX: "5000",
    CHASE_SETS_RATE_LIMIT_PAYMENTS_PAYMENT_CREATE_IP_MAX: "5000",
  },
);
