import { describeParity } from "./native-parity/spec";

const review = () => import("./native-parity/checkout-review");

/** What a Sell List comes to, on databases where Marketplace has the offers and the listings as well. */
describeParity(
  "the native host reviews the same Sell Lists",
  async () => (await import("./native-parity/checkout-subject")).checkoutReview,
  {
    "every caller on both routes": async () => (await review()).reviewCallers,
    "lines for an offer": async () => (await review()).reviewOffers,
    "beside the standard terms": async () => (await review()).reviewCompared,
    "lines for a product": async () => (await review()).reviewProducts,
    "a list without an account": async () => (await review()).reviewGuests,
    "whether a seller can be paid": async () => (await review()).reviewPayouts,
    "rows nobody can read": async () => (await review()).reviewUnread,
  },
);
