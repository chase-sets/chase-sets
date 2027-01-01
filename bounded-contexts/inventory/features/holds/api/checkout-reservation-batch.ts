/** How many lines one request may ask to hold. */
export const CHECKOUT_RESERVATION_BATCH_LIMIT = 50;

/** No line is started after this long. The caller asks again for the ones that were not tried. */
export const CHECKOUT_RESERVATION_BATCH_BUDGET_MS = 10_000;

/** What became of one line. One that was not tried is neither held nor refused. */
export type CheckoutReservationBatchResult = Readonly<
  | { outcome: "held"; reservation: unknown }
  | { outcome: "refused"; status: number; body: unknown }
  | { outcome: "not-tried" }
>;
