import { describeParity } from "./native-parity/spec";

const reviews = () => import("./native-parity/settlement-funding-reviews");

describeParity(
  "the native host ends refunds of added money that wait for a person",
  async () => (await reviews()).settlementReviews,
  {
    "every caller on every route": async () => (await reviews()).callers,
    "what an operator has to say": async () => (await reviews()).requests,
    "matters that are taken on": async () => (await reviews()).matters,
    "refunds that are looked at again": async () => (await reviews()).rechecks,
    "refunds that were made outside": async () => (await reviews()).outside,
    "debits that may stand for them": async () => (await reviews()).debits,
    "what is left to the other host": async () => (await reviews()).handedBack,
    // From here on the native side is asked for more than the other.
    "steps that are cut short": async () => (await reviews()).interruptions,
    "many at once": async () => (await reviews()).races,
  },
  { SETTLEMENT_PREPAID_BALANCE_ENABLED: "true" },
);
