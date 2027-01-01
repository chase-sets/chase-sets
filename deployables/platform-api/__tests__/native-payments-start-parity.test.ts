import { describeParity } from "./native-parity/spec";

const start = () => import("./native-parity/payments-start");
const cards = () => import("./native-parity/payments-start-cards");
const again = () => import("./native-parity/payments-start-again");
const credit = () => import("./native-parity/payments-start-credit");
const races = () => import("./native-parity/payments-start-races");

describeParity(
  "the native host starts payments",
  async () => (await start()).paymentsStarts,
  {
    "who may pay, and for what": async () => (await start()).refusals,
    "payments on a page": async () => (await start()).pages,
    "what Stripe says to a page": async () => (await start()).replies,
    "payments with a saved method": async () => (await cards()).savedOnes,
    "payments with a new card": async () => (await cards()).newOnes,
    "payments of an agent": async () => (await cards()).grants,
    "payments the balance pays a part of": async () => (await credit()).credits,
    "orders that have a payment": async () => (await again()).earlier,
    "declined payments that are ended": async () => (await again()).closing,
    "orders that are tried again": async () => (await again()).recoveries,
    "payments while checkout is closed": async () => (await races()).closed,
    "what is left to the other host": async () => (await races()).handedBack,
    // From here on the native side is asked for more than the other.
    "steps that are cut short": async () => (await races()).interruptions,
    "payments there is no room for": async () => (await races()).roomless,
    "many at once": async () => (await races()).races,
    "how often one may ask": async () => (await races()).limited,
  },
  // `most` of `payments-start.ts`, which is not loaded unless it was asked for.
  {
    CHASE_SETS_RATE_LIMIT_PAYMENTS_PAYMENT_CREATE_ACCOUNT_MAX: "1500",
    CHASE_SETS_RATE_LIMIT_PAYMENTS_PAYMENT_CREATE_IP_DISABLED: "true",
  },
);
