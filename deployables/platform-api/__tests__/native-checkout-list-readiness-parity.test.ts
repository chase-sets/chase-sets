import { describeParity } from "./native-parity/spec";

const readiness = () => import("./native-parity/checkout-list-readiness");

/** Whether a Sell List can be sold as its seller decided, and what a confirmation is prepared from. */
describeParity(
  "the native host judges the same Sell Lists before they are confirmed",
  async () => (await import("./native-parity/checkout-subject")).checkoutReview,
  {
    "every caller on both routes": async () => (await readiness()).readyCallers,
    "what a seller decided": async () => (await readiness()).readyDecided,
    "whether the seller is ready": async () => (await readiness()).readySellers,
    "a plan that was reviewed": async () => (await readiness()).readyPlanned,
    "what a confirmation is prepared from": async () => (await readiness()).readyPrepared,
    "reviews and preparations that are damaged": async () => (await readiness()).readyDamaged,
    "many at once": async () => (await readiness()).readyCrowds,
    "a host that dies": async () => (await readiness()).readyFailures,
  },
);
